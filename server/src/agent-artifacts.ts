import { createReadStream, lstatSync, mkdirSync, renameSync } from 'node:fs';
import { rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, invalid } from './api';
import { artifactDownloadRoute, type ArtifactDeliveryTarget } from './artifact-delivery';
import { receiveArtifact } from './artifact-upload';
import { readContract } from './capability-data';
import { bearer, hash, iso } from './credentials';
import { agentArtifactMaxBytes, DESKTOP_AGENT_PART_BYTES, agentDigest, allDesktopCapabilities, memberReleaseOffers, allowedAgentReleases, artifactFormat, artifactPath, hasArtifact, officialArtifactSource, requiresDesktopQualification, runtimeArtifact, type AgentRelease } from './agent-catalog';
import { DESKTOP_ARTIFACT_MAX_BYTES } from './desktop-releases';
import { platformActor, type ManagementOptions } from './management';
import type { Store } from './store';
import { readPolicyHot } from './policy-data';

export const AGENT_ARTIFACT_UPLOAD_PATH = /^\/v1\/platform\/agent-releases\/[^/]+\/(?:artifact|runtime)$/;
export const AGENT_ARTIFACT_DOWNLOAD_PATH = /^\/v1\/(?:agent-artifacts\/[^/]+|edge\/agent-artifacts\/[^/]+(?:\/runtime)?|platform\/agent-releases\/[^/]+\/runtime)$/;
const AGENT_TRANSFER_TIMEOUT_MS = 60 * 60_000;

export function agentArtifactRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const dir = join(opts.dataDir, 'agent-artifacts');
  const pulls = new Set<string>();
  const uploadingParts = new Set<string>();
  const cached = (c: Context, row: AgentRelease) =>
    c.json({ sha256: row.sha256, size: row.size, artifact_cached: true, download_url: `/v1/agent-artifacts/${row.sha256}` });
  const partDir = (row: AgentRelease) => join(dir, '.chunks', row.id);

  function joinedParts(paths: string[]) {
    async function* read() {
      for (const path of paths) for await (const chunk of createReadStream(path)) yield chunk;
    }
    return { body: Readable.toWeb(Readable.from(read(), { objectMode: false })) as ReadableStream<Uint8Array>, headers: new Headers() };
  }

  function getRelease(id: string) {
    const row = store.system.get<AgentRelease>('SELECT * FROM agent_releases WHERE id = ?', [id]);
    if (!row || !agentDigest.test(row.sha256)) throw new ApiError('not_found');
    const limit = agentArtifactMaxBytes(row.agent);
    if (row.size > limit) throw new ApiError('too_large', { max_bytes: limit });
    return row;
  }

  async function storeArtifact(c: Context, row: AgentRelease, actor: string, input: Pick<Request, 'body' | 'headers'>, unpack: boolean, source: string, runtime?: NonNullable<ReturnType<typeof runtimeArtifact>>) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.${ulid()}.part`);
    const compressed = temp + '.gz';
    const expected = runtime ?? row;
    const limit = runtime?.size ?? agentArtifactMaxBytes(row.agent);
    try {
      const artifact = unpack
        ? await receiveCompressed(input, compressed, temp, row.size, limit)
        : await receiveArtifact(input, temp, limit, expected.size, source === 'multipart' ? undefined : AGENT_TRANSFER_TIMEOUT_MS);
      if (artifact.sha256 !== expected.sha256) invalid('artifact');
      const format = runtime ? 'tar.zst' : artifactFormat(row);
      const file = Bun.file(temp);
      if (!format || (format === 'dmg' && (file.size < 512 || await file.slice(-512, -508).text() !== 'koly'))
        || (format === 'nsis' && await file.slice(0, 2).text() !== 'MZ')) invalid('artifact');
      platformActor(store, c, opts.now());
      await store.system.write((sql) => {
        if (!sql.get('SELECT 1 FROM platform_admins WHERE user_id = ?', [actor])) throw new ApiError('forbidden');
        const unchanged = sql.get('SELECT 1 FROM agent_releases WHERE id = ? AND revision = ?', [row.id, row.revision]);
        if (!unchanged) throw new ApiError('conflict');
        renameSync(temp, artifactPath(opts.dataDir, expected.sha256));
        sql.run('INSERT INTO platform_audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
          [`aud_${ulid()}`, actor, runtime ? 'agent_release.runtime' : 'agent_release.artifact', row.id, JSON.stringify({ ...artifact, source }), iso(opts.now())]);
      });
      opts.onConfigChange?.();
      return runtime ? c.json({ ...runtime, artifact_cached: true }) : cached(c, row);
    } finally {
      await Promise.all([unlink(temp).catch(() => {}), unlink(compressed).catch(() => {})]);
    }
  }

  app.put('/v1/platform/agent-releases/:id/artifact', async (c) => {
    const actor = platformActor(store, c, opts.now());
    const row = getRelease(c.req.param('id'));
    const uploadPart = c.req.query('part');
    if (uploadPart === undefined) {
      return storeArtifact(c, row, actor, c.req.raw, c.req.header('content-type') === 'application/gzip', 'upload');
    }
    const count = Math.ceil(row.size / DESKTOP_AGENT_PART_BYTES);
    const index = Number(uploadPart);
    if (!requiresDesktopQualification(row.agent) || !/^(0|[1-9]\d*)$/.test(uploadPart) || index >= count) invalid('part');
    if (String(row.revision) !== c.req.query('revision')) throw new ApiError('conflict', { revision: row.revision });
    if (hasArtifact(opts.dataDir, row)) return cached(c, row);
    if (uploadingParts.has(row.id)) throw new ApiError('conflict', { reason: 'upload_in_progress' });
    uploadingParts.add(row.id);
    const directory = partDir(row);
    const temp = join(directory, `.${ulid()}.part`);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const paths = Array.from({ length: count }, (_, part) => join(directory, String(part)));
      const size = Math.min(DESKTOP_AGENT_PART_BYTES, row.size - index * DESKTOP_AGENT_PART_BYTES);
      await receiveArtifact(c.req.raw, temp, size, size, AGENT_TRANSFER_TIMEOUT_MS);
      platformActor(store, c, opts.now());
      if (getRelease(row.id).revision !== row.revision) throw new ApiError('conflict');
      renameSync(temp, paths[index]!);
      if (!paths.every(path => lstatSync(path, { throwIfNoEntry: false })?.isFile())) {
        return c.json({ artifact_cached: false, part: index, count }, 202);
      }
      try {
        return await storeArtifact(c, row, actor, joinedParts(paths), false, 'multipart');
      } finally { await rm(directory, { recursive: true, force: true }); }
    } finally {
      await unlink(temp).catch(() => {});
      uploadingParts.delete(row.id);
    }
  });

  app.post('/v1/platform/agent-releases/:id/pull', async (c) => {
    const actor = platformActor(store, c, opts.now());
    const row = getRelease(c.req.param('id'));
    const url = officialArtifactSource(row);
    if (!url) throw new ApiError('invalid', { fields: ['url'], reason: 'unsupported_official_source' });
    if (hasArtifact(opts.dataDir, row)) return cached(c, row);
    if (pulls.has(row.id)) throw new ApiError('conflict', { reason: 'pull_in_progress' });
    pulls.add(row.id);
    try {
      const response = await fetch(url, { redirect: 'error', headers: { 'accept-encoding': 'identity' },
        signal: AbortSignal.timeout(AGENT_TRANSFER_TIMEOUT_MS) }).catch(() => null);
      if (response?.status !== 200) {
        void response?.body?.cancel().catch(() => {});
        throw new ApiError('conflict', { reason: 'source_unavailable' });
      }
      return await storeArtifact(c, row, actor, response, false, 'official');
    } finally { pulls.delete(row.id); }
  });

  function getRuntime(row: AgentRelease) {
    const runtime = runtimeArtifact(row);
    if (!runtime) throw new ApiError('not_found');
    return { ...runtime, agent: row.agent };
  }

  app.put('/v1/platform/agent-releases/:id/runtime', async (c) => {
    const actor = platformActor(store, c, opts.now());
    const row = getRelease(c.req.param('id'));
    const { size, sha256 } = getRuntime(row);
    if (String(row.revision) !== c.req.query('revision')) throw new ApiError('conflict', { revision: row.revision });
    return storeArtifact(c, row, actor, c.req.raw, false, 'upload', { size, sha256 });
  });

  function agentTarget(row: AgentRelease): ArtifactDeliveryTarget {
    if (row.size > agentArtifactMaxBytes(row.agent)) throw new ApiError('not_found');
    const format = artifactFormat(row);
    const filename = format === 'dmg' ? 'onex-agent.dmg' : format === 'nsis' ? 'onex-agent.exe' : 'onex-agent';
    return { kind: 'agent', sha256: row.sha256, size: row.size, path: artifactPath(opts.dataDir, row.sha256),
      filename, content_type: 'application/octet-stream' };
  }
  function runtimeTarget(row: AgentRelease): ArtifactDeliveryTarget {
    const { sha256, size } = getRuntime(row);
    return { kind: 'agent_runtime', sha256, size, path: artifactPath(opts.dataDir, sha256),
      filename: 'onex-agent-runtime.tar.zst', content_type: 'application/octet-stream' };
  }

  artifactDownloadRoute(app, store, opts, '/v1/agent-artifacts/:sha256', c => {
    platformActor(store, c, opts.now());
    const { sha256 } = c.req.param();
    if (!agentDigest.test(sha256)) throw new ApiError('not_found');
    const rows = store.system.all<AgentRelease>('SELECT * FROM agent_releases WHERE sha256 = ? ORDER BY id', [sha256]);
    const row = rows.find(row => row.status === 'active' || requiresDesktopQualification(row.agent));
    if (!row) throw new ApiError('not_found');
    return agentTarget(row);
  });

  artifactDownloadRoute(app, store, opts, '/v1/platform/agent-releases/:id/runtime', c => {
    platformActor(store, c, opts.now());
    const { id } = c.req.param();
    return runtimeTarget(getRelease(id));
  });

  async function deviceRelease(c: Context) {
    const token = bearer(c.req.header('Authorization'));
    if (!token) throw new ApiError('unauthenticated');
    const tokenHash = hash(token);
    const match = await store.device(tokenHash);
    if (!match || !store.system.get("SELECT 1 FROM tenants WHERE id = ? AND status = 'active'", [match.id])) throw new ApiError('unauthenticated');
    const db = store.tenant(match.id);
    const device = db.get<{ os: string; arch: string; user_id: string }>(`SELECT d.os, d.arch, d.user_id FROM devices d JOIN members m ON m.user_id = d.user_id
      WHERE d.token_hash = ? AND d.status = 'active' AND d.token_expires_at > ? AND m.status = 'active'`,
      [tokenHash, iso(opts.now())]);
    if (!device) throw new ApiError('unauthenticated');
    const rows = allowedAgentReleases(store, opts.dataDir, readPolicyHot(db,device.user_id)??readContract(db), device.os, device.arch, true, allDesktopCapabilities, memberReleaseOffers(db, device.user_id));
    const row = rows.find(entry => entry.id === c.req.param('id'));
    if (!row) throw new ApiError('not_found');
    return row;
  }

  artifactDownloadRoute(app, store, opts, '/v1/edge/agent-artifacts/:id', async c => agentTarget(await deviceRelease(c)), true);
  artifactDownloadRoute(app, store, opts, '/v1/edge/agent-artifacts/:id/runtime', async c => runtimeTarget(await deviceRelease(c)), true);
}

async function receiveCompressed(request: Pick<Request, 'body' | 'headers'>, compressed: string, target: string, size: number, limit: number) {
  await receiveArtifact(request, compressed, DESKTOP_ARTIFACT_MAX_BYTES, undefined, AGENT_TRANSFER_TIMEOUT_MS);
  const input = createReadStream(compressed);
  const output = createGunzip();
  input.on('error', error => output.destroy(error));
  input.pipe(output);
  try {
    const body = Readable.toWeb(output) as ReadableStream<Uint8Array>;
    return await receiveArtifact({ body, headers: new Headers() }, target, limit, size);
  } catch (error) {
    if (error instanceof Error && 'code' in error && /^Z_/.test(String(error.code))) invalid('artifact');
    throw error;
  } finally {
    input.destroy();
    output.destroy();
  }
}
