import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { bearer, hash, iso } from './credentials';
import { enumField, pagination, tenantActor, type ManagementOptions } from './management';
import { workspaceId } from './observe-workspaces';
import { sessionStatus } from './session-lifecycle';
import type { Store } from './store';

// Keep browser sessions working and resolve device credentials the same way as /v1/edge/ws.
export async function getBusActor(store: Store, c: Context, at: number) {
  try {
    return { ...tenantActor(store, c, at), deviceId: null, tokenHash: null };
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'unauthenticated') throw error;
  }
  const token = bearer(c.req.header('Authorization'));
  if (!token) throw new ApiError('unauthenticated');
  const tokenHash = hash(token);
  const match = await store.device(tokenHash);
  if (!match || !activeTenant(store, match.id)) throw new ApiError('unauthenticated');
  const db = store.tenant(match.id);
  const device = db.get<{ id: string; userId: string; group_id: string | null }>(`SELECT d.id,d.user_id AS userId,m.group_id
    FROM devices d JOIN members m ON m.user_id=d.user_id
    WHERE d.token_hash=? AND d.status='active' AND d.token_expires_at>? AND m.status='active'`, [tokenHash, iso(at)]);
  if (!device) throw new ApiError('unauthenticated');
  return { id: match.id, db, userId: device.userId, role: 'member', group_id: device.group_id, deviceId: device.id, tokenHash };
}

function activeTenant(store: Store, id: string) {
  return store.system.get("SELECT 1 FROM tenants WHERE id=? AND status='active'", [id]);
}

export function busV1Routes(app: Hono, store: Store, opts: ManagementOptions) {
  const actor = (c: Context) => getBusActor(store, c, opts.now());

  app.put('/v1/workspaces/:id/space', async c => {
    const workspace = workspaceId(c.req.param('id'));
    const body = await json(c);
    if ((body.space_id === undefined) === (body.name === undefined)) invalid('space_id', 'name');
    const target = body.space_id === undefined ? null : field(body.space_id, 'space_id');
    const name = target === null ? field(body.name, 'name', 160).trim() : null;
    const { db, id: tenant, userId, deviceId, tokenHash } = await actor(c);
    const binding = await db.write(sql => {
      const at = opts.now();
      if (deviceId) {
        if (!activeTenant(store, tenant) || !sql.get(`SELECT 1 FROM devices d JOIN members m ON m.user_id=d.user_id
          WHERE d.id=? AND d.token_hash=? AND d.token_expires_at>? AND d.status='active' AND m.status='active'`,
        [deviceId, tokenHash, iso(at)])) throw new ApiError('unauthenticated');
      } else {
        tenantActor(store, c, at);
      }
      if (!sql.get('SELECT 1 FROM workspaces WHERE id=? AND user_id=? AND (? IS NULL OR device_id=?)',
        [workspace, userId, deviceId, deviceId])) throw new ApiError('not_found');
      const existing = sql.get<{ space_id: string; bound_at: string; name: string; owner_id: string }>(`SELECT b.space_id,b.bound_at,s.name,s.owner_id
        FROM space_workspaces b JOIN spaces s ON s.id=b.space_id WHERE b.workspace_id=?`, [workspace]);
      if (existing?.space_id === target || (name !== null && existing?.name === name && existing.owner_id === userId)) {
        return { space_id: existing.space_id, workspace_id: workspace, bound_at: existing.bound_at };
      }
      const bound_at = iso(at);
      let space_id = target;
      if (space_id === null) {
        if (existing) throw new ApiError('conflict', { reason: 'workspace_already_bound' });
        space_id = 'spc_' + ulid(at);
        sql.run('INSERT INTO spaces(id,name,owner_id,created_at) VALUES (?,?,?,?)', [space_id, name, userId, bound_at]);
      } else if (!sql.get('SELECT 1 FROM spaces WHERE id=? AND owner_id=?', [space_id, userId])) {
        throw new ApiError('not_found');
      }
      sql.run(`INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES (?,?,?)
        ON CONFLICT(workspace_id) DO UPDATE SET space_id=excluded.space_id,bound_at=excluded.bound_at`, [space_id, workspace, bound_at]);
      // Adopt unassigned historical rows once; later rebinding preserves their original attribution.
      const historicalSpace = existing?.space_id ?? space_id;
      sql.run(`UPDATE work_items SET space_id=? WHERE space_id IS NULL AND (workspace_id=? OR
        (workspace_id IS NULL AND id IN (SELECT work_item_id FROM work_item_locations WHERE workspace_id=? AND released_at IS NULL)))`,
      [historicalSpace, workspace, workspace]);
      sql.run('UPDATE agent_sessions SET space_id=? WHERE space_id IS NULL AND workspace_id=?', [historicalSpace, workspace]);
      return { space_id, workspace_id: workspace, bound_at };
    });
    return c.json(binding);
  });

  app.get('/v1/inbox', async c => {
    const { db, userId } = await actor(c);
    const p = pagination(c);
    const where = "WHERE t.assignee_id=? AND t.status IN ('assigned','working')";
    const items = db.all(`SELECT t.*,b.command_id,b.delivered_at,b.claimed_at FROM member_tasks t
      LEFT JOIN bus_member_targets b ON b.member_task_id=t.id ${where}
      ORDER BY t.created_at DESC,t.id LIMIT ? OFFSET ?`, [userId, p.limit, p.offset]);
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM member_tasks t ${where}`, [userId])!;
    return c.json(p.page(items, n));
  });

  app.get('/v1/approvals', async c => {
    const { db, userId } = await actor(c);
    const p = pagination(c);
    const where = 'FROM approvals a JOIN devices d ON d.id=a.install_id WHERE d.user_id=? AND a.decision IS NULL';
    const items = db.all(`SELECT a.* ${where} ORDER BY a.created_at DESC,a.id LIMIT ? OFFSET ?`, [userId, p.limit, p.offset]);
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n ${where}`, [userId])!;
    return c.json(p.page(items, n));
  });

  app.get('/v1/approvals/:id', async c => {
    const { db, userId } = await actor(c);
    const approval = db.get(`SELECT a.* FROM approvals a JOIN devices d ON d.id=a.install_id
      WHERE a.id=? AND d.user_id=?`, [c.req.param('id'), userId]);
    if (!approval) throw new ApiError('not_found');
    return c.json(approval);
  });

  app.post('/v1/approvals/:id/decision', async c => {
    const body = await json(c);
    const active = await actor(c);
    const op = operation(c, opts.codeSecret, opts.now(), active.userId, body);
    const result = await active.db.write(sql => {
      const at = opts.now();
      const { userId } = active;
      const approval = sql.get<{ id: string; install_id: string; decision: string | null; decided_by: string | null; decided_at: string | null }>(
        `SELECT a.id,a.install_id,a.decision,a.decided_by,a.decided_at FROM approvals a
         JOIN devices d ON d.id=a.install_id WHERE a.id=? AND d.user_id=?`, [c.req.param('id'), userId]);
      if (!approval) throw new ApiError('not_found');
      const replay = op.read(sql);
      if (replay) return replay;
      const decision = enumField(body.decision, 'decision', ['approved', 'rejected'] as const);
      const note = body.note === undefined ? null : field(body.note, 'note', 4096);
      if (approval.decision !== null) {
        if (approval.decision !== decision) throw new ApiError('conflict', { reason: 'already_decided', decision: approval.decision });
        return op.complete(sql, { status: 200, payload: { ...approval, note, already_decided: true } });
      }
      const decided_at = iso(at);
      const changed = sql.run(`UPDATE approvals SET decision=?,decided_by=?,decided_at=?
        WHERE id=? AND decision IS NULL`, [decision, userId, decided_at, approval.id]);
      if (!changed.changes) {
        const current = sql.get<{ decision: string }>('SELECT decision FROM approvals WHERE id=?', [approval.id]);
        throw new ApiError('conflict', { reason: 'already_decided', decision: current?.decision ?? decision });
      }
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_' + ulid(), userId, 'approval.decide', approval.id, JSON.stringify({ decision, note }), decided_at]);
      return op.complete(sql, { status: 200, payload: { id: approval.id, decision, decided_by: userId,
        decided_at, note, effective_at: null, already_decided: false } });
    });
    return result;
  });

  async function requestSessionStop(c: Context) {
    const active = await actor(c);
    const id = field(c.req.param('id'), 'id');
    // Keep the original fingerprint so retries from a deployment transition still replay safely.
    const op = operation(c, opts.codeSecret, opts.now(), active.userId, { id, status: 'ended' });
    return active.db.write(sql => {
      const session = sql.get<{ ended_at: string | null; stop_requested_at: string | null; end_reason: string | null;
        end_outcome: string | null; termination_unverified_seq: number | null; revision: number }>(
        `SELECT ended_at,stop_requested_at,end_reason,end_outcome,termination_unverified_seq,revision FROM agent_sessions s
         WHERE s.id=? AND s.user_id=? AND (? IS NULL OR s.device_id=?)`, [id, active.userId, active.deviceId, active.deviceId]);
      if (!session) throw new ApiError('not_found');
      const replay = op.read(sql);
      if (replay) return replay;
      const { ended_at } = session;
      let { stop_requested_at, revision } = session;
      if (ended_at === null && stop_requested_at === null) {
        stop_requested_at = iso(opts.now());
        revision += 1;
        sql.run('UPDATE agent_sessions SET stop_requested_at=?,revision=? WHERE id=?', [stop_requested_at, revision, id]);
        sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
          ['aud_' + ulid(), active.userId, 'session.stop', id, JSON.stringify({ status: 'stop_requested', stop_requested_at }), stop_requested_at]);
      }
      return op.complete(sql, { status: 200, payload: { id, status: sessionStatus({ ...session, stop_requested_at }),
        end_outcome: session.end_outcome,
        stop_requested_at, ended_at, end_reason: session.end_reason, revision, already_ended: ended_at !== null } });
    });
  }

  app.post('/v1/edge/sessions/:id/stop', requestSessionStop);
  app.put('/v1/edge/sessions/:id/status', async c => {
    const body = await json(c);
    if (Object.keys(body).some(key => key !== 'status')) invalid('body');
    enumField(body.status, 'status', ['ended'] as const);
    return requestSessionStop(c);
  });

  app.get('/v1/runs', async c => {
    await actor(c);
    // CONTRACT-PENDING: there is no Server run projection yet.
    return c.json(pagination(c).page([], 0));
  });

  app.get('/v1/materials', async c => {
    const { db, userId } = await actor(c);
    const p = pagination(c);
    const cave = c.req.query('cave_id');
    const where = `WHERE m.owner_id=? ${cave === undefined ? '' : 'AND m.cave_id=?'}`;
    const params = cave === undefined ? [userId] : [userId, field(cave, 'cave_id')];
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM materials m ${where}`, params)!;
    const rows = db.all(`SELECT m.*,d.id AS delivery_id,d.revision AS delivery_revision FROM materials m
      LEFT JOIN material_deliveries d ON d.id=(SELECT id FROM material_deliveries
        WHERE material_id=m.id ORDER BY revision DESC LIMIT 1)
      ${where} ORDER BY m.created_at DESC,m.id LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
    const items = rows.map((row) => ({ ...(row as Record<string, unknown>),
      audiences: db.all<{ audience: string }>('SELECT audience FROM material_audiences WHERE material_id=? ORDER BY audience', [(row as Record<string, unknown>).id as string])
        .map(({ audience }) => audience) }));
    return c.json(p.page(items, n));
  });

  app.get('/v1/materials/:id/claims', async c => {
    const { db, userId } = await actor(c);
    const id = c.req.param('id');
    const material = db.get<{ id: string; owner_id: string }>(`SELECT m.id,m.owner_id FROM materials m WHERE m.id=?
      OR m.id=(SELECT material_id FROM material_deliveries WHERE id=?)`, [id, id]);
    if (!material) throw new ApiError('not_found');
    const claims = db.all(`SELECT c.* FROM material_claims c JOIN material_deliveries d ON d.id=c.delivery_id
      WHERE d.material_id=? AND (?=d.material_id OR ?=d.id) AND (?=1 OR c.user_id=?) ORDER BY d.revision,c.user_id`,
      [material.id, id, id, Number(material.owner_id === userId), userId]);
    if (material.owner_id !== userId && !claims.length) throw new ApiError('not_found');
    return c.json({ claims });
  });
}
