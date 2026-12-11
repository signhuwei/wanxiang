import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { quotaBinding } from './billing';
import { getBusActor } from './bus-v1-routes';
import { hasLntnPackage, requireTaskCave } from './cave-package';
import { hash, iso } from './credentials';
import { enumField, expectRevision, int, pagination, tenantActor, type ManagementOptions } from './management';
import { taskText } from './member-tasks';
import { createV2MemberWorkItem, migrationRestricted, mirrorWorkItemToLegacy, setWorkItemWriteMode, workItemWriteMode } from './work-item-write';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'all' | 'get'>;
type Status = 'draft' | 'submitted' | 'claimed' | 'running' | 'returned' | 'accepted' | 'blocked' | 'cancelled';
type Kind = 'member' | 'member_agent' | 'open';
type Item = {
  id: string; owner_id: string; executor_kind: Kind; executor_id: string | null; agent_role: string | null;
  cave_id: string | null; parent_id: string | null; workspace_id: string | null; space_id: string | null; title: string; body: string;
  status: Status; revision: number; created_at: string; updated_at: string;
};
type Delivery = { version: number; content: string; sha256: string; created_at: string; return_reason: string | null };
type Location = { workspace_id: string; device_id: string; user_id: string; root_hash: string | null;
  claimed_at: string; released_at: string | null; evidence: string };

const columns = 'id,owner_id,executor_kind,executor_id,agent_role,cave_id,parent_id,workspace_id,space_id,title,body,status,revision,created_at,updated_at';
const statuses = ['draft','submitted','claimed','running','returned','accepted','blocked','cancelled'] as const;
// Readiness reasons are a fixed vocabulary (contracts/work-item.md §5.1).
const blockReasons = ['no_package','device_offline','no_workspace','no_agent_release','material_pending','budget_pending'] as const;

const transitions = {
  submit:  { from: ['draft'], by: 'owner', to: 'submitted' },
  claim:   { from: ['submitted'], by: 'executor', to: 'claimed' },
  release: { from: ['claimed'], by: 'executor', to: 'submitted' },
  start:   { from: ['claimed'], by: 'executor', to: 'running' },
  deliver: { from: ['running'], by: 'executor', to: 'returned' },
  accept:  { from: ['returned'], by: 'owner', to: 'accepted' },
  block:   { from: ['claimed','running'], by: 'either', to: 'blocked' },
  resume:  { from: ['blocked'], by: 'either', to: 'running' },
  cancel:  { from: ['draft','submitted'], by: 'owner', to: 'cancelled' },
} as const satisfies Record<string, { from: readonly Status[]; by: 'owner' | 'executor' | 'either'; to: Status }>;
type Action = keyof typeof transitions;
export type WorkItem = Item;

function findItem(sql: Reader, id: string): Item {
  const item = sql.get<Item>(`SELECT ${columns} FROM work_items WHERE id=?`, [id]);
  if (!item) throw new ApiError('not_found');
  return item;
}

function isCaveMember(sql: Reader, cave: string, user: string) {
  return !!sql.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('creator','member')", [cave,user]);
}

// Owner, assigned executor, or any member of the cave the item belongs to may
// read it. An open item without a cave is visible to its owner only.
function canRead(sql: Reader, item: Item, user: string) {
  return item.owner_id === user || item.executor_id === user ||
    (!!item.cave_id && isCaveMember(sql, item.cave_id, user));
}

function findVisible(sql: Reader, id: string, user: string) {
  const item = findItem(sql, id);
  if (!canRead(sql, item, user)) throw new ApiError('not_found');
  return item;
}

export function visibleWorkItem(sql: Reader, id: string, user: string) {
  return findVisible(sql, id, user);
}

function activeClaim(sql: Reader, id: string) {
  return sql.get<Location>(`SELECT workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence
    FROM work_item_locations WHERE work_item_id=? AND released_at IS NULL`, [id]);
}

// For `open` items the executor is whoever holds the active claim; for a bound
// executor it is the member themself. Before a claim, any cave member may take
// an open item.
function executes(sql: Reader, item: Item, user: string) {
  if (item.executor_id) return item.executor_id === user;
  return activeClaim(sql, item.id)?.user_id === user;
}

function activeMember(sql: Reader, user: string) {
  return !!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [user]);
}

function mayClaim(sql: Reader, item: Item, user: string) {
  if (!activeMember(sql, user) || (item.cave_id && !isCaveMember(sql, item.cave_id, user))) return false;
  if (item.executor_id) return item.executor_id === user;
  return !!item.cave_id;
}

function workspaceLease(sql: Reader, workspace: string, user: string, at: number) {
  return sql.get<{ workspace_id: string; device_id: string; root_hash: string | null }>(`SELECT w.id AS workspace_id,w.device_id,w.canonical_root_hash AS root_hash
    FROM workspaces w JOIN devices d ON d.id=w.device_id AND d.user_id=w.user_id
    WHERE w.id=? AND w.user_id=? AND d.status='active' AND d.token_expires_at>?
      AND EXISTS (SELECT 1 FROM leases l WHERE l.device_id=d.id AND l.user_id=d.user_id
        AND l.status='active' AND l.expires_at>? AND l.budget_milli>l.used_milli)`,
    [workspace, user, iso(at), iso(at)]);
}

function claimableWorkspace(sql: Reader, item: Item, user: string, at: number, requested?: string | null) {
  if (item.workspace_id && requested && requested !== item.workspace_id) return null;
  if (requested) return workspaceLease(sql, requested, user, at);
  if (item.workspace_id) return workspaceLease(sql, item.workspace_id, user, at);
  return sql.get<{ workspace_id: string; device_id: string; root_hash: string | null }>(`SELECT w.id AS workspace_id,w.device_id,w.canonical_root_hash AS root_hash
    FROM workspaces w JOIN devices d ON d.id=w.device_id AND d.user_id=w.user_id
    WHERE w.user_id=? AND d.status='active' AND d.token_expires_at>?
      AND EXISTS (SELECT 1 FROM leases l WHERE l.device_id=d.id AND l.user_id=d.user_id
        AND l.status='active' AND l.expires_at>? AND l.budget_milli>l.used_milli)
    ORDER BY coalesce(d.last_seen_at,'') DESC,d.id,w.id LIMIT 1`, [user, iso(at), iso(at)]);
}

function hasClaimLocation(sql: Reader, item: Item, user: string, at: number) {
  return !!claimableWorkspace(sql, item, user, at, item.workspace_id);
}

function hasRunnableClaim(sql: Reader, item: Item, user: string, at: number) {
  const claim = activeClaim(sql, item.id);
  if (!claim || claim.user_id !== user || (item.cave_id && !isCaveMember(sql, item.cave_id, user))) return false;
  if (item.workspace_id && claim.workspace_id !== item.workspace_id) return false;
  return workspaceLease(sql, claim.workspace_id, user, at)?.device_id === claim.device_id;
}

function budgetAvailable(sql: Reader, item: Item, at: number) {
  const quota = quotaBinding(sql, item.owner_id, at);
  return !quota || quota.remaining_milli > 0;
}

function actionsFor(sql: Reader, item: Item, user: string, at?: number) {
  const actions = ['read'];
  const active = activeMember(sql, item.owner_id) && (!item.executor_id || activeMember(sql, item.executor_id));
  if (!active) return actions;
  const v2 = workItemWriteMode(sql) === 'v2';
  for (const [action, rule] of Object.entries(transitions) as [Action, (typeof transitions)[Action]][]) {
    if (!(rule.from as readonly string[]).includes(item.status)) continue;
    if (v2 && ['release','block','resume','cancel'].includes(action)) continue;
    if (v2 && (action === 'claim' || action === 'start') && item.executor_kind !== 'member') continue;
    if (rule.by === 'owner' && item.owner_id !== user) continue;
    if (rule.by === 'executor') {
      const allowed = action === 'claim'
        ? mayClaim(sql, item, user) && (!v2 || (hasClaimLocation(sql, item, user, at ?? Date.now()) && budgetAvailable(sql, item, at ?? Date.now())))
        : action === 'start'
          ? executes(sql, item, user) && (!v2 || (hasRunnableClaim(sql, item, user, at ?? Date.now()) && budgetAvailable(sql, item, at ?? Date.now())))
          : executes(sql, item, user);
      if (!allowed) continue;
    }
    if (rule.by === 'either' && item.owner_id !== user && !executes(sql, item, user)) continue;
    actions.push(action);
  }
  if (item.owner_id === user && (item.status === 'draft' || item.status === 'submitted')) actions.push('update');
  return actions;
}

function blockReason(sql: Reader, id: string) {
  return sql.get<{ reason: string }>(`SELECT reason FROM work_item_blocks WHERE work_item_id=?
    ORDER BY at DESC, rowid DESC LIMIT 1`, [id])?.reason;
}

function memberNames(store: Store, ids: (string | null)[]) {
  const present = ids.filter((id): id is string => !!id);
  const profiles = store.system.all<{ id: string; name: string }>(`SELECT id,name FROM platform_users
    WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...new Set(present)])]);
  return new Map(profiles.map(({ id, name }) => [id, name]));
}

function itemLocation(sql: Reader, item: Item) {
  const claim = activeClaim(sql, item.id);
  if (claim) return { workspace_id: claim.workspace_id, device_id: claim.device_id, source: claim.evidence };
  if (!item.workspace_id) return null;
  const workspace = sql.get<{ device_id: string }>('SELECT device_id FROM workspaces WHERE id=?', [item.workspace_id]);
  return workspace ? { workspace_id: item.workspace_id, device_id: workspace.device_id, source: 'workspace' } : null;
}

function detail(sql: Reader, store: Store, item: Item, user: string) {
  const names = memberNames(store, [item.owner_id, item.executor_id]);
  const deliveries = sql.all<Delivery>(`SELECT version,content,sha256,created_at,return_reason
    FROM work_item_deliveries WHERE work_item_id=? ORDER BY version`, [item.id]);
  const receipt = sql.get<{ version: number; accepted_by: string; accepted_at: string }>(
    'SELECT version,accepted_by,accepted_at FROM work_item_receipts WHERE work_item_id=?', [item.id]);
  const location = itemLocation(sql, item);
  const reason = item.status === 'blocked' ? blockReason(sql, item.id) : undefined;
  return { ...item, owner_name: names.get(item.owner_id) ?? item.owner_id,
    ...(item.executor_id && { executor_name: names.get(item.executor_id) ?? item.executor_id }),
    ...(reason && { blocked_reason: reason }), actions: actionsFor(sql, item, user, Date.now()), deliveries,
    ...(receipt && { receipt }), location };
}

function summary(sql: Reader, store: Store, item: Item, user: string) {
  const { body, ...row } = item;
  const names = memberNames(store, [item.owner_id, item.executor_id]);
  const reason = item.status === 'blocked' ? blockReason(sql, item.id) : undefined;
  return { ...row, location: itemLocation(sql, item), ...(item.executor_id && { executor_name: names.get(item.executor_id) ?? item.executor_id }),
    ...(reason && { blocked_reason: reason }), actions: actionsFor(sql, item, user, Date.now()) };
}

function createInput(body: Record<string, unknown>, owner: string) {
  const executor_kind = enumField(body.executor_kind, 'executor_kind', ['member','member_agent','open'] as const);
  const executor_id = executor_kind === 'open' ? null : field(body.executor_id, 'executor_id');
  // The owner may execute their own work (P3: an agent submits a draft to the
  // member who owns the session, then starts it in that member's workspace).
  const agent_role = executor_kind === 'member_agent' ? field(body.agent_role, 'agent_role', 64) : null;
  if (executor_kind !== 'member_agent' && body.agent_role !== undefined) invalid('agent_role');
  return {
    executor_kind, executor_id, agent_role,
    cave_id: body.cave_id === undefined ? null : field(body.cave_id, 'cave_id'),
    parent_id: body.parent_id === undefined ? null : field(body.parent_id, 'parent_id'),
    workspace_id: body.workspace_id === undefined ? null : field(body.workspace_id, 'workspace_id'),
    title: taskText(body.title, 'title', 160),
    body: taskText(body.body === undefined ? '' : body.body, 'body', 4096, true),
  };
}

function requireParent(sql: Reader, id: string | null, owner: string) {
  if (!id) return;
  const parent = sql.get<{ owner_id: string; parent_id: string | null }>(
    'SELECT owner_id,parent_id FROM work_items WHERE id=?', [id]);
  if (!parent || parent.owner_id !== owner) throw new ApiError('not_found');
  // Keep the hierarchy a tree; a three-level chain is the supported depth, so
  // the parent may have at most one ancestor of its own.
  let cursor: string | null = id, depth = 0;
  while (cursor) {
    if (cursor === id && depth > 0) invalid('parent_id');
    if (++depth > 2) invalid('parent_id');
    cursor = sql.get<{ parent_id: string | null }>('SELECT parent_id FROM work_items WHERE id=?', [cursor])?.parent_id ?? null;
  }
}

function requireWorkspace(sql: Reader, id: string | null) {
  if (id && !sql.get('SELECT 1 FROM workspaces WHERE id=?', [id])) throw new ApiError('not_found');
}

function audit(sql: Transaction, actor: string, action: string, id: string, revision: number, at: string) {
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
    ['aud_' + ulid(), actor, 'work_item.' + action, id, JSON.stringify({ revision }), at]);
}

export function createWorkItem(store: Store, opts: ManagementOptions, sql: Transaction, user: string, at: number,
  body: Record<string, unknown>, keyText: string | null): { status: 200 | 201; item: Item } {
  const timestamp = iso(at);
  const input = createInput(body, user);
  requireTaskCave(store, opts.dataDir, sql, input.cave_id, user);
  requireParent(sql, input.parent_id, user);
  requireWorkspace(sql, input.workspace_id);
  if (input.executor_id) {
    if (!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [input.executor_id])) throw new ApiError('not_found');
    if (input.cave_id) requireTaskCave(store, opts.dataDir, sql, input.cave_id, input.executor_id);
  }
  if (input.cave_id && input.executor_kind === 'open' && !isCaveMember(sql, input.cave_id, user)) {
    throw new ApiError('not_found');
  }
  const key = keyText === null ? null : hash(keyText);
  const fingerprint = hash(JSON.stringify(body));
  if (key) {
    const known = sql.get<{ id: string; create_fingerprint: string | null }>(
      'SELECT id,create_fingerprint FROM work_items WHERE owner_id=? AND create_key_hash=?', [user, key]);
    if (known) {
      if (known.create_fingerprint !== fingerprint) throw new ApiError('conflict');
      return { status: 200, item: findItem(sql, known.id) };
    }
  }
  const id = 'wi_' + ulid();
  sql.run(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,agent_role,cave_id,parent_id,workspace_id,space_id,
    title,body,status,revision,create_key_hash,create_fingerprint,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,(SELECT space_id FROM space_workspaces WHERE workspace_id=?),?,?,'draft',1,?,?,?,?)`,
    [id,user,input.executor_kind,input.executor_id,input.agent_role,input.cave_id,input.parent_id,
      input.workspace_id,input.workspace_id,input.title,input.body,key,fingerprint,timestamp,timestamp]);
  audit(sql, user, 'create', id, 1, timestamp);
  return { status: 201, item: findItem(sql, id) };
}

export function performWorkItemTransition(store: Store, opts: ManagementOptions, sql: Transaction,
  { item, action, body, user, at }: { item: Item; action: Action; body: Record<string, unknown>; user: string; at: string }) {
  const rule = transitions[action];
  if (!(rule.from as readonly Status[]).includes(item.status)) throw new ApiError('conflict', { revision: item.revision, status: item.status });
  if (rule.by === 'owner' && item.owner_id !== user) throw new ApiError('forbidden');
  if (rule.by === 'executor' && !(action === 'claim' ? mayClaim(sql, item, user) : executes(sql, item, user))) {
    throw new ApiError('forbidden');
  }
  if (rule.by === 'either' && item.owner_id !== user && !executes(sql, item, user)) throw new ApiError('forbidden');
  applyTransition(sql, store, opts, { item, action, body, user, at });
  return findItem(sql, item.id);
}

export function workItemDetail(sql: Reader, store: Store, item: Item, user: string) {
  return detail(sql, store, item, user);
}

export function workItemRoutes(app: Hono, store: Store, opts: ManagementOptions) {  const base = '/v1/work-items';
  app.put('/v1/work-item-write-mode', async c => {
    const body = await json(c);
    const actor = tenantActor(store, c, opts.now());
    if (actor.role !== 'owner') throw new ApiError('forbidden');
    const mode = enumField(body.mode, 'mode', ['legacy', 'v2'] as const);
    return actor.db.write(sql => {
      const current = workItemWriteMode(sql);
      if (current !== mode) setWorkItemWriteMode(sql, mode, actor.userId, opts.now());
      return c.json({ mode, previous_mode: current });
    });
  });
  app.get(base, async (c) => {
    const { db, userId } = await getBusActor(store, c, opts.now());
    const p = pagination(c);
    const box = c.req.query('box');
    let where = 'i.owner_id=?';
    const params: (string | number)[] = [userId];
    if (box === 'assigned') {
      where = `(i.executor_id=? OR (i.executor_kind='open' AND i.cave_id IS NOT NULL
        AND i.cave_id IN (SELECT cave_id FROM cave_members WHERE user_id=? AND status IN ('creator','member'))))`;
      params.push(userId);
    } else if (box === 'shared') {
      where = `i.owner_id<>? AND coalesce(i.executor_id,'')<>? AND i.cave_id IN
        (SELECT cave_id FROM cave_members WHERE user_id=? AND status IN ('creator','member'))`;
      params.push(userId, userId);
    } else if (box !== undefined) enumField(box, 'box', ['owned','assigned','shared']);
    const cave = c.req.query('cave_id');
    if (cave !== undefined) { where += ' AND i.cave_id=?'; params.push(field(cave, 'cave_id')); }
    const workspace = c.req.query('workspace_id');
    if (workspace !== undefined) { where += ' AND i.workspace_id=?'; params.push(field(workspace, 'workspace_id')); }
    const space = c.req.query('space_id');
    if (space !== undefined) { where += ' AND i.space_id=?'; params.push(field(space, 'space_id')); }
    const parent = c.req.query('parent_id');
    if (parent === 'root') where += ' AND i.parent_id IS NULL';
    else if (parent !== undefined) { where += ' AND i.parent_id=?'; params.push(field(parent, 'parent_id')); }
    if (p.query) { where += ' AND instr(lower(i.title),lower(?))'; params.push(p.query); }
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM work_items i WHERE ${where}`, params)!;
    const rows = db.all<Item & { child_count: number }>(`SELECT ${columns},
      (SELECT count(*) FROM work_items c WHERE c.parent_id=i.id) AS child_count
      FROM work_items i WHERE ${where}
      ORDER BY i.updated_at DESC,i.id DESC LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
    return c.json(p.page(rows.map(row => summary(db, store, row, userId)), n, ['create_work_item']));
  });

  app.post(base, async (c) => {
    if (!c.req.header('Idempotency-Key')) invalid('Idempotency-Key');
    const body = await json(c);
    const actor = tenantActor(store, c, opts.now());
    const op = operation(c, opts.codeSecret, opts.now(), actor.userId, body);
    return actor.db.write((sql) => {
      const at = opts.now(), { userId } = tenantActor(store, c, at);
      const replay = op.read(sql);
      if (replay) return replay;
      if (workItemWriteMode(sql) === 'v2') {
        const result = createV2MemberWorkItem(store, opts, sql, userId, at, body, c.req.header('Idempotency-Key')!);
        const item = findItem(sql, result.id);
        return op.complete(sql, { status: result.status, payload: detail(sql, store, item, userId) });
      }
      const { status, item } = createWorkItem(store, opts, sql, userId, at, body, c.req.header('Idempotency-Key')!);
      return op.complete(sql, { status, payload: detail(sql, store, item, userId) });
    });
  });

  app.get(base + '/:id', (c) => {
    const { db, userId } = tenantActor(store, c, opts.now());
    return c.json(detail(db, store, findVisible(db, c.req.param('id')!, userId), userId));
  });

  app.patch(base + '/:id', async (c) => {
    const body = await json(c);
    const actor = tenantActor(store, c, opts.now());
    return actor.db.write((sql) => {
      const at = opts.now(), { userId } = tenantActor(store, c, at), timestamp = iso(at);
      const item = findVisible(sql, c.req.param('id')!, userId);
      if (item.owner_id !== userId) throw new ApiError('forbidden');
      expectRevision(body.revision, item.revision);
      if (item.status !== 'draft' && item.status !== 'submitted') throw new ApiError('conflict');
      const fields: string[] = [];
      const params: (string | null)[] = [];
      if (body.title !== undefined) { fields.push('title=?'); params.push(taskText(body.title, 'title', 160)); }
      if (body.body !== undefined) { fields.push('body=?'); params.push(taskText(body.body, 'body', 4096, true)); }
      if (body.workspace_id !== undefined) {
        const workspace = body.workspace_id === null ? null : field(body.workspace_id, 'workspace_id');
        requireWorkspace(sql, workspace);
        fields.push('workspace_id=?', 'space_id=coalesce(space_id,(SELECT space_id FROM space_workspaces WHERE workspace_id=?))');
        params.push(workspace, workspace);
      }
      if (body.executor_kind !== undefined || body.executor_id !== undefined || body.agent_role !== undefined) {
        if (item.status !== 'draft') throw new ApiError('conflict', { reason: 'recipient_locked' });
        const input = createInput({ ...item, ...body }, userId);
        if (input.cave_id && input.executor_id) requireTaskCave(store, opts.dataDir, sql, input.cave_id, input.executor_id);
        if (input.executor_id && !sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [input.executor_id])) {
          throw new ApiError('not_found');
        }
        fields.push('executor_kind=?', 'executor_id=?', 'agent_role=?');
        params.push(input.executor_kind, input.executor_id, input.agent_role);
      }
      if (fields.length === 0) invalid('body');
      if (workItemWriteMode(sql) === 'v2' && body.workspace_id !== undefined && body.workspace_id !== null) migrationRestricted();
      sql.run(`UPDATE work_items SET ${fields.join(',')},revision=revision+1,updated_at=? WHERE id=?`,
        [...params, timestamp, item.id]);
      const updated = findItem(sql, item.id);
      if (workItemWriteMode(sql) === 'v2') mirrorWorkItemToLegacy(sql, updated, timestamp);
      audit(sql, userId, 'update', item.id, item.revision + 1, timestamp);
      return c.json(detail(sql, store, updated, userId));
    });
  });

  function write(action: Action) {
    return async (c: Context) => {
      const body = await json(c);
      const actor = tenantActor(store, c, opts.now());
      const op = operation(c, opts.codeSecret, opts.now(), actor.userId, body);
      return actor.db.write((sql) => {
        const at = opts.now(), { userId } = tenantActor(store, c, at), timestamp = iso(at);
        const item = findVisible(sql, c.req.param('id')!, userId);
        const replay = op.read(sql);
        if (replay) return replay;
        expectRevision(body.revision, item.revision);
        const writeMode = workItemWriteMode(sql);
        if (writeMode === 'v2' && ['release','block','resume','cancel'].includes(action)) migrationRestricted();
        if (writeMode === 'v2' && (action === 'claim' || action === 'start') && item.executor_kind !== 'member') migrationRestricted();
        if (writeMode === 'v2' && (action === 'claim' || action === 'start') &&
            (!activeMember(sql, item.owner_id) || (item.executor_id && !activeMember(sql, item.executor_id)))) {
          throw new ApiError('forbidden');
        }
        if (writeMode === 'v2' && (action === 'claim' || action === 'start') && !budgetAvailable(sql, item, at)) {
          throw new ApiError('conflict', { reason: 'budget_pending' });
        }
        if (writeMode === 'v2' && action === 'claim' && body.workspace_id !== undefined) {
          const requested = field(body.workspace_id, 'workspace_id');
          const eligible = workspaceLease(sql, requested, userId, at);
          if (!eligible) throw new ApiError('not_found', { reason: 'eligible_workspace_required' });
        }
        if (writeMode === 'v2' && action === 'start' && !hasRunnableClaim(sql, item, userId, at)) {
          throw new ApiError('conflict', { reason: 'active_location_required' });
        }
        performWorkItemTransition(store, opts, sql, { item, action, body, user: userId, at: timestamp });
        const updated = findItem(sql, item.id);
        if (workItemWriteMode(sql) === 'v2') mirrorWorkItemToLegacy(sql, updated, timestamp);
        const payload = detail(sql, store, updated, userId) as Record<string, unknown>;
        if (action === 'start') {
          // The launch receipt carries the work item into the delegation bind,
          // where usage attribution picks it up (contracts/work-item.md §2.6).
          const claim = activeClaim(sql, item.id);
          payload.launch = { work_item_id: item.id,
            ...(claim && { workspace_id: claim.workspace_id, device_id: claim.device_id }) };
        }
        return op.complete(sql, { status: 200, payload });
      });
    };
  }

  for (const action of Object.keys(transitions) as Action[]) app.post(base + '/:id/' + action, write(action));
}

function applyTransition(sql: Transaction, store: Store, opts: ManagementOptions,
  { item, action, body, user, at }: { item: Item; action: Action; body: Record<string, unknown>; user: string; at: string }) {
  const rule = transitions[action];
  if (action === 'claim') {
    const v2 = workItemWriteMode(sql) === 'v2';
    const requestedWorkspace = body.workspace_id === undefined ? null : field(body.workspace_id, 'workspace_id');
    const row = v2
      ? claimableWorkspace(sql, item, user, Date.parse(at), requestedWorkspace)
      : requestedWorkspace ? sql.get<{ workspace_id: string; device_id: string; root_hash: string | null }>(
        'SELECT id AS workspace_id,device_id,canonical_root_hash AS root_hash FROM workspaces WHERE id=? AND user_id=?', [requestedWorkspace,user])
        : null;
    if (!row) throw new ApiError('not_found', { reason: 'eligible_workspace_required' });
    if (item.cave_id && !isCaveMember(sql, item.cave_id, user)) throw new ApiError('not_found');
    if (activeClaim(sql, item.id)) throw new ApiError('conflict', { reason: 'already_claimed' });
    sql.run(`INSERT INTO work_item_locations(work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence)
      VALUES(?,?,?,?,?,?,NULL,'manual')`, [item.id, row.workspace_id, row.device_id, user, row.root_hash, at]);
    sql.run(`UPDATE work_items SET space_id=coalesce(space_id,(SELECT space_id FROM space_workspaces WHERE workspace_id=?))
      WHERE id=?`, [row.workspace_id, item.id]);
  }
  if (action === 'release' || action === 'cancel') {
    sql.run(`UPDATE work_item_locations SET released_at=? WHERE work_item_id=? AND released_at IS NULL`, [at, item.id]);
  }
  if (action === 'start') {
    sql.run(`UPDATE work_item_locations SET evidence='managed_launch' WHERE work_item_id=? AND released_at IS NULL`, [item.id]);
  }
  if (action === 'deliver') {
    const content = taskText(body.content, 'content', 16_384);
    const sha256 = hash(content);
    if (body.sha256 !== undefined && field(body.sha256, 'sha256', 64) !== sha256) invalid('sha256');
    const { version } = sql.get<{ version: number }>(`SELECT coalesce(max(version),0)+1 AS version
      FROM work_item_deliveries WHERE work_item_id=?`, [item.id])!;
    sql.run(`INSERT INTO work_item_deliveries(work_item_id,version,content,sha256,created_at) VALUES(?,?,?,?,?)`,
      [item.id, version, content, sha256, at]);
  }
  if (action === 'accept') {
    const { version } = sql.get<{ version: number }>(`SELECT coalesce(max(version),0) AS version
      FROM work_item_deliveries WHERE work_item_id=?`, [item.id])!;
    if (int(body.delivery_version, 'delivery_version', 1) !== version) throw new ApiError('conflict');
    sql.run('INSERT INTO work_item_receipts(work_item_id,version,accepted_by,accepted_at) VALUES(?,?,?,?)',
      [item.id, version, user, at]);
  }
  if (action === 'block') {
    const reason = enumField(body.reason, 'reason', blockReasons);
    sql.run('INSERT INTO work_item_blocks(work_item_id,reason,actor,at) VALUES(?,?,?,?)', [item.id, reason, user, at]);
  }
  sql.run('UPDATE work_items SET status=?,revision=revision+1,updated_at=? WHERE id=?', [rule.to, at, item.id]);
  audit(sql, user, action, item.id, item.revision + 1, at);
}

function eligibleDevices(sql: Reader, user: string, at: number) {
  return sql.get<{ id: string; last_seen_at: string | null }>(`SELECT id,last_seen_at FROM devices
    WHERE user_id=? AND status='active' AND token_expires_at>? ORDER BY coalesce(last_seen_at,'') DESC,id LIMIT 1`,
    [user, iso(at)]);
}

// The single pre-dispatch roll call (contracts/work-item.md §5.1). Every
// dispatch test starts here: no blocked candidate, or the dispatch is broken.
export function readiness(store: Store, dataDir: string, sql: Reader, item: Item, at: number) {
  const blocked: { user_id: string; reason: string }[] = [];
  const eligible: { user_id: string; agent_role: string | null; device_id: string }[] = [];
  let candidates: string[] = [];
  if (item.executor_kind === 'open') {
    candidates = item.cave_id
      ? sql.all<{ user_id: string }>(`SELECT user_id FROM cave_members WHERE cave_id=?
          AND status IN ('creator','member') ORDER BY user_id`, [item.cave_id]).map(row => row.user_id)
      : [];
  } else if (item.executor_id) candidates = [item.executor_id];
  for (const user of candidates) {
    if (!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [user])) continue;
    if (!hasLntnPackage(store, dataDir, sql, user)) { blocked.push({ user_id: user, reason: 'no_package' }); continue; }
    if (item.executor_kind === 'member_agent' && item.agent_role &&
        !store.system.get("SELECT 1 FROM agent_releases WHERE agent=? AND status='active'", [item.agent_role])) {
      blocked.push({ user_id: user, reason: 'no_agent_release' }); continue;
    }
    const workspace = item.workspace_id
      ? sql.get<{ user_id: string }>('SELECT user_id FROM workspaces WHERE id=?', [item.workspace_id])
      : sql.get<{ user_id: string }>('SELECT user_id FROM workspaces WHERE user_id=? LIMIT 1', [user]);
    if (item.workspace_id ? workspace?.user_id !== user : !workspace) { blocked.push({ user_id: user, reason: 'no_workspace' }); continue; }
    const device = eligibleDevices(sql, user, at);
    if (!device) { blocked.push({ user_id: user, reason: 'device_offline' }); continue; }
    eligible.push({ user_id: user, agent_role: item.executor_kind === 'member_agent' ? item.agent_role : null, device_id: device.id });
  }
  const quota = quotaBinding(sql, item.owner_id, at);
  const total = quota?.quota_milli ?? 0, used = quota?.used_milli ?? 0;
  if (total > 0 && used >= total) blocked.push({ user_id: item.owner_id, reason: 'budget_pending' });
  const claim = activeClaim(sql, item.id);
  const location = claim
    ? { workspace_id: claim.workspace_id, device_id: claim.device_id, source: claim.evidence }
    : item.workspace_id
      ? (() => { const row = sql.get<{ device_id: string }>('SELECT device_id FROM workspaces WHERE id=?', [item.workspace_id]);
          return row ? { workspace_id: item.workspace_id, device_id: row.device_id, source: 'managed_launch' } : null; })()
      : null;
  // Readiness is a dispatch-facing inventory: a member's private stash is not
  // counted, and an audience the caller cannot see is not named here. Project
  // memory is counted separately so an agent knows there is something to read.
  const materials = item.cave_id
    ? { count: sql.get<{ n: number }>(`SELECT count(*) AS n FROM materials m WHERE m.cave_id=?
          AND EXISTS (SELECT 1 FROM material_audiences a WHERE a.material_id=m.id AND a.audience<>'private')`,
        [item.cave_id])!.n,
        memory: sql.get<{ n: number }>(`SELECT count(*) AS n FROM materials m WHERE m.cave_id=? AND m.role='memory'
          AND EXISTS (SELECT 1 FROM material_audiences a WHERE a.material_id=m.id AND a.audience<>'private')`,
        [item.cave_id])!.n,
        audiences: sql.all<{ audience: string }>(`SELECT DISTINCT a.audience FROM material_audiences a
          JOIN materials m ON m.id=a.material_id WHERE m.cave_id=? AND a.audience<>'private'
          ORDER BY a.audience`, [item.cave_id]).map(row => row.audience) }
    : { count: 0, memory: 0, audiences: [] as string[] };
  return { eligible, blocked, budget: { total_milli: total, used_milli: used, by_owner: { [item.owner_id]: used } },
    materials, location };
}

export function workItemReadinessRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  app.get('/v1/work-items/:id/readiness', (c) => {
    const { db, userId } = tenantActor(store, c, opts.now());
    const item = findVisible(db, c.req.param('id')!, userId);
    return c.json(readiness(store, opts.dataDir, db, item, opts.now()));
  });
}
