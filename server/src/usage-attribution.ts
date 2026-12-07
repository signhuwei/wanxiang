import type { Transaction } from './store';

/**
 * Resolve where a metered request happened (contracts/work-item.md §2.6).
 *
 * The session binding is the authoritative source: the Edge writes it from the
 * session_start/session_resume workspace hint before any usage can be sent.
 * A delegation's managed/native session id is not an agent_session row — the
 * delegation bind records the workspace on the grant instead, which is the
 * work-item launch receipt the contract names as the second source.
 *
 * Returns null when neither source can prove a workspace; callers refuse the
 * receipt rather than write a placeholder.
 */
export function usageWorkspace(sql: Pick<Transaction, 'get'>, device: string, session: string | null): string | null {
  if (!session) return null;
  const bound = sql.get<{ workspace_id: string | null }>(
    'SELECT workspace_id FROM agent_sessions WHERE id = ? AND device_id = ?', [session, device]);
  if (bound?.workspace_id) return bound.workspace_id;
  const grant = sql.get<{ workspace_id: string | null }>(
    `SELECT workspace_id FROM task_delegations
      WHERE device_id = ? AND workspace_id IS NOT NULL AND (native_session_id = ? OR session_id = ?)`,
    [device, session, session]);
  return grant?.workspace_id ?? null;
}
