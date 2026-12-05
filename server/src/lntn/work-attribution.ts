import { directoryHash } from '../workspace-binding';
import type { Transaction } from '../store';

export function workHint(kind: string, workspace: unknown) {
  if (kind !== 'session_start' && kind !== 'session_resume') return null;
  if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) return null;
  const fields = workspace as Record<string, unknown>;
  const root = directoryHash(fields.root_hash);
  const project = Object.hasOwn(fields, 'work_root_hash') ? directoryHash(fields.work_root_hash) : root;
  const work = fields.work_id;
  if (!root || !project || typeof work !== 'string' || !/^cav_[0-9A-HJKMNP-TV-Z]{26}$/.test(work)) return null;
  return { work, project };
}

// Always choose the newest boundary first, including one without a marker.
const lastBoundary = `SELECT device_id,seq FROM session_events WHERE session_id=?
  AND kind IN ('session_start','session_resume','session_end','gap') ORDER BY seq DESC LIMIT 1`;

export function progressWorkspace(sql: Pick<Transaction, 'get'>, session: string, work: string, user: string) {
  // Only an acknowledged boundary with no newer unacknowledged session activity can
  // prove the current execution location. Old session.workspace_id is historical.
  const location = sql.get<{workspace_id: string | null}>(`SELECT CASE
      WHEN w.work_id IS NULL THEN exact.workspace_id
      WHEN w.work_id=? THEN w.binding_workspace_id END AS workspace_id
    FROM (${lastBoundary}) boundary
    JOIN session_events e USING(device_id,seq)
    JOIN ingest_cursors i ON i.device_id=e.device_id AND e.seq<=i.ack_seq
    LEFT JOIN session_event_work w ON w.device_id=e.device_id AND w.seq=e.seq
    LEFT JOIN workspace_locations exact ON exact.device_id=e.device_id AND exact.user_id=?
      AND exact.root_hash=json_extract(e.payload_json,'$.workspace.root_hash')
    WHERE e.kind IN ('session_start','session_resume') AND NOT EXISTS (
      SELECT 1 FROM session_events pending WHERE pending.session_id=e.session_id AND pending.seq>i.ack_seq)`,
    [work,session,user]);
  return location?.workspace_id ?? null;
}

type Context = { work_id: string; binding_workspace_id: string };

export function eventWork(sql: Transaction, device: string, user: string,
  row: {kind: string; seq: number; session: string; at: string; workHint: ReturnType<typeof workHint>},
  contiguous: boolean, authorized: () => boolean): Context | null {
  let candidate: Context | null;
  if (row.kind === 'session_start' || row.kind === 'session_resume') {
    if (!row.workHint) return null;
    const workspace = sql.get<{id: string}>(`SELECT w.id FROM workspace_locations l
      JOIN workspaces w ON w.id=l.workspace_id AND w.canonical_root_hash=l.root_hash
      WHERE l.device_id=? AND l.user_id=? AND l.root_hash=?`, [device, user, row.workHint.project]);
    if (!workspace) return null;
    candidate = { work_id: row.workHint.work, binding_workspace_id: workspace.id };
  } else {
    if (!contiguous || row.kind === 'session_end' || row.kind === 'gap') return null;
    // A later boundary already received rules out attributing older delayed events.
    // The nearest boundary can explicitly have no work, including an old Edge resume.
    candidate = sql.get<Context>(`SELECT w.work_id,w.binding_workspace_id
      FROM (${lastBoundary}) b
      JOIN session_event_work w USING(device_id,seq) WHERE b.seq<?`, [row.session, row.seq]);
    if (!candidate) return null;
  }
  const binding = sql.get(`SELECT 1 FROM cave_workspace_bindings b
    JOIN cave_members m ON m.cave_id=b.cave_id AND m.user_id=b.user_id
    WHERE b.cave_id=? AND b.workspace_id=? AND b.device_id=? AND b.user_id=?
      AND m.status IN ('creator','member') AND m.joined_at<=? AND b.created_at<=?`,
    [candidate.work_id, candidate.binding_workspace_id, device, user, row.at, row.at]);
  return binding && authorized() ? candidate : null;
}
