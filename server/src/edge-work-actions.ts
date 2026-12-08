import type { Hono } from 'hono';
import { ApiError, field, json } from './api';
import { iso } from './credentials';
import { authorizeManagedSession, managedCommand } from './edge-managed-session';
import { strictObject } from './routing-http';
import type { ManagementOptions } from './management';
import type { Store, Transaction } from './store';
import { createWorkItem, performWorkItemTransition, visibleWorkItem, workItemDetail } from './work-items';

function workspaceOnDevice(sql: Transaction, workspace: string, user: string, device: string) {
  const row = sql.get<{ device_id: string; user_id: string }>('SELECT device_id,user_id FROM workspaces WHERE id=?', [workspace]);
  if (!row || row.user_id !== user || row.device_id !== device) throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
}

export function edgeWorkActionRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const command = (c: Parameters<typeof managedCommand>[2],
    fn: Parameters<typeof managedCommand>[3]) => managedCommand(store, opts, c, fn);

  // Create a draft addressed to the session's own member. This is the agent's
  // "建草稿" verb; the title and text are exactly what the member asked for.
  app.post('/v1/edge/work-items', async c => {
    const body = strictObject(await json(c), 'body',
      ['session_id', 'release_id', 'title', 'body', 'cave_id', 'parent_id', 'workspace_id', 'idempotency_key']);
    const sessionId = field(body.session_id, 'session_id');
    const releaseId = field(body.release_id, 'release_id');
    const key = body.idempotency_key === undefined ? null : field(body.idempotency_key, 'idempotency_key', 128);
    return command(c, (sql, { user, device }, at) => {
      const session = authorizeManagedSession(store, opts, sql, device, user, sessionId, releaseId);
      if (body.workspace_id !== undefined && field(body.workspace_id, 'workspace_id') !== session.workspace_id) {
        throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
      }
      const { status, item } = createWorkItem(store, opts, sql, user, at, {
        executor_kind: 'member', executor_id: user,
        title: body.title, body: body.body === undefined ? '' : body.body,
        ...(body.cave_id !== undefined && { cave_id: body.cave_id }),
        ...(body.parent_id !== undefined && { parent_id: body.parent_id }),
        ...(body.workspace_id !== undefined && { workspace_id: body.workspace_id }),
      }, key);
      return c.json(workItemDetail(sql, store, item, user), status);
    });
  });

  // Submit to the member themself. Repeating it after success is a no-op.
  app.post('/v1/edge/work-items/:id/submit', async c => {
    const body = strictObject(await json(c), 'body', ['session_id', 'release_id']);
    const sessionId = field(body.session_id, 'session_id');
    const releaseId = field(body.release_id, 'release_id');
    return command(c, (sql, { user, device }, at) => {
      authorizeManagedSession(store, opts, sql, device, user, sessionId, releaseId);
      const item = visibleWorkItem(sql, c.req.param('id')!, user);
      if (item.owner_id !== user) throw new ApiError('forbidden');
      if (item.status === 'submitted') return c.json(workItemDetail(sql, store, item, user));
      const next = performWorkItemTransition(store, opts, sql,
        { item, action: 'submit', body: {}, user, at: iso(at) });
      return c.json(workItemDetail(sql, store, next, user));
    });
  });

  // Start the item in the session's own workspace. A submitted item is claimed
  // and started in one transaction so the agent needs no separate claim verb.
  app.post('/v1/edge/work-items/:id/start', async c => {
    const body = strictObject(await json(c), 'body', ['session_id', 'release_id', 'workspace_id']);
    const sessionId = field(body.session_id, 'session_id');
    const releaseId = field(body.release_id, 'release_id');
    return command(c, (sql, { user, device }, at) => {
      const session = authorizeManagedSession(store, opts, sql, device, user, sessionId, releaseId);
      const workspace = body.workspace_id === undefined ? session.workspace_id : field(body.workspace_id, 'workspace_id');
      if (workspace !== session.workspace_id) throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
      workspaceOnDevice(sql, workspace, user, device);
      let item = visibleWorkItem(sql, c.req.param('id')!, user);
      if (item.owner_id !== user && item.executor_id !== user) throw new ApiError('forbidden');
      const stamp = iso(at);
      if (item.status === 'submitted') {
        item = performWorkItemTransition(store, opts, sql,
          { item, action: 'claim', body: { workspace_id: workspace }, user, at: stamp });
      }
      if (item.status === 'claimed') {
        const claim = sql.get<{ user_id: string; device_id: string; workspace_id: string }>(
          `SELECT user_id,device_id,workspace_id FROM work_item_locations WHERE work_item_id=? AND released_at IS NULL`, [item.id]);
        if (!claim || claim.user_id !== user || claim.device_id !== device || claim.workspace_id !== workspace) {
          throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
        }
        item = performWorkItemTransition(store, opts, sql, { item, action: 'start', body: {}, user, at: stamp });
      }
      if (item.status !== 'running') throw new ApiError('conflict', { revision: item.revision, status: item.status });
      return c.json({ ...workItemDetail(sql, store, item, user),
        launch: { work_item_id: item.id, workspace_id: workspace, device_id: device } });
    });
  });
}
