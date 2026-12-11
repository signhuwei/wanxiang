import type { Hono } from 'hono';
import { ApiError, field, invalid, json, operation } from './api';
import { hash, iso } from './credentials';
import { authorizeManagedSession, managedCommand } from './edge-managed-session';
import { strictObject } from './routing-http';
import type { ManagementOptions } from './management';
import type { Store, Transaction } from './store';
import { createV2MemberWorkItem, mirrorWorkItemToLegacy, workItemWriteMode } from './work-item-write';
import { createWorkItem, performWorkItemTransition, visibleWorkItem, workItemDetail } from './work-items';

function workspaceOnDevice(sql: Transaction, workspace: string, user: string, device: string) {
  const row = sql.get<{ device_id: string; user_id: string }>('SELECT device_id,user_id FROM workspaces WHERE id=?', [workspace]);
  if (!row || row.user_id !== user || row.device_id !== device) throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
}

function actionKey(c: Parameters<typeof operation>[0], session: string, action: string, workItem: string) {
  const edgeAction = 'lntn_work_' + action;
  return c.req.header('Idempotency-Key') ?? `edge:${hash(JSON.stringify([edgeAction, session, workItem]))}`;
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
    const bodyKey = body.idempotency_key === undefined ? undefined : field(body.idempotency_key, 'idempotency_key', 128);
    const key = bodyKey ?? c.req.header('Idempotency-Key');
    if (key === undefined) invalid('Idempotency-Key');
    const opParams = { action: 'create', session_id: sessionId, release_id: releaseId,
      ...Object.fromEntries(Object.entries(body).filter(([name]) => name !== 'idempotency_key')) };
    const op = operation(c, opts.codeSecret, opts.now(), 'edge:create:' + sessionId, opParams, c.req.path, key, 200);
    return command(c, (sql, { user, device }, at) => {
      const session = authorizeManagedSession(store, opts, sql, device, user, sessionId, releaseId);
      if (body.workspace_id !== undefined && field(body.workspace_id, 'workspace_id') !== session.workspace_id) {
        throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
      }
      const replay = op.read(sql);
      if (replay) return replay;
      const input = {
        executor_kind: 'member', executor_id: user,
        title: body.title, body: body.body === undefined ? '' : body.body,
        ...(body.cave_id !== undefined && { cave_id: body.cave_id }),
        ...(body.parent_id !== undefined && { parent_id: body.parent_id }),
        ...(body.workspace_id !== undefined && { workspace_id: body.workspace_id }),
      };
      if (workItemWriteMode(sql) === 'v2') {
        const result = createV2MemberWorkItem(store, opts, sql, user, at, input, key);
        const item = visibleWorkItem(sql, result.id, user);
        return op.complete(sql, { status: result.status, payload: workItemDetail(sql, store, item, user) });
      }
      const { status, item } = createWorkItem(store, opts, sql, user, at, input, key);
      return op.complete(sql, { status, payload: workItemDetail(sql, store, item, user) });
    });
  });

  // Submit to the member themself. Repeating it after success is a no-op.
  app.post('/v1/edge/work-items/:id/submit', async c => {
    const body = strictObject(await json(c), 'body', ['session_id', 'release_id']);
    const sessionId = field(body.session_id, 'session_id');
    const releaseId = field(body.release_id, 'release_id');
    const workItemId = c.req.param('id')!;
    const key = actionKey(c, sessionId, 'submit', workItemId);
    const op = operation(c, opts.codeSecret, opts.now(), 'edge:submit:' + sessionId + ':' + workItemId,
      { action: 'submit', session_id: sessionId, release_id: releaseId, work_item_id: workItemId }, c.req.path, key, 200);
    return command(c, (sql, { user, device }, at) => {
      authorizeManagedSession(store, opts, sql, device, user, sessionId, releaseId);
      const item = visibleWorkItem(sql, workItemId, user);
      if (item.owner_id !== user) throw new ApiError('forbidden');
      const replay = op.read(sql);
      if (replay) return replay;
      if (item.status === 'submitted') {
        const payload = workItemDetail(sql, store, item, user) as Record<string, unknown>;
        return op.complete(sql, { status: 200, payload });
      }
      const next = performWorkItemTransition(store, opts, sql,
        { item, action: 'submit', body: {}, user, at: iso(at) });
      const updated = workItemDetail(sql, store, next, user) as Record<string, unknown>;
      if (workItemWriteMode(sql) === 'v2') mirrorWorkItemToLegacy(sql, next, iso(at));
      return op.complete(sql, { status: 200, payload: updated });
    });
  });

  // Start the item in the session's own workspace. A submitted item is claimed
  // and started in one transaction so the agent needs no separate claim verb.
  app.post('/v1/edge/work-items/:id/start', async c => {
    const body = strictObject(await json(c), 'body', ['session_id', 'release_id', 'workspace_id']);
    const sessionId = field(body.session_id, 'session_id');
    const releaseId = field(body.release_id, 'release_id');
    const workItemId = c.req.param('id')!;
    const key = actionKey(c, sessionId, 'start', workItemId);
    const op = operation(c, opts.codeSecret, opts.now(), 'edge:start:' + sessionId + ':' + workItemId,
      { action: 'start', session_id: sessionId, release_id: releaseId, work_item_id: workItemId,
        workspace_id: body.workspace_id ?? null }, c.req.path, key, 200);
    return command(c, (sql, { user, device }, at) => {
      const session = authorizeManagedSession(store, opts, sql, device, user, sessionId, releaseId);
      const workspace = body.workspace_id === undefined ? session.workspace_id : field(body.workspace_id, 'workspace_id');
      if (workspace !== session.workspace_id) throw new ApiError('forbidden', { reason: 'workspace_mismatch' });
      workspaceOnDevice(sql, workspace, user, device);
      let item = visibleWorkItem(sql, workItemId, user);
      if (item.owner_id !== user && item.executor_id !== user) throw new ApiError('forbidden');
      const replay = op.read(sql);
      if (replay) return replay;
      const stamp = iso(at);
      if (item.status === 'running') {
        const active = sql.get<{ workspace_id: string; device_id: string }>(
          `SELECT workspace_id,device_id FROM work_item_locations
           WHERE work_item_id=? AND released_at IS NULL`, [item.id]);
        throw new ApiError('conflict', {
          reason: 'already_started',
          active_location: active ?? null,
        });
      }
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
      if (workItemWriteMode(sql) === 'v2') mirrorWorkItemToLegacy(sql, item, stamp);
      const claim = sql.get<{ workspace_id: string; device_id: string }>(
        `SELECT workspace_id,device_id FROM work_item_locations WHERE work_item_id=? AND released_at IS NULL`, [item.id]);
      if (!claim) throw new ApiError('conflict', { reason: 'location_missing' });
      const payload = { ...workItemDetail(sql, store, item, user),
        launch: { work_item_id: item.id, workspace_id: claim.workspace_id, device_id: claim.device_id } } as Record<string, unknown>;
      return op.complete(sql, { status: 200, payload });
    });
  });
}
