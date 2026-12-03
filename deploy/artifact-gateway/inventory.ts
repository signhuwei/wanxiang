import { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const data = process.env.ONEX_DATA_DIR ?? '/data/server';
const root = process.env.ONEX_SERVER_SOURCE ?? '/opt/onex/server/src';
const db = new Database(join(data, 'system.sqlite'), { readonly: true, strict: true });
type Asset = { sha256: string; size: number; path: string; label: string; kind: string };
const assets = new Map<string, Asset>();

function collect(asset: Asset, directory: string) {
  if (!/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size < 1 ||
      dirname(asset.path) !== directory || !/^[A-Za-z0-9_-]+(?:\.bin)?$/.test(basename(asset.path))) {
    throw new Error('Invalid artifact inventory record');
  }
  const info = lstatSync(asset.path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.size !== asset.size) throw new Error(`Inventory mismatch for ${asset.label}`);
  const existing = assets.get(asset.sha256);
  if (existing && existing.size !== asset.size) throw new Error('Conflicting sizes for the same SHA-256');
  assets.set(asset.sha256, existing ?? asset);
}

try {
  const agentDir = join(data, 'agent-artifacts');
  const agent = (record: { sha256: string; size: number }, label: string, kind: string) =>
    collect({ ...record, label, kind, path: join(agentDir, record.sha256) }, agentDir);
  const agentReleases = db.query<{ agent: string; version: string; os: string; arch: string; size: number; sha256: string }, []>(
    'SELECT agent, version, os, arch, size, sha256 FROM agent_releases ORDER BY agent,version,os,arch',
  ).all();
  const builds = await Bun.file(join(root, 'desktop-qualifications.json')).json() as (typeof agentReleases[number] &
    { runtime?: { sha256: string; size: number; version: string } })[];
  for (const row of agentReleases) {
    const label = `${row.agent} ${row.version} ${row.os}/${row.arch}`;
    agent(row, label, 'agent');
    const runtime = builds.find(build => build.sha256 === row.sha256)?.runtime;
    if (runtime) agent(runtime, `${row.agent} runtime ${runtime.version} ${row.os}/${row.arch}`, 'agent_runtime');
  }
  const toolDir = join(data, 'tool-artifacts');
  for (const tool of db.query<{ name: string; version: string; sha256: string; size: number }, []>(
    'SELECT name, version, sha256, size FROM tool_releases WHERE sha256 IS NOT NULL AND size IS NOT NULL ORDER BY id',
  ).all()) {
    collect({ sha256: tool.sha256, size: tool.size, path: join(toolDir, tool.sha256), label: `${tool.name} ${tool.version}`, kind: 'tool' }, toolDir);
  }
  const desktopDir = join(data, 'desktop-releases');
  const desktops = db.query<{ version: string; os: string; sha256: string; size: number; artifact_path: string; kind: string }, []>(`
    SELECT version, os, sha256, size, artifact_path, 'desktop' AS kind FROM desktop_releases WHERE artifact_path IS NOT NULL
    UNION ALL
    SELECT r.version,r.os,u.sha256,u.size,u.artifact_path,'desktop_update' AS kind
      FROM desktop_release_updates u JOIN desktop_releases r ON r.id=u.release_id
    ORDER BY os, version, kind
  `).all();
  for (const row of desktops) {
    collect({ sha256: row.sha256, size: row.size, path: row.artifact_path, label: `${row.kind} ${row.version} ${row.os}`, kind: row.kind }, desktopDir);
  }
  const cliDir = join(data, 'desktop-releases');
  const cli = db.query<{ version: string; target: string; sha256: string; size: number; artifact_path: string }, []>(`
    SELECT r.version, c.target, c.sha256, c.size, c.artifact_path
      FROM desktop_release_cli_artifacts c JOIN desktop_releases r ON r.id=c.release_id
      ORDER BY r.version, c.target
  `).all();
  for (const row of cli) {
    collect({ sha256: row.sha256, size: row.size, path: row.artifact_path, label: `cli ${row.version} ${row.target}`, kind: 'desktop_cli' }, cliDir);
  }
  for (const asset of assets.values()) console.log(JSON.stringify(asset));
} finally { db.close(); }
