import { randomUUID } from 'node:crypto';
import type { Transaction } from './store';

const unusableDigests = new Set([
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', // empty string
  '0000000000000000000000000000000000000000000000000000000000000000',
  'cdb4ee2aea69cc6a83331bbe96dc2caa9a299d21329efb0336fc02a82e1839a8', // "."
]);
const legacyCli = new Set(['claude-code', 'codex', 'kimi-code']);
const corroboratableDesktop = new Set(['deepseek-desktop', 'claude-desktop', 'workbuddy']);

export function directoryHash(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) return null;
  const digest = value.toLowerCase();
  return unusableDigests.has(digest) ? null : digest;
}

// Old Codex Desktop reused the launch cwd for private native threads as well.
// Even an independently verified directory of that name is not session evidence.
export function legacyDirectoryHash(payload: Record<string, unknown>) {
  const agent = payload.agent;
  return typeof agent === 'string' && (legacyCli.has(agent) || corroboratableDesktop.has(agent))
    ? directoryHash(payload.cwd_hash) : null;
}

function directoryName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || /[/\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)) return null;
  return value === '.' || value === '..' ? null : value;
}

// Keep session bodies opaque. Normalize only the new, optional lifecycle metadata.
export function workspacePayload(kind: string, payload: Record<string, unknown>) {
  if ((kind !== 'session_start' && kind !== 'session_resume') || !Object.hasOwn(payload, 'workspace')) return payload;
  const hint = payload.workspace;
  const object = hint && typeof hint === 'object' && !Array.isArray(hint) ? hint as Record<string, unknown> : {};
  const root = directoryHash(object.root_hash);
  const name = directoryName(object.name);
  return {...payload, workspace: root ? {root_hash: root, ...(name && {name})} : null};
}

type Location = {id: string; canonical_root_hash: string | null};

// A device-reported root hash is enough to attribute work even when the
// directory has no cave: the workspace is the location, the cave is only an
// aggregate (rework-v2 §3.1). Delegations use this before they have any
// agent_session to carry the binding.
export function bindDeviceWorkspace(sql: Transaction, device: string, user: string, root: string, name?: string | null) {
  const known = sql.get<{ workspace_id: string }>(
    'SELECT workspace_id FROM workspace_locations WHERE device_id=? AND user_id=? AND root_hash=?', [device, user, root]);
  if (known) return known.workspace_id;
  const id = 'wsp_' + randomUUID().replaceAll('-', '');
  sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES (?,?,?,?,?)',
    [id, device, user, name ?? null, root]);
  sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)', [device, user, root, id]);
  return id;
}

export function bindWorkspace(sql: Transaction, device: string, user: string, session: string, kind: string, payload: Record<string, unknown>, mode: 'ingest' | 'backfill' = 'ingest') {
  if (kind !== 'session_start' && kind !== 'session_resume') return;
  const explicit = Object.hasOwn(payload, 'workspace');
  const hint = payload.workspace as {root_hash:string; name?:string} | null | undefined;
  const legacy = kind === 'session_start' ? legacyDirectoryHash(payload) : null;
  const root = explicit ? hint?.root_hash : legacy;
  if (!root) return;
  const binding = sql.get<{workspace_id: string | null; workspace_source: string | null}>(
    'SELECT workspace_id,workspace_source FROM agent_sessions WHERE id=? AND device_id=? AND user_id=?', [session, device, user]);
  if (!binding || binding.workspace_source === 'manual') return;

  const lookup = (digest: string) => sql.get<Location>(
    'SELECT w.id,w.canonical_root_hash FROM workspace_locations l JOIN workspaces w ON w.id=l.workspace_id WHERE l.device_id=? AND l.user_id=? AND l.root_hash=?',
    [device, user, digest]);
  const known = lookup(root);
  const trusted = explicit || (typeof payload.agent === 'string' && legacyCli.has(payload.agent));
  if (!trusted && !known) {
    if (!binding.workspace_id) sql.run('UPDATE agent_sessions SET workspace_legacy_hash=? WHERE id=?', [root,session]);
    return;
  }

  // Promote a legacy spelling only while the location is compatible with the canonical root.
  const alias = explicit && legacy && legacy !== root ? lookup(legacy) : null;
  const usableAlias = alias && (!alias.canonical_root_hash || alias.canonical_root_hash === root) ? alias : null;
  const space = known ?? usableAlias;
  if (binding.workspace_id && binding.workspace_id !== space?.id) return;
  const id = space?.id ?? 'wsp_' + randomUUID().replaceAll('-', '');
  if (!space) {
    sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES (?,?,?,?,?)',
      [id,device,user,hint?.name ?? null,explicit ? root : null]);
  } else if (explicit) {
    sql.run('UPDATE workspaces SET display_name=coalesce(display_name,?), canonical_root_hash=coalesce(canonical_root_hash,?) WHERE id=?',
      [hint?.name ?? null,root,id]);
  }
  if (!known) sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)', [device,user,root,id]);
  if (explicit && legacy && legacy !== root && !alias) {
    sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)', [device,user,legacy,id]);
  }
  if (!binding.workspace_id) {
    const source = explicit ? 'edge_root' : trusted ? 'legacy_cwd_hash' : 'corroborated_cwd_hash';
    sql.run('UPDATE agent_sessions SET workspace_id=?,workspace_source=? WHERE id=?', [id,source,session]);
  }
  sql.run("UPDATE agent_sessions SET workspace_id=?,workspace_source='corroborated_cwd_hash',revision=revision+? WHERE device_id=? AND user_id=? AND workspace_id IS NULL AND workspace_source IS NULL AND workspace_legacy_hash IN (SELECT root_hash FROM workspace_locations WHERE workspace_id=?)",
    [id,mode === 'ingest' ? 1 : 0,device,user,id]);
}
