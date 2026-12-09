import type { Context, Hono } from 'hono';
import { json } from './api';
import type { ManagementOptions } from './management';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;

/**
 * C-Si-Bus v1 read endpoints for Web line integration (p1-server.md §S4).
 * Write endpoints deferred until Web line is ready.
 */

export function busV1Routes(app: Hono, store: Store, opts: ManagementOptions) {
  // GET /v1/work-items - List work items with filtering
  app.get('/v1/work-items', c => {
    const actor = getActor(store, c, opts);
    const { box = 'owned', limit = 25, offset = 0 } = c.req.query();
    const cave_id = c.req.query('cave_id');
    const workspace_id = c.req.query('workspace_id');

    let query = 'SELECT * FROM work_items WHERE ';
    const params: (string | number)[] = [];

    switch (box) {
      case 'owned':
        query += 'owner_id=?';
        params.push(actor.userId);
        break;
      case 'assigned':
        query += 'executor_id=?';
        params.push(actor.userId);
        break;
      case 'shared':
        query += '(owner_id=? OR executor_id=?)';
        params.push(actor.userId, actor.userId);
        break;
      default:
        query += 'owner_id=?';
        params.push(actor.userId);
    }

    if (cave_id) {
      query += ' AND cave_id=?';
      params.push(cave_id);
    }

    if (workspace_id) {
      query += ' AND workspace_id=?';
      params.push(workspace_id);
    }

    query += ' ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?';
    params.push(Number(limit), Number(offset));

    const items = actor.db.all(query, params);
    const total = actor.db.get<{ n: number }>(
      query.replace('SELECT *', 'SELECT count(*) n').replace(/ORDER BY.*$/, ''),
      params.slice(0, -2)
    )!.n;

    return c.json({ items, total, limit: Number(limit), offset: Number(offset) });
  });

  // GET /v1/inbox - Member inbox (复用 member_tasks)
  app.get('/v1/inbox', c => {
    const actor = getActor(store, c, opts);
    const { limit = 25, offset = 0 } = c.req.query();

    const items = actor.db.all(
      `SELECT t.*, bmt.command_id, bmt.delivered_at, bmt.claimed_at
       FROM member_tasks t
       LEFT JOIN bus_member_targets bmt ON bmt.member_task_id = t.id
       WHERE t.assignee_id=? AND t.status IN ('assigned', 'working')
       ORDER BY t.created_at DESC
       LIMIT ? OFFSET ?`,
      [actor.userId, Number(limit), Number(offset)]
    );

    const total = actor.db.get<{ n: number }>(
      'SELECT count(*) n FROM member_tasks WHERE assignee_id=? AND status IN (?,?)',
      [actor.userId, 'assigned', 'working']
    )!.n;

    return c.json({ items, total, limit: Number(limit), offset: Number(offset) });
  });

  // GET /v1/approvals - List pending approvals
  app.get('/v1/approvals', c => {
    const actor = getActor(store, c, opts);
    const { limit = 25, offset = 0 } = c.req.query();

    // Approvals where user is the decider (requires additional authorization logic)
    const items = actor.db.all(
      `SELECT * FROM approvals
       WHERE decision IS NULL
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [Number(limit), Number(offset)]
    );

    const total = actor.db.get<{ n: number }>(
      'SELECT count(*) n FROM approvals WHERE decision IS NULL',
      []
    )!.n;

    return c.json({ items, total, limit: Number(limit), offset: Number(offset) });
  });

  // GET /v1/approvals/:id - Get specific approval
  app.get('/v1/approvals/:id', c => {
    const actor = getActor(store, c, opts);
    const id = c.req.param('id');

    const approval = actor.db.get('SELECT * FROM approvals WHERE id=?', [id]);
    if (!approval) {
      return c.json({ error: { code: 'not_found', message: '批准不存在' } }, 404);
    }

    return c.json(approval);
  });

  // GET /v1/runs - List runs (placeholder, requires run tracking)
  app.get('/v1/runs', c => {
    const actor = getActor(store, c, opts);
    const { limit = 25, offset = 0 } = c.req.query();

    // Placeholder: runs tracking not yet implemented
    return c.json({ items: [], total: 0, limit: Number(limit), offset: Number(offset) });
  });

  // GET /v1/materials - List materials
  app.get('/v1/materials', c => {
    const actor = getActor(store, c, opts);
    const { limit = 25, offset = 0 } = c.req.query();
    const cave_id = c.req.query('cave_id');

    let query = `SELECT m.*, md.id as delivery_id, md.revision as delivery_revision
                 FROM materials m
                 LEFT JOIN material_deliveries md ON md.material_id = m.id
                 WHERE m.owner_id=?`;
    const params: (string | number)[] = [actor.userId];

    if (cave_id) {
      query += ' AND m.cave_id=?';
      params.push(cave_id);
    }

    query += ' ORDER BY m.created_at DESC LIMIT ? OFFSET ?';
    params.push(Number(limit), Number(offset));

    const items = actor.db.all(query, params);
    const total = actor.db.get<{ n: number }>(
      query.replace(/SELECT .* FROM/, 'SELECT count(*) n FROM').replace(/ORDER BY.*$/, ''),
      params.slice(0, -2)
    )!.n;

    return c.json({ items, total, limit: Number(limit), offset: Number(offset) });
  });

  // GET /v1/materials/:id/claims - Material claims by delivery
  app.get('/v1/materials/:id/claims', c => {
    const actor = getActor(store, c, opts);
    const delivery_id = c.req.param('id');

    const claims = actor.db.all(
      'SELECT * FROM material_claims WHERE delivery_id=?',
      [delivery_id]
    );

    return c.json({ claims });
  });
}

function getActor(store: Store, c: Context, opts: ManagementOptions) {
  // Simplified actor extraction - in production would validate token
  const userId = c.req.header('X-User-Id') || 'usr_test';
  const tenantId = c.req.header('X-Tenant-Id') || 'ten_01J';

  return {
    userId,
    tenantId,
    db: store.tenant(tenantId),
    now: opts.now()
  };
}
