import { randomUUID } from 'node:crypto';
import type { Transaction } from './store';

function directoryHash(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) return null;
  const digest = value.toLowerCase();
  return digest === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' || /^0+$/.test(digest) ? null : digest;
}

function directoryName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || /[/\\\x00-\x1f\x7f]/u.test(value)) return null;
  return value === '.' || value === '..' ? null : value;
}

export function bindWorkspace(sql: Transaction, device: string, user: string, session: string, kind: string, payload: Record<string, unknown>) {
  if (kind !== 'session_start' && kind !== 'session_resume') return;
  const explicit = Object.hasOwn(payload, 'workspace');
  const hint = payload.workspace;
  const legacy = kind === 'session_start' ? directoryHash(payload.cwd_hash) : null;
  const descriptor = typeof hint === 'object' && hint !== null && !Array.isArray(hint) ? hint as Record<string, unknown> : null;
  const root = explicit ? directoryHash(descriptor?.root_hash) : legacy;
  if (!root) return;
  const name = directoryName(descriptor?.name);
  const binding = sql.get<{workspace_id: string | null; workspace_source: string | null}>(
    'SELECT workspace_id,workspace_source FROM agent_sessions WHERE id=? AND device_id=? AND user_id=?', [session, device, user]);
  if (!binding || binding.workspace_source === 'manual') return;

  const lookup = (digest: string) => sql.get<{workspace_id:string}>(
    'SELECT workspace_id FROM workspace_locations WHERE device_id=? AND user_id=? AND root_hash=?', [device,user,digest])?.workspace_id;
  const known = lookup(root);
  // A legacy Edge may have hashed the spelling selected by the user before canonicalization.
  const alias = explicit && legacy && legacy !== root ? lookup(legacy) : undefined;
  if (binding.workspace_id && binding.workspace_id !== (known ?? alias)) return;
  const id = known ?? alias ?? 'wsp_' + randomUUID().replaceAll('-', '');
  if (!known && !alias) {
    sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name) VALUES (?,?,?,?)', [id,device,user,name]);
  } else if (name) {
    sql.run('UPDATE workspaces SET display_name=? WHERE id=? AND display_name IS NULL', [name,id]);
  }
  if (!known) sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)', [device,user,root,id]);
  if (explicit && legacy && legacy !== root && !alias) {
    sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)', [device,user,legacy,id]);
  }
  if (!binding.workspace_id) {
    sql.run('UPDATE agent_sessions SET workspace_id=?,workspace_source=? WHERE id=?', [id,explicit ? 'edge_root' : 'legacy_cwd_hash',session]);
  }
}
