import type { Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { iso } from './credentials';
import { expectRevision, int, pagination, tenantActor } from './management';
import type { Store } from './store';

export const unassigned = 'unassigned';
export const workspaceName = "coalesce(nullif(w.display_name, ''), '工作空间 ' || substr(w.id, -8))";
const targetScope = 'w.user_id = s.user_id AND w.device_id = s.device_id AND w.id IS NOT s.workspace_id';
export const hasWorkspaceTarget = `EXISTS (SELECT 1 FROM workspaces w WHERE ${targetScope})`;

export function workspaceId(value: unknown) {
  if (typeof value !== 'string' || !/^wsp_[0-9a-f]{32}$/.test(value)) invalid('workspace_id');
  return value;
}

export type WorkspaceChange = {
  type: 'workspace'; user_id: string; session_id: string; previous_workspace_id: string; workspace_id: string;
};

export function workspaceAssignmentRoutes(app: Hono, store: Store, now: () => number, secret: string,
  publish: (tenant: string, entries: WorkspaceChange[]) => void) {
  const path = '/v1/observe/sessions/:id';
  app.get(path + '/workspace-options', c => {
    const actor = tenantActor(store, c, now());
    const id = field(c.req.param('id'), 'session_id');
    const p = pagination(c);
    if (!actor.db.get('SELECT 1 FROM agent_sessions WHERE id = ? AND user_id = ?', [id, actor.userId])) throw new ApiError('not_found');
    const from = `FROM agent_sessions s JOIN workspaces w ON ${targetScope} WHERE s.id = ? AND s.user_id = ?
      AND instr(lower(${workspaceName} || ' ' || w.id), lower(?)) > 0`;
    const params = [id, actor.userId, p.query];
    const { n } = actor.db.get<{ n: number }>(`SELECT count(*) AS n ${from}`, params)!;
    const rows = actor.db.all<{ id: string; display_name: string; device_id: string }>(`SELECT w.id, ${workspaceName} AS display_name, w.device_id ${from}
      ORDER BY display_name, w.id LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
    return c.json(p.page(rows.map(row => ({ ...row, actions: ['read'] })), n));
  });

  app.put(path + '/workspace', async c => {
    const initial = tenantActor(store, c, now());
    const id = field(c.req.param('id'), 'session_id');
    const body = await json(c);
    const target = workspaceId(body.workspace_id);
    const revision = int(body.revision, 'revision', 1);
    if (!c.req.header('Idempotency-Key')) invalid('Idempotency-Key');
    const op = operation(c, secret, now(), initial.userId, body);
    let change: WorkspaceChange | undefined;
    const response = await initial.db.write(sql => {
      const actor = tenantActor(store, c, now());
      const session = sql.get<{ device_id: string; workspace_id: string | null; revision: number }>(
        'SELECT device_id, workspace_id, revision FROM agent_sessions WHERE id = ? AND user_id = ?', [id, actor.userId]);
      if (!session || !sql.get('SELECT 1 FROM workspaces WHERE id = ? AND device_id = ? AND user_id = ?',
        [target, session.device_id, actor.userId])) throw new ApiError('not_found');
      const replay = op.read(sql);
      if (replay) return replay;
      expectRevision(revision, session.revision);
      if (session.workspace_id !== target) {
        sql.run("UPDATE agent_sessions SET workspace_id = ?, workspace_source = 'manual', revision = revision + 1 WHERE id = ?", [target, id]);
        change = { type: 'workspace', user_id: actor.userId, session_id: id, previous_workspace_id: session.workspace_id ?? unassigned, workspace_id: target };
        sql.run('INSERT INTO audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
          ['aud_' + ulid(), actor.userId, 'session.workspace.reassign', id, JSON.stringify({ previous_workspace_id: change.previous_workspace_id,
            workspace_id: target, previous_revision: revision, revision: revision + 1 }), iso(now())]);
      }
      return op.complete(sql, { status: 200, payload: { id, workspace_id: target, revision: change ? revision + 1 : revision } });
    });
    if (change) publish(initial.id, [change]);
    return response;
  });
}
