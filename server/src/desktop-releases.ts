// contracts/desktop-releases.md：Desktop 安装包的平台管理端发布流程，和员工无登录下载入口。
// 上传先落在 dataDir 下的私有目录。校验通过并原子提交前，草稿的 size/sha256/artifact_path 保持原值。
import { mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { artifactDownloadRoute } from './artifact-delivery';
import { iso } from './credentials';
import { desktopUpdateKind } from './desktop-update-signature';
import { receiveArtifact } from './artifact-upload';
import { expectRevision, pagination, platformActor, type ManagementOptions } from './management';
import type { Store, Transaction } from './store';

// 契约只定义这两个平台组合：darwin 配 arm64 的 .pkg，windows 配 x64 的 .exe。迁移里的 CHECK 约束
// 同一件事在数据库层再挡一次（见 005_desktop_releases.sql），这里挡在请求校验，双保险。
const platforms = [['darwin', 'arm64'], ['windows', 'x64']] as const;
const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const DESKTOP_ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
export const DESKTOP_ARTIFACT_UPLOAD_PATH = /^\/v1\/platform\/desktop-releases\/[^/]+\/(?:(?:update|cli)-)?artifact$/;
export const DESKTOP_ARTIFACT_DOWNLOAD_PATH = /^\/v1\/(?:desktop-releases\/[^/]+\/(?:update-)?download|cli-releases\/[^/]+\/(?:linux|windows)-x64\/download)$/;
const cliTargets = ['linux-x64', 'windows-x64'] as const;
function cliTarget(value: unknown) {
  if (value !== 'linux-x64' && value !== 'windows-x64') invalid('target');
  return value;
}
const commitPattern = /^[a-f0-9]{40}$/;

function platform(body: Record<string, unknown>) {
  const os = field(body.os, 'os', 16);
  const arch = field(body.arch, 'arch', 16);
  if (!platforms.some(([o, a]) => o === os && a === arch)) invalid('os', 'arch');
  return { os: os as 'darwin' | 'windows', arch: arch as 'arm64' | 'x64' };
}
function version(body: Record<string, unknown>) {
  const value = field(body.version, 'version', 64);
  const match = semver.exec(value);
  if (!match || match[1]?.split('.').some(identifier => /^0\d+$/.test(identifier))) invalid('version');
  return value;
}

type ReleaseRow = { id: string; version: string; os: string; arch: string; status: string; size: number | null;
  sha256: string | null; artifact_path: string | null; published_at: string | null; revision: number; source_commit?: string | null };
type DesktopUpdateRow = { size: number; sha256: string; signature: string; artifact_path: string };
type PublishedUpdate = DesktopUpdateRow & Pick<ReleaseRow, 'id' | 'version' | 'os' | 'arch'>;
const publishedUpdates = `SELECT r.id, r.version, r.os, r.arch, u.size, u.sha256, u.signature, u.artifact_path
  FROM desktop_releases r JOIN desktop_release_updates u ON u.release_id = r.id WHERE r.status = 'published'`;
const updateView = ({ id, version, os, arch, size, sha256, signature }: PublishedUpdate) =>
  ({ id, version, os, arch, kind: desktopUpdateKind(os), size, sha256, signature });

function auditRelease(sql: Transaction, actor: string, action: 'publish' | 'unpublish', row: ReleaseRow, at: string, supersededBy?: string) {
  const { os, arch, version } = row;
  const detail = { os, arch, version, superseded_by: supersededBy };
  sql.run('INSERT INTO platform_audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
    [`aud_${ulid()}`, actor, `desktop_release.${action}`, row.id, JSON.stringify(detail), at]);
}

type CliRow = { target: string; size: number; sha256: string; artifact_path: string };
const cliFiles = (sql: Pick<Transaction, 'all'>, id: string) => sql.all<CliRow>(
  'SELECT * FROM desktop_release_cli_artifacts WHERE release_id = ? ORDER BY target', [id]);

function releaseActions(row: Pick<ReleaseRow, 'status'>) {
  if (row.status === 'draft') return ['read', 'upload_artifact'];
  if (row.status === 'unlisted') return ['read'];
  return ['read', 'unpublish'];
}
function view(row: ReleaseRow) {
  return { id: row.id, version: row.version, os: row.os, arch: row.arch, status: row.status, size: row.size,
    sha256: row.sha256, published_at: row.published_at, revision: row.revision,
    ...(row.source_commit && { commit: row.source_commit }),
    actions: row.status === 'draft' && row.size !== null && !row.source_commit ? ['read', 'upload_artifact', 'publish'] : releaseActions(row) };
}

function artifactDir(dataDir: string) {
  const dir = join(dataDir, 'desktop-releases');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
// 两种格式的关键头部都在文件最开头几十字节内；64 KiB 足够覆盖任何真实的 DOS stub 长度，又远小于
// 整份安装包，所以校验阶段只读这一段，不把 256 MiB 的文件整个读回内存。
const HEADER_PROBE_BYTES = 64 * 1024;
const WINDOWS_UPDATE_HEADER_BYTES = 32;

async function readHeader(path: string, length: number) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** macOS installers are XAR archives: 4-byte `xar!` magic, then a fixed 28-byte header (size, version,
 * two TOC lengths, checksum algorithm) whose `toc_length_compressed` must fit inside the rest of the
 * file — a truncated or hand-crafted header would claim a TOC bigger than the upload itself.
 * Windows installers are PE/COFF `.exe` files: the DOS stub's `e_lfanew` field at offset 0x3C points to
 * the real `PE\0\0` header, which must fit in the file with enough room for a minimal COFF header.
 * NSIS's own stub is commonly 32-bit even when the packaged app is x64 — the contract is explicit that
 * this doesn't make the upload wrong, so this only checks the bytes are a well-formed PE, never that the
 * stub's machine type matches `arch`. */
function checkFormat(os: string, header: Uint8Array, size: number, x64 = false) {
  if (os === 'darwin') {
    if (header.length < 28 || header[0] !== 0x78 || header[1] !== 0x61 || header[2] !== 0x72 || header[3] !== 0x21) invalid('artifact');
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const headerSize = view.getUint16(4, false);
    const tocLengthCompressed = view.getBigUint64(8, false);
    if (headerSize < 28 || tocLengthCompressed <= 0n || BigInt(headerSize) + tocLengthCompressed > BigInt(size)) invalid('artifact');
    return;
  }
  if (header.length < 0x40 || header[0] !== 0x4d || header[1] !== 0x5a) invalid('artifact');
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const peOffset = view.getUint32(0x3c, true);
  // e_lfanew 本身也可能被伪造成巨大的数字；+24 (COFF 头大小) 要留在声明的文件长度内才算数。
  if (peOffset < 0x40 || peOffset + 24 > size || peOffset + 24 > header.length
    || header[peOffset] !== 0x50 || header[peOffset + 1] !== 0x45 || header[peOffset + 2] !== 0 || header[peOffset + 3] !== 0) invalid('artifact');
  if (x64 && view.getUint16(peOffset + 4, true) !== 0x8664) invalid('artifact');
}

async function checkWindowsUpdateBundle(path: string, size: number) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(WINDOWS_UPDATE_HEADER_BYTES);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.subarray(0, 8).equals(Buffer.from('ONEXWUP1'))) invalid('artifact');
    const lengths = [8, 16, 24].map(offset => header.readBigUInt64LE(offset));
    // Check exact frame length before converting attacker-controlled u64 values to numbers.
    if (lengths.some(length => length < 88n)
      || lengths.reduce((sum, length) => sum + length, BigInt(header.length)) !== BigInt(size)) invalid('artifact');

    let position = header.length;
    for (const length of lengths) {
      const memberSize = Number(length);
      const member = Buffer.alloc(Math.min(HEADER_PROBE_BYTES, memberSize));
      const { bytesRead } = await file.read(member, 0, member.length, position);
      checkFormat('windows', member.subarray(0, bytesRead), memberSize, true);
      position += memberSize;
    }
  } finally {
    await file.close();
  }
}

export function desktopReleaseRoutes(app: Hono, store: Store, opts: ManagementOptions & { allowLegacyDesktopPublish?: boolean }) {
  const requirePlatform = (sql: Pick<Transaction, 'get'>, userId: string) => {
    if (!sql.get('SELECT 1 FROM platform_admins WHERE user_id = ?', [userId])) throw new ApiError('forbidden');
  };

  app.get('/v1/platform/desktop-releases', (c) => {
    platformActor(store, c, opts.now());
    const p = pagination(c);
    const where = 'WHERE instr(lower(version || \' \' || os || \' \' || arch), lower(?)) > 0';
    const { n } = store.system.get<{ n: number }>(`SELECT count(*) AS n FROM desktop_releases ${where}`, [p.query])!;
    const rows = store.system.all<ReleaseRow>(`SELECT * FROM desktop_releases ${where} ORDER BY os, arch, version LIMIT ? OFFSET ?`,
      [p.query, p.limit, p.offset]);
    return c.json(p.page(rows.map(view), n, ['create_desktop_release']));
  });

  // 管理员读详情：上传结果未知（比如连接中断，调用者不确定 PUT 是否落地）时，重新读草稿的当前修订
  // 和摘要再决定要不要重传或发布。这条和下面员工用的公开列表分开，草稿和下架版本也能读。
  app.get('/v1/platform/desktop-releases/:id', (c) => {
    platformActor(store, c, opts.now());
    const id = field(c.req.param('id'), 'id');
    const row = store.system.get<ReleaseRow>('SELECT * FROM desktop_releases WHERE id = ?', [id]);
    if (!row) throw new ApiError('not_found');
    const update = store.system.get<DesktopUpdateRow>('SELECT * FROM desktop_release_updates WHERE release_id = ?', [id]);
    const summary = view(row);
    const cli = row.source_commit ? cliFiles(store.system, id).map(({ target, size, sha256 }) => ({ target, size, sha256 })) : [];
    const peer = row.source_commit && row.status === 'draft' && row.os === 'windows'
      ? store.system.get<ReleaseRow>(`SELECT * FROM desktop_releases WHERE version=? AND source_commit=? AND os='darwin' AND status='draft' AND size IS NOT NULL`,
        [row.version, row.source_commit]) : null;
    if (peer && cli.length === cliTargets.length && row.size !== null) summary.actions.push('publish');
    return c.json({ ...summary, ...(update && { update: updateView({ ...row, ...update }) }),
      ...(peer && { peer_revision: peer.revision }), ...(row.source_commit && { cli }) });
  });

  app.post('/v1/platform/desktop-releases', async (c) => {
    const body = await json(c);
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const releaseVersion = version(body);
    const { os, arch } = platform(body);
    const commit = body.commit == null ? null : field(body.commit, 'commit', 40);
    if (commit === null ? !opts.allowLegacyDesktopPublish : !commitPattern.test(commit)) invalid('commit');
    const target = body.cli_target == null ? null : cliTarget(body.cli_target);
    if (target && (os !== 'windows' || !commit)) invalid('cli_target');
    const reuse = body.reuse_draft === true || target !== null;
    const op = operation(c, opts.codeSecret, at, actor, [releaseVersion, os, arch, commit, target, reuse]);
    const result = await store.system.write((sql) => {
      requirePlatform(sql, actor);
      const cached = op.read(sql);
      if (cached) return { response: cached, changed: false };
      const existing = sql.get<ReleaseRow>('SELECT * FROM desktop_releases WHERE os = ? AND arch = ? AND version = ?', [os, arch, releaseVersion]);
      if (existing) {
        if (reuse && commit && existing.status === 'draft' && existing.source_commit === commit) {
          return { response: op.complete(sql, { status: 200, payload: view(existing) }), changed: false };
        }
        throw new ApiError('conflict');
      }
      const row: ReleaseRow = { id: `dsk_${ulid()}`, version: releaseVersion, os, arch, status: 'draft', size: null, sha256: null,
        artifact_path: null, published_at: null, revision: 1, source_commit: commit };
      sql.run(`INSERT INTO desktop_releases (id, version, os, arch, status, size, sha256, artifact_path, published_at, revision, source_commit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [row.id, row.version, row.os, row.arch, row.status, row.size, row.sha256, row.artifact_path, row.published_at, row.revision, commit]);
      return { response: op.complete(sql, { status: 201, payload: view(row) }), changed: true };
    });
    return result.response;
  });

  // 原始字节走 PUT，客户端以当前草稿修订重传。并发尝试各自拥有一个文件，落败的请求只能清理自己的文件。
  app.put('/v1/platform/desktop-releases/:id/:artifact{(?:(?:update|cli)-)?artifact}', async (c) => {
    const at = opts.now();
    const id = field(c.req.param('id'), 'id');
    const actor = platformActor(store, c, at);
    const rawRevision = c.req.query('revision');
    if (rawRevision === undefined || !/^\d+$/.test(rawRevision)) invalid('revision');
    const revision = Number(rawRevision);
    const isUpdate = c.req.param('artifact') === 'update-artifact';
    const target = c.req.param('artifact') === 'cli-artifact' ? cliTarget(c.req.query('target')) : null;
    const signature = c.req.header('x-onex-update-signature');
    if (isUpdate && (!signature || !/^[A-Za-z0-9_-]{86}$/.test(signature))) invalid('signature');
    // Fail fast on a doomed upload (wrong draft, wrong state, stale revision) before spending the time
    // and disk to stream up to 256 MiB; the final write below re-checks the same things for real.
    const claimed = await store.system.write((sql) => {
      requirePlatform(sql, actor);
      const row = sql.get<ReleaseRow>('SELECT * FROM desktop_releases WHERE id = ?', [id]);
      if (!row) throw new ApiError('not_found');
      if (row.status !== 'draft') throw new ApiError('conflict');
      expectRevision(revision, row.revision);
      if (target && (row.os !== 'windows' || !row.source_commit)) throw new ApiError('conflict');
      return row;
    });
    const uploadPath = join(artifactDir(opts.dataDir), `${id}-${ulid()}`);
    const tempPath = `${uploadPath}.part`;
    const finalPath = `${uploadPath}.bin`;
    const { size, sha256 } = await receiveArtifact(c.req.raw, tempPath, DESKTOP_ARTIFACT_MAX_BYTES);
    try {
      if (target) {
        const header = (await readHeader(tempPath, Math.min(HEADER_PROBE_BYTES, size))).toString('utf8');
        const marker = `# OneX-CLI-v1 ${target} ${claimed.version} ${claimed.source_commit}`;
        const lines = header.split(/\r?\n/);
        if (lines[0] !== (target === 'linux-x64' ? '#!/usr/bin/env bash' : '#Requires -Version 5.1') || !lines.includes(marker)) invalid('artifact');
      } else if (isUpdate && claimed.os === 'windows') {
        await checkWindowsUpdateBundle(tempPath, size);
      } else {
        const header = await readHeader(tempPath, Math.min(HEADER_PROBE_BYTES, size));
        checkFormat(claimed.os, header, size);
      }
      renameSync(tempPath, finalPath);
    } catch (error) {
      try { unlinkSync(tempPath); } catch {}
      throw error;
    }
    const result = await store.system.write((sql) => {
      requirePlatform(sql, actor);
      const row = sql.get<ReleaseRow>('SELECT * FROM desktop_releases WHERE id = ?', [id]);
      if (!row || row.status !== 'draft') throw new ApiError('conflict');
      expectRevision(revision, row.revision);
      if (target) {
        const previous = cliFiles(sql, id).find(file => file.target === target);
        sql.run(`INSERT INTO desktop_release_cli_artifacts (release_id,target,size,sha256,artifact_path) VALUES (?,?,?,?,?)
          ON CONFLICT(release_id,target) DO UPDATE SET size=excluded.size,sha256=excluded.sha256,artifact_path=excluded.artifact_path`,
        [id, target, size, sha256, finalPath]);
        sql.run('UPDATE desktop_releases SET revision = revision + 1 WHERE id = ?', [id]);
        return { previousPath: previous?.artifact_path, payload: { ...view({ ...row, revision: row.revision + 1 }),
          cli: cliFiles(sql, id).map(({ target, size, sha256 }) => ({ target, size, sha256 })) } };
      }
      if (isUpdate) {
        const previous = sql.get<DesktopUpdateRow>('SELECT * FROM desktop_release_updates WHERE release_id = ?', [id]);
        sql.run(`INSERT INTO desktop_release_updates (release_id, size, sha256, signature, artifact_path) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(release_id) DO UPDATE SET size=excluded.size, sha256=excluded.sha256, signature=excluded.signature,
            artifact_path=excluded.artifact_path`, [id, size, sha256, signature!, finalPath]);
        sql.run('UPDATE desktop_releases SET revision = revision + 1 WHERE id = ?', [id]);
        return { previousPath: previous?.artifact_path, payload: { ...view({ ...row, revision: row.revision + 1 }),
          update: updateView({ ...row, size, sha256, signature: signature!, artifact_path: finalPath }) } };
      }
      const updated: ReleaseRow = { ...row, size, sha256, artifact_path: finalPath, revision: row.revision + 1 };
      sql.run('UPDATE desktop_releases SET size = ?, sha256 = ?, artifact_path = ?, revision = ? WHERE id = ?',
        [updated.size, updated.sha256, updated.artifact_path, updated.revision, id]);
      return { previousPath: row.artifact_path, payload: view(updated) };
    }).catch((error: unknown) => {
      try { unlinkSync(finalPath); } catch {}
      throw error;
    });
    // SQLite's outer batch transaction has committed when write() resolves.
    if (result.previousPath) {
      try { unlinkSync(result.previousPath); } catch {}
    }
    return c.json(result.payload);
  });

  app.post('/v1/platform/desktop-releases/:id/publish', async (c) => {
    const body = await json(c);
    const at = opts.now();
    const id = field(c.req.param('id'), 'id');
    const actor = platformActor(store, c, at);
    const op = operation(c, opts.codeSecret, at, actor, [id, body.revision, body.peer_revision]);
    const result = await store.system.write((sql) => {
      requirePlatform(sql, actor);
      const cached = op.read(sql);
      if (cached) return { response: cached, changed: false };
      const row = sql.get<ReleaseRow>('SELECT * FROM desktop_releases WHERE id = ?', [id]);
      if (!row) throw new ApiError('not_found');
      if (row.status !== 'draft' || row.size === null || row.sha256 === null) throw new ApiError('conflict');
      expectRevision(body.revision, row.revision);
      const batch = [row];
      if (row.source_commit) {
        const peer = sql.get<ReleaseRow>(`SELECT * FROM desktop_releases WHERE version=? AND source_commit=? AND os='darwin'
          AND status='draft' AND size IS NOT NULL AND sha256 IS NOT NULL`, [row.version, row.source_commit]);
        if (row.os !== 'windows' || !peer || cliFiles(sql, id).length !== cliTargets.length) throw new ApiError('conflict');
        expectRevision(body.peer_revision, peer.revision);
        batch.push(peer);
      } else if (!opts.allowLegacyDesktopPublish) {
        throw new ApiError('conflict');
      }
      const published_at = iso(at);
      for (const member of batch) {
        const current = sql.get<ReleaseRow>("SELECT * FROM desktop_releases WHERE os = ? AND arch = ? AND status = 'published'", [member.os, member.arch]);
        if (current) {
          sql.run("UPDATE desktop_releases SET status = 'unlisted', revision = revision + 1 WHERE id = ?", [current.id]);
          auditRelease(sql, actor, 'unpublish', current, published_at, member.id);
        }
        sql.run("UPDATE desktop_releases SET status = 'published', published_at = ?, revision = revision + 1 WHERE id = ?", [published_at, member.id]);
        auditRelease(sql, actor, 'publish', member, published_at);
      }
      const updated: ReleaseRow = { ...row, status: 'published', published_at, revision: row.revision + 1 };
      return { response: op.complete(sql, { status: 200, payload: view(updated) }), changed: true };
    });
    return result.response;
  });

  app.post('/v1/platform/desktop-releases/:id/unpublish', async (c) => {
    const body = await json(c);
    const at = opts.now();
    const id = field(c.req.param('id'), 'id');
    const actor = platformActor(store, c, at);
    const op = operation(c, opts.codeSecret, at, actor, [id, body.revision]);
    const result = await store.system.write((sql) => {
      requirePlatform(sql, actor);
      const cached = op.read(sql);
      if (cached) return { response: cached, changed: false };
      const row = sql.get<ReleaseRow>('SELECT * FROM desktop_releases WHERE id = ?', [id]);
      if (!row) throw new ApiError('not_found');
      if (row.status !== 'published') throw new ApiError('conflict');
      expectRevision(body.revision, row.revision);
      const batch = row.source_commit
        ? sql.all<ReleaseRow>("SELECT * FROM desktop_releases WHERE version=? AND source_commit=? AND status='published'", [row.version, row.source_commit])
        : [row];
      for (const member of batch) {
        sql.run("UPDATE desktop_releases SET status = 'unlisted', revision = revision + 1 WHERE id = ?", [member.id]);
        auditRelease(sql, actor, 'unpublish', member, iso(at));
      }
      const updated: ReleaseRow = { ...row, status: 'unlisted', revision: row.revision + 1 };
      return { response: op.complete(sql, { status: 200, payload: view(updated) }), changed: true };
    });
    return result.response;
  });

  // 员工入口：无登录。列表和下载都只能看到当前已发布版本，不回退到历史记录（见 publish 把旧 current
  // 转 unlisted，下架同理）；两处都标 no-store，避免浏览器或中间代理把安装包或版本号缓存在本机之外。
  const publicRow = (row: Pick<ReleaseRow, 'id' | 'version' | 'os' | 'arch' | 'size' | 'sha256' | 'published_at'>) => ({
    id: row.id, version: row.version, os: row.os, arch: row.arch, size: row.size, sha256: row.sha256,
    published_at: row.published_at, download_url: `/v1/desktop-releases/${row.id}/download` });
  app.get('/v1/desktop-releases', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    const rows = store.system.all<ReleaseRow>(`SELECT * FROM desktop_releases WHERE status = 'published' ORDER BY os, arch`);
    return c.json({ items: rows.map(publicRow) });
  });
  app.get('/v1/desktop-updates/:os/:arch', (c) => {
    const { os, arch } = platform(c.req.param());
    const row = store.system.get<PublishedUpdate>(`${publishedUpdates} AND r.os = ? AND r.arch = ?`, [os, arch]);
    if (!row) throw new ApiError('not_found');
    return c.json(updateView(row));
  });
  artifactDownloadRoute(app, store, opts, '/v1/desktop-releases/:id/update-download', c => {
    const id = field(c.req.param('id'), 'id');
    const row = store.system.get<PublishedUpdate>(`${publishedUpdates} AND r.id = ?`, [id]);
    if (!row) throw new ApiError('not_found');
    return { kind: 'desktop_update', path: row.artifact_path, sha256: row.sha256, size: row.size,
      content_type: 'application/octet-stream' };
  });
  artifactDownloadRoute(app, store, opts, '/v1/desktop-releases/:id/download', c => {
    const id = field(c.req.param('id'), 'id');
    const row = store.system.get<ReleaseRow>(
      "SELECT * FROM desktop_releases WHERE id = ? AND status = 'published'", [id]);
    if (!row || row.sha256 === null || row.size === null) throw new ApiError('not_found');
    const filename = row.os === 'darwin' ? `OneX-${row.version}-${row.arch}.pkg` : `OneX-${row.version}-${row.arch}.exe`;
    return { kind: 'desktop', path: row.artifact_path, sha256: row.sha256, size: row.size, filename,
      content_type: row.os === 'darwin' ? 'application/x-xar' : 'application/x-msdownload' };
  });

  type PublicCli = CliRow & { id: string; version: string; source_commit: string };
  const publishedCli = `SELECT c.*, w.id, w.version, w.source_commit FROM desktop_release_cli_artifacts c
    JOIN desktop_releases w ON c.release_id=w.id AND w.os='windows' AND w.status='published'
    JOIN desktop_releases m ON m.version=w.version AND m.source_commit=w.source_commit AND m.os='darwin' AND m.status='published'`;
  const cliFilename = (row: PublicCli) => `OneX-CLI-${row.version}-${row.target}.${row.target === 'linux-x64' ? 'sh' : 'ps1'}`;
  app.get('/v1/cli-releases', c => c.json({ items: store.system.all<PublicCli>(publishedCli + ' ORDER BY c.target').map(row => ({
    id: row.id, target: row.target, version: row.version, commit: row.source_commit, sha256: row.sha256, size: row.size,
    filename: cliFilename(row), download_url: `/v1/cli-releases/${row.id}/${row.target}/download`,
  })) }));
  artifactDownloadRoute(app, store, opts, '/v1/cli-releases/:id/:target/download', c => {
    const target = cliTarget(c.req.param('target'));
    const row = store.system.get<PublicCli>(publishedCli + ' WHERE w.id=? AND c.target=?', [field(c.req.param('id'), 'id'), target]);
    if (!row) throw new ApiError('not_found');
    return { kind: 'desktop', path: row.artifact_path, sha256: row.sha256, size: row.size,
      filename: cliFilename(row), content_type: 'application/octet-stream' };
  }, true);
  const cliPage = serveStatic({ root: `${import.meta.dir}/../web`, rewriteRequestPath: () => '/cli-download.html' });
  app.get('/cli-download', (c, next) => { c.header('Cache-Control', 'no-store'); return cliPage(c, next); });

  // GET /download：员工落地页，静态文件由 server/web 的开发线提供；这里只负责同源路由，和
  // 其余静态资源一样走 serveStatic（见 server.ts 顶部那两条 `app.get('/', web)` 的姊妹路由）。
  const page = serveStatic({ root: `${import.meta.dir}/../web`, rewriteRequestPath: () => '/download.html' });
  app.get('/download', (c, next) => { c.header('Cache-Control', 'no-store'); return page(c, next); });
}
