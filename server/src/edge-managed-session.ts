import type { Context } from 'hono';
import { ApiError } from './api';
import { hasLntnPackage, isWorkflowSkill } from './cave-package';
import { deviceActor } from './device-actor';
import { readPolicyHot } from './policy-data';
import type { ManagementOptions } from './management';
import type { IssuedSkill } from './cave-package';
import type { Store, Transaction } from './store';
import { hasToolArtifact } from './tool-releases';

export type ManagedSession = { agent: string; workspace_id: string };

/**
 * A managed host acts as the member who launched the session (contracts/work-item.md §2.5).
 * Everything reachable through this surface is bounded to that member's own work and to the
 * session's workspace; cross-member writes stay L2 and are not exposed here.
 */
export function authorizeManagedSession(store: Store, opts: ManagementOptions, sql: Pick<Transaction, 'get' | 'all'>,
  device: string, user: string, sessionId: string, releaseId: string): ManagedSession {
  const session = sql.get<{ agent: string; workspace_id: string | null; ended_at: string | null }>(`SELECT agent,workspace_id,ended_at FROM agent_sessions
    WHERE id=? AND device_id=? AND user_id=?`, [sessionId, device, user]);
  if (!session) throw new ApiError('not_found');
  if (session.ended_at !== null) throw new ApiError('forbidden');
  if (!session.workspace_id) throw new ApiError('not_found');
  const policy = readPolicyHot(sql, user);
  if (!policy || !JSON.parse(policy.tool_release_ids_json).includes(releaseId)
    || !JSON.parse(policy.allowed_agents_json).includes(session.agent)) throw new ApiError('forbidden');
  const release = store.system.get<IssuedSkill>(`SELECT name,version,sha256,size,delivery,agents_json FROM tool_releases
    WHERE id=? AND kind='skill' AND status='published' AND delivery IS NOT NULL
      AND ? IN (SELECT value FROM json_each(agents_json))`, [releaseId, session.agent]);
  if (!release || !isWorkflowSkill(release) || !hasToolArtifact(store, opts.dataDir, release)) throw new ApiError('forbidden');
  if (!hasLntnPackage(store, opts.dataDir, sql, user)) throw new ApiError('forbidden');
  return { agent: session.agent, workspace_id: session.workspace_id };
}

/** Re-authenticate inside the write transaction so a revoked device cannot finish a command. */
export function managedCommand(store: Store, opts: ManagementOptions, c: Context,
  fn: (sql: Transaction, actor: { user: string; device: string }, at: number) => Response): Promise<Response> {
  const initial = deviceActor(store, c, opts.now());
  c.header('Cache-Control', 'no-store');
  return store.tenant(initial.tenant).write((sql) => {
    const at = opts.now();
    const current = deviceActor(store, c, at);
    if (current.tenant !== initial.tenant || current.device !== initial.device || current.user !== initial.user) {
      throw new ApiError('forbidden');
    }
    return fn(sql, { user: current.user, device: current.device }, at);
  });
}
