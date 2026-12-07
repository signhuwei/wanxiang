import type { Transaction } from './store';

export type Attribution = { workspace_id: string; work_item_id: string | null; cave_id: string | null };

/**
 * Resolve where and for what a metered request happened
 * (contracts/work-item.md §2.6).
 *
 * The session binding is the authoritative workspace source: the Edge writes
 * it from the session_start/session_resume workspace hint before any usage can
 * be sent. A delegation's managed/native session id is not an agent_session
 * row — the delegation bind records the workspace on the grant instead, which
 * is the work-item launch receipt the contract names as the second source.
 *
 * The work item comes from the delegation's launch receipt and its cave is
 * derived from that work item, stored redundantly for single-table aggregates.
 * Returns null when no source can prove a workspace; callers refuse the
 * receipt rather than write a placeholder.
 */
export function usageAttribution(sql: Pick<Transaction, 'get'>, device: string, session: string | null): Attribution | null {
  if (!session) return null;
  const bound = sql.get<{ workspace_id: string | null }>(
    'SELECT workspace_id FROM agent_sessions WHERE id = ? AND device_id = ?', [session, device]);
  const grant = sql.get<{ workspace_id: string | null; work_item_id: string | null }>(
    `SELECT workspace_id, work_item_id FROM task_delegations
      WHERE device_id = ? AND (native_session_id = ? OR session_id = ?)`, [device, session, session]);
  const workspace = bound?.workspace_id ?? grant?.workspace_id ?? null;
  if (!workspace) return null;
  const workItem = grant?.work_item_id ?? null;
  const cave = workItem
    ? sql.get<{ cave_id: string | null }>('SELECT cave_id FROM work_items WHERE id = ?', [workItem])?.cave_id ?? null
    : null;
  return { workspace_id: workspace, work_item_id: workItem, cave_id: cave };
}

/** Workspace-only view, kept for callers that only gate on attribution. */
export function usageWorkspace(sql: Pick<Transaction, 'get'>, device: string, session: string | null): string | null {
  return usageAttribution(sql, device, session)?.workspace_id ?? null;
}
