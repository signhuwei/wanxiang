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
  return { work, project, root };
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

// The precise directory stays on the lifecycle event. A verified marker only
// influences an initial workspace assignment. Hierarchy links survive a stop.
export function bindWorkflowWorkspace(sql: Transaction, session:string, work:Context, at:string) {
  sql.run(`UPDATE agent_sessions SET workspace_id=?1,workspace_source='lntn_workflow'
    WHERE id=?2 AND workspace_id IS NULL AND workspace_source IS NULL AND (
      EXISTS (SELECT 1 FROM lntn_subcaves WHERE cave_id=?3 AND created_at<=?4) OR
      EXISTS (SELECT 1 FROM lntn_subcaves WHERE parent_workspace_id=?1 AND parent_cave_id=?3 AND created_at<=?4) OR
      (SELECT action FROM audit WHERE target=?3 AND action IN ('gngn.enable','gngn.disable') AND at<=?4
        ORDER BY at DESC,rowid DESC LIMIT 1)='gngn.enable'
    )`,[work.binding_workspace_id,session,work.work_id,at]);
}

export function eventWork(sql: Transaction, device: string, user: string,
  row: {kind: string; seq: number; session: string; at: string; workHint: ReturnType<typeof workHint>},
  contiguous: boolean, authorized: () => boolean): Context | null {
  // Restrict both lookups to bindings and membership in effect at the event time.
  const activeBinding = `FROM cave_workspace_bindings b
    JOIN cave_members m ON m.cave_id=b.cave_id AND m.user_id=b.user_id`;
  const activeScope = `b.cave_id=? AND b.device_id=? AND b.user_id=?
    AND m.status IN ('creator','member') AND m.joined_at<=? AND b.created_at<=?`;
  if (row.kind === 'session_start' || row.kind === 'session_resume') {
    if (!row.workHint) return null;
    const {work,project,root} = row.workHint;
    // A selected child workspace may inherit the correct marker from a parent
    // that was never registered. Prefer the marker's binding when both exist.
    const candidate = sql.get<Context>(`SELECT b.cave_id AS work_id,b.workspace_id AS binding_workspace_id
      ${activeBinding}
      JOIN workspaces w ON w.id=b.workspace_id AND w.device_id=b.device_id AND w.user_id=b.user_id
      JOIN workspace_locations l ON l.workspace_id=w.id AND l.device_id=w.device_id AND l.user_id=w.user_id
        AND l.root_hash=w.canonical_root_hash
      WHERE ${activeScope} AND l.root_hash IN (?,?)
      ORDER BY (l.root_hash=?) DESC LIMIT 1`, [work,device,user,row.at,row.at,project,root,project]);
    return candidate && authorized() ? candidate : null;
  }
  if (!contiguous || row.kind === 'session_end' || row.kind === 'gap') return null;
  // A later boundary already received rules out attributing older delayed events.
  // The nearest boundary can explicitly have no work, including an old Edge resume.
  const candidate = sql.get<Context>(`SELECT w.work_id,w.binding_workspace_id
    FROM (${lastBoundary}) b
    JOIN session_event_work w USING(device_id,seq) WHERE b.seq<?`, [row.session, row.seq]);
  if (!candidate) return null;
  const binding = sql.get(`SELECT 1 ${activeBinding} WHERE ${activeScope} AND b.workspace_id=?`,
    [candidate.work_id,device,user,row.at,row.at,candidate.binding_workspace_id]);
  return binding && authorized() ? candidate : null;
}
