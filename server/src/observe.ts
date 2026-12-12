import { hasLntnPackage } from './cave-package';
import { visibleSubcaves, workspaceLevel } from './lntn/workspace-hierarchy';
import { purgeExpiredContent,sessionPermissions } from './session-governance';
import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { managedAgents } from './agent-catalog';
import { ApiError, field, invalid, json } from './api';
import { monthUsageByUser } from './billing';
import { getBusActor } from './bus-v1-routes';
import { readContract } from './capability-data';
import { iso, monthBounds } from './credentials';
import { sessionLifecycleSql } from './session-lifecycle';
import type { IngestSummary } from './ingest';
import { enumField, int, pagination, tenantActor } from './management';
import { hasWorkspaceTarget, unassigned, workspaceAssignmentRoutes, workspaceId, workspaceName, type WorkspaceChange } from './observe-workspaces';
import { utcTime } from './routing-http';
import type { Store } from './store';
import { visibility } from './visibility';

const groupFilter = `group_id IN (WITH RECURSIVE subtree(id) AS (VALUES (?) UNION
  SELECT g.id FROM groups g JOIN subtree s ON g.parent_id = s.id) SELECT id FROM subtree)`;
const encoder = new TextEncoder();
const readable = ['read'];
export const observedAgents = managedAgents;

type Scope = { group: string | null; self: string | null };
function permission(actor: ReturnType<typeof tenantActor>, body: boolean): Scope {
  const all = { group: null, self: null };
  if (actor.role === 'owner') return all;
  const own = { group: null, self: actor.userId };
  const role = actor.role;
  if (role !== 'admin' && role !== 'group_admin') return own;
  const row = readContract(actor.db);
  const grant = row ? visibility(JSON.parse(row.visibility_json))[role] : null;
  if (!grant || !(body ? grant.content : grant.summary)) return own;
  return role === 'admin' ? all : actor.group_id ? { group: actor.group_id, self: null } : own;
}

function scoped(scope: Scope, column: string) {
  if (scope.self !== null) return { sql: `AND ${column} = ?`, params: [scope.self] };
  if (scope.group === null) return { sql: '', params: [] };
  return { sql: `AND ${column} IN (SELECT user_id FROM members WHERE ${groupFilter})`, params: [scope.group] };
}

export function summaryPeople(actor: ReturnType<typeof tenantActor>) {
  const scope = permission(actor, false);
  if (scope.self !== null) return [scope.self];
  if (scope.group === null) return null;
  return actor.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE ${groupFilter} ORDER BY user_id`, [scope.group]).map(row => row.user_id);
}

function pageNumber(value: string | undefined, name: string) {
  if (value === undefined) return 0;
  if (!/^\d{1,16}$/.test(value)) invalid(name);
  return int(Number(value), name);
}

function sessionFilter(c: Context, permissionScope: Scope, query: string) {
  const scope = scoped(permissionScope, 's.user_id');
  const clauses = [`WHERE 1 ${scope.sql}`];
  const params = [...scope.params];
  function add(predicate: string, value: string) {
    clauses.push('AND ' + predicate);
    params.push(value);
  }
  if (query) add("instr(lower(s.id || ' ' || s.agent || ' ' || coalesce(s.model, '')), lower(?)) > 0", query);
  for (const key of ['user_id', 'device_id'] as const) {
    const value = c.req.query(key);
    if (value) add(`s.${key} = ?`, field(value, key));
  }
  const agent = c.req.query('agent');
  if (agent !== undefined) add('s.agent = ?', enumField(agent, 'agent', observedAgents));
  const status = c.req.query('status');
  if (status !== undefined) {
    const value = enumField(status, 'status', ['active', 'stop_requested', 'disconnect_pending_verification', 'ended'] as const);
    add(`${sessionLifecycleSql} = ?`, value);
  }
  const from = c.req.query('started_from'), to = c.req.query('started_to');
  const start = from === undefined ? null : utcTime(from, 'started_from');
  const end = to === undefined ? null : utcTime(to, 'started_to');
  if (start && end && start > end) invalid('started_from', 'started_to');
  if (start) add('s.started_at >= ?', start);
  if (end) add('s.started_at < ?', end);
  const workspace = c.req.query('workspace_id');
  if (workspace === unassigned) clauses.push('AND s.workspace_id IS NULL');
  else if (workspace !== undefined) add('s.workspace_id = ?', workspaceId(workspace));
  return { where: clauses.join(' '), params };
}

type Summary = IngestSummary | WorkspaceChange;
type Subscriber = { push: (entries: Summary[]) => void; close: () => void };

export function observationRoutes(app: Hono, store: Store, now: () => number, secret: string) {
  const subscribers = new Map<string, Set<Subscriber>>();
  let closing = false;
  const reader = (c: Context, body = false) => {
    const actor = tenantActor(store, c, now());
    return { ...actor, scope: permission(actor, body) };
  };

  app.get('/v1/observe/people', (c) => {
    const { db, scope: permissionScope } = reader(c);
    const p = pagination(c);
    const scope = scoped(permissionScope, 'm.user_id');
    const profiles = p.query ? store.system.all<{ id: string }>(`SELECT id FROM platform_users WHERE
      instr(lower(name), lower(?)) > 0 OR instr(lower(coalesce(email, phone, '')), lower(?)) > 0 OR instr(id, ?) > 0`, [p.query, p.query, p.query]) : [];
    const match = p.query ? 'AND m.user_id IN (SELECT value FROM json_each(?))' : '';
    const params = [...scope.params, ...(p.query ? [JSON.stringify(profiles.map(({ id }) => id))] : [])];
    const where = `WHERE 1 ${scope.sql} ${match}`;
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM members m ${where}`, params)!;
    const at = now();
    const rows = db.all<{ user_id: string; revision: number; session_count: number; cost_milli: number; month_cost_milli: number;
      last_active_at: string | null; last_agent: string | null; quota_milli: number | null }>(`
      SELECT m.user_id, m.quota_milli,
        m.revision + coalesce((SELECT sum(s.revision) FROM agent_sessions s WHERE s.user_id = m.user_id), 0) AS revision,
        (SELECT count(*) FROM agent_sessions s WHERE s.user_id = m.user_id) AS session_count,
        (SELECT s.agent FROM agent_sessions s WHERE s.user_id = m.user_id
          ORDER BY coalesce(s.last_event_at, s.started_at) DESC, s.id LIMIT 1) AS last_agent,
        (SELECT total(u.cost_milli) FROM usage u JOIN devices d ON d.id = u.device_id WHERE d.user_id = m.user_id) AS cost_milli,
        (SELECT total(u.cost_milli) FROM usage u JOIN devices d ON d.id = u.device_id WHERE d.user_id = m.user_id
          AND u.at >= ? AND u.at < ?) AS month_cost_milli,
        max(coalesce((SELECT max(coalesce(s.last_event_at, s.started_at)) FROM agent_sessions s WHERE s.user_id = m.user_id), ''),
          coalesce((SELECT max(u.at) FROM usage u JOIN devices d ON d.id = u.device_id WHERE d.user_id = m.user_id), '')) AS last_active_at
      FROM members m ${where} ORDER BY last_active_at DESC, m.user_id LIMIT ? OFFSET ?`, [...monthBounds(at), ...params, p.limit, p.offset]);
    const usage = monthUsageByUser(db, at);
    return c.json(p.page(rows.map((row) => ({ ...row, last_active_at: row.last_active_at || null,
      month_used_milli: usage.get(row.user_id) ?? 0,
      name: store.system.get<{ name: string }>('SELECT name FROM platform_users WHERE id = ?', [row.user_id])?.name ?? row.user_id,
      actions: readable })), n));
  });

  function publish(tenant: string, entries: Summary[]) {
    if (entries.length) for (const sub of subscribers.get(tenant) ?? []) sub.push(entries);
  }
  workspaceAssignmentRoutes(app, store, now, secret, publish);

  app.get('/v1/observe/workspaces', c => {
    const { db, scope, userId } = reader(c);
    const p = pagination(c);
    const { where, params } = sessionFilter(c, scope, p.query);
    // Cost per workspace comes from usage.workspace_id, not from a session
    // join: delegation receipts name a native session that never appears in
    // agent_sessions, and the plan makes the written attribution the single
    // source for the personal (cave-less) workspace view. The same filter also
    // keeps a workspace visible after its sessions are purged or deleted.
    const usageScope = scoped(scope, 'w.user_id');
    const usageClauses = [`WHERE 1 ${usageScope.sql}`];
    const usageParams = [...usageScope.params];
    const device = c.req.query('device_id');
    if (device) { usageClauses.push('AND u.device_id = ?'); usageParams.push(field(device, 'device_id')); }
    const onlyWorkspace = c.req.query('workspace_id');
    if (onlyWorkspace === unassigned) usageClauses.push('AND 0');
    else if (onlyWorkspace !== undefined) { usageClauses.push('AND u.workspace_id = ?'); usageParams.push(workspaceId(onlyWorkspace)); }
    const from = c.req.query('started_from'), to = c.req.query('started_to');
    const start = from === undefined ? null : utcTime(from, 'started_from');
    const end = to === undefined ? null : utcTime(to, 'started_to');
    if (start) { usageClauses.push('AND u.at >= ?'); usageParams.push(start); }
    if (end) { usageClauses.push('AND u.at < ?'); usageParams.push(end); }
    const groups = `SELECT workspace_id, sum(session_count) AS session_count, max(last_active_at) AS last_active_at FROM (
      SELECT s.workspace_id, count(*) AS session_count,
        max(coalesce(s.last_event_at, s.started_at)) AS last_active_at
        FROM agent_sessions s ${where} GROUP BY s.workspace_id
      UNION ALL
      SELECT u.workspace_id, 0 AS session_count, max(u.at) AS last_active_at
        FROM usage u JOIN workspaces w ON w.id = u.workspace_id ${usageClauses.join(' ')} GROUP BY u.workspace_id
      ) GROUP BY workspace_id`;
    const groupParams = [...params, ...usageParams];
    const requested = c.req.query('parent_workspace_id');
    if (requested !== undefined) {
      const parent = requested === 'root' ? null : workspaceId(requested);
      if (db.get(`SELECT 1 ${visibleSubcaves} LIMIT 1`,[userId]) && hasLntnPackage(store,store.dir,db,userId)) {
        const level = workspaceLevel(db,userId,parent,groups,groupParams,p.limit,p.offset);
        return c.json(p.page(level.items,level.total));
      }
      if (parent) return c.json(p.page([],0));
    }
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM (${groups})`, groupParams)!;
    const usageGroups = `SELECT u.workspace_id, total(u.cost_milli) AS cost_milli,
      total(u.input_tokens) AS input_tokens, total(u.output_tokens) AS output_tokens,
      total(u.cache_read_tokens) AS cache_read_tokens, total(u.cache_write_tokens) AS cache_write_tokens,
      count(CASE WHEN u.settlement_status IN ('pending', 'unverified') THEN 1 END) AS pending_usage_count,
      max(u.at) AS last_usage_at
      FROM usage u JOIN workspaces w ON w.id = u.workspace_id ${usageClauses.join(' ')} GROUP BY u.workspace_id`;
    const rows = db.all<{ id: string; device_id: string | null; display_name: string; session_count: number; last_active_at: string;
      cost_milli: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
      pending_usage_count: number }>(
      `SELECT coalesce(g.workspace_id, ?) AS id, w.device_id,
        CASE WHEN g.workspace_id IS NULL THEN '未关联工作空间' ELSE ${workspaceName} END AS display_name,
        g.session_count, max(coalesce(g.last_active_at, ''), coalesce(x.last_usage_at, '')) AS last_active_at,
        coalesce(x.cost_milli, 0) AS cost_milli, coalesce(x.input_tokens, 0) AS input_tokens,
        coalesce(x.output_tokens, 0) AS output_tokens, coalesce(x.cache_read_tokens, 0) AS cache_read_tokens,
        coalesce(x.cache_write_tokens, 0) AS cache_write_tokens, coalesce(x.pending_usage_count, 0) AS pending_usage_count
        FROM (${groups}) g LEFT JOIN workspaces w ON w.id = g.workspace_id
        LEFT JOIN (${usageGroups}) x ON x.workspace_id = g.workspace_id
        ORDER BY last_active_at DESC, id LIMIT ? OFFSET ?`, [unassigned, ...groupParams, ...usageParams, p.limit, p.offset]);
    return c.json(p.page(rows.map(row => ({ ...row, actions: readable })), n));
  });

  // The project ledger is a derived, possibly overlapping view of usage
  // (contracts/work-item.md §2.7). It is not the platform account: each slice
  // says which dimension it aggregates, and the same upstream cost may appear
  // in more than one slice.
  app.get('/v1/observe/project-cost', (c) => {
    const { db, scope: permissionScope } = reader(c);
    const slice = enumField(c.req.query('scope'), 'scope', ['owner', 'cave', 'workspace'] as const);
    const p = pagination(c);
    const clauses = ['WHERE 1'];
    const params: string[] = [];
    let from = 'FROM usage u';
    if (slice === 'owner') {
      from += ' JOIN work_items wi ON wi.id = u.work_item_id';
      clauses.push('AND u.work_item_id IS NOT NULL');
      const own = scoped(permissionScope, 'wi.owner_id');
      clauses.push(own.sql); params.push(...own.params);
    } else if (slice === 'cave') {
      clauses.push('AND u.cave_id IS NOT NULL');
      if (permissionScope.self !== null) {
        clauses.push(`AND u.cave_id IN (SELECT cave_id FROM cave_members WHERE user_id=? AND status IN ('creator','member'))`);
        params.push(permissionScope.self);
      } else if (permissionScope.group !== null) {
        clauses.push(`AND u.cave_id IN (SELECT id FROM caves WHERE creator_id IN (SELECT user_id FROM members WHERE ${groupFilter}))`);
        params.push(permissionScope.group);
      }
    } else {
      from += ' JOIN workspaces w ON w.id = u.workspace_id';
      const own = scoped(permissionScope, 'w.user_id');
      clauses.push(own.sql); params.push(...own.params);
    }
    const onlyId = c.req.query('id');
    const column = slice === 'owner' ? 'wi.owner_id' : slice === 'cave' ? 'u.cave_id' : 'u.workspace_id';
    if (onlyId !== undefined) { clauses.push(`AND ${column} = ?`); params.push(field(onlyId, 'id')); }
    const device = c.req.query('device_id');
    if (device !== undefined) { clauses.push('AND u.device_id = ?'); params.push(field(device, 'device_id')); }
    const fromAt = c.req.query('started_from'), toAt = c.req.query('started_to');
    if (fromAt !== undefined) { clauses.push('AND u.at >= ?'); params.push(utcTime(fromAt, 'started_from')); }
    if (toAt !== undefined) { clauses.push('AND u.at < ?'); params.push(utcTime(toAt, 'started_to')); }
    const source = `${from} ${clauses.join(' ')}`;
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM (SELECT ${column} AS id ${source} GROUP BY ${column})`, params)!;
    const rows = db.all<{ id: string; cost_milli: number; input_tokens: number; output_tokens: number;
      cache_read_tokens: number; cache_write_tokens: number; pending_usage_count: number; last_usage_at: string }>(
      `SELECT ${column} AS id, total(u.cost_milli) AS cost_milli,
        total(u.input_tokens) AS input_tokens, total(u.output_tokens) AS output_tokens,
        total(u.cache_read_tokens) AS cache_read_tokens, total(u.cache_write_tokens) AS cache_write_tokens,
        count(CASE WHEN u.settlement_status IN ('pending','unverified') THEN 1 END) AS pending_usage_count,
        max(u.at) AS last_usage_at
        ${source} GROUP BY ${column} ORDER BY last_usage_at DESC, id LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
    return c.json({ scope: slice, ...p.page(rows.map(row => ({ ...row, actions: readable })), n) });
  });

  app.get('/v1/observe/sessions', async (c) => {
    const actor = await getBusActor(store, c, now());
    const permissionScope = permission(actor, false);
    const { db } = actor;
    const content = permission(actor, true);
    const groupMembers = content.group === null ? null : new Set(db.all<{ user_id: string }>(
      `SELECT user_id FROM members WHERE ${groupFilter}`, [content.group]).map(({ user_id }) => user_id));
    const p = pagination(c);
    const filter = sessionFilter(c, permissionScope, p.query);
    const space = c.req.query('space_id');
    const where = space === undefined ? filter.where : `${filter.where} AND s.space_id = ?`;
    const params = space === undefined ? filter.params : [...filter.params, field(space, 'space_id')];
    const { n } = db.get<{ n: number }>(`SELECT count(*) AS n FROM agent_sessions s ${where}`, params)!;
    const rows = db.all<{ user_id: string; has_target: number } & Record<string, unknown>>(`WITH page AS (SELECT s.id, s.device_id, s.user_id, s.agent, s.agent_version,
      s.model, s.started_at, s.ended_at, s.stop_requested_at, s.end_reason, s.end_outcome,
      s.event_count, s.content_purged_at, s.revision,
      coalesce(s.workspace_id, ?) AS workspace_id, s.space_id,
      ${sessionLifecycleSql} AS status,
      coalesce(s.last_event_at, s.started_at) AS last_active_at,
      CASE WHEN s.user_id = ? THEN ${hasWorkspaceTarget} ELSE 0 END AS has_target FROM agent_sessions s ${where}
      ORDER BY s.started_at DESC, s.id LIMIT ? OFFSET ?)
      SELECT p.*, (SELECT count(*) FROM session_events e WHERE e.session_id = p.id AND e.kind = 'user_message'
        AND coalesce(json_extract(e.payload_json, '$.sidechain'), 0) = 0
        AND json_extract(e.payload_json, '$.agent_id') IS NULL
        AND coalesce(json_extract(e.payload_json, '$.system_injected'), 0) = 0) AS turn_count,
        total(u.cost_milli) AS cost_milli, total(u.input_tokens) AS input_tokens, total(u.output_tokens) AS output_tokens,
        total(u.cache_read_tokens) AS cache_read_tokens, total(u.cache_write_tokens) AS cache_write_tokens,
        count(CASE WHEN u.settlement_status = 'pending' OR u.settlement_status = 'unverified' THEN 1 END) AS pending_usage_count
      FROM page p LEFT JOIN usage u ON u.device_id = p.device_id AND u.session_id = p.id GROUP BY p.id
      ORDER BY p.started_at DESC, p.id`, [unassigned, actor.userId, ...params, p.limit, p.offset]);
    return c.json(p.page(rows.map(({ has_target, ...row }) => {
      if (actor.deviceId !== null) return { ...row, actions: readable };
      const canRead = content.self !== null ? row.user_id === content.self : groupMembers === null || groupMembers.has(row.user_id);
      const grants=sessionPermissions(db,row.user_id);
      const actions = canRead&&!row.content_purged_at ? ['read','read_content',...(grants.export?['export']:[]),
        ...(grants.share&&actor.userId===row.user_id?['share']:[])] : readable;
      return { ...row, actions: has_target ? [...actions, 'reassign_workspace'] : actions };
    }), n));
  });

  app.get('/v1/observe/work/:id/events', async c => {
    const { db } = reader(c, true);
    const work = field(c.req.param('id'), 'work_id');
    const p = pagination(c);
    const page = await db.write(sql => {
      const actor = reader(c, true);
      if (!hasLntnPackage(store, store.dir, sql, actor.userId)) throw new ApiError('forbidden');
      if (!sql.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('member','creator')",
        [work, actor.userId])) throw new ApiError('not_found');
      const scope = scoped(actor.scope, 's.user_id');
      const at = iso(now());
      // Work membership never widens a session's content permissions. Apply scope,
      // sharing and retention before counting or paging across devices.
      const from = `FROM session_event_work w JOIN session_events e USING(device_id,seq)
        JOIN agent_sessions s ON s.id=e.session_id
        JOIN ingest_cursors i ON i.device_id=e.device_id AND e.seq<=i.ack_seq
        LEFT JOIN policy_effective policy ON policy.scope='member' AND policy.subject_id=s.user_id
        WHERE w.work_id=? AND s.content_purged_at IS NULL
          AND coalesce(julianday(s.ended_at)+json_extract(json_extract(policy.document_json,'$.hot.runtime_rules_json'),
            '$."session.retention_days"')>julianday(?),1)
          AND ((1 ${scope.sql}) OR (json_extract(json_extract(policy.document_json,'$.hot.runtime_rules_json'),
            '$."session.share"')=1 AND EXISTS (SELECT 1 FROM session_shares WHERE session_id=s.id AND recipient=?)))
          AND instr(lower(e.kind),lower(?))>0`;
      const params = [work, at, ...scope.params, actor.userId, p.query];
      const { n } = sql.get<{n:number}>(`SELECT count(*) AS n ${from}`, params)!;
      const rows = sql.all<{payload_json:string} & Record<string, unknown>>(`SELECT w.work_id,e.device_id,
        e.seq,e.session_id,e.kind,e.at,e.payload_json ${from} ORDER BY e.at,e.device_id,e.seq LIMIT ? OFFSET ?`,
        [...params,p.limit,p.offset]);
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
        ['aud_'+ulid(),actor.userId,'observe.work.events.read',work,JSON.stringify({count:rows.length,offset:p.offset}),at]);
      return p.page(rows.map(({payload_json,...row}) => ({...row,payload:JSON.parse(payload_json),actions:readable})), n);
    });
    c.header('Cache-Control','no-store');
    return c.json(page);
  });

  app.get('/v1/observe/sessions/:id/events', async (c) => {
    const { db } = reader(c, true);
    const id = field(c.req.param('id'), 'session_id');
    const after = pageNumber(c.req.query('after_seq'), 'after_seq');
    const p = pagination(c);
    const result = await db.write((sql) => {
      const actor = reader(c, true);
      const scope = scoped(actor.scope, 'user_id');
      purgeExpiredContent(sql,now(),id);
      const session=sql.get<{user_id:string;content_purged_at:string|null}>('SELECT user_id,content_purged_at FROM agent_sessions WHERE id=?',[id]);
      if (!session || session.content_purged_at) return null;
      const visible=sql.get(`SELECT 1 FROM agent_sessions WHERE id=? ${scope.sql}`,[id,...scope.params]);
      const shared=sessionPermissions(sql,session.user_id).share && sql.get('SELECT 1 FROM session_shares WHERE session_id=? AND recipient=?',[id,actor.userId]);
      if (!visible&&!shared) throw new ApiError('not_found');
      const params = [id, after, p.query];
      // Do not advance an after_seq reader past an event that might arrive out of order.
      const where = `WHERE session_id = ? AND seq > ? AND instr(lower(kind), lower(?)) > 0
        AND seq <= coalesce((SELECT ack_seq FROM ingest_cursors c WHERE c.device_id = session_events.device_id), 0)`;
      const { n } = sql.get<{ n: number }>(`SELECT count(*) AS n FROM session_events ${where}`, params)!;
      const rows = sql.all<{ payload_json: string; seq: number } & Record<string, unknown>>(`SELECT device_id, seq, session_id, kind, at,
        source_offset, payload_json, revision FROM session_events ${where} ORDER BY seq LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
      sql.run('INSERT INTO audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
        [`aud_${ulid()}`, actor.userId, 'observe.events.read', id, JSON.stringify({ after_seq: after, count: rows.length }), iso(now())]);
      return p.page(rows.map(({ payload_json, ...row }) => ({ ...row, payload: JSON.parse(payload_json), actions: readable })), n);
    });
    if (!result) throw new ApiError('not_found');
    return c.json(result);
  });

  const sessionPath='/v1/observe/sessions/:id';
  app.get('/v1/observe/shared',c=>{
    const actor=reader(c),p=pagination(c);
    const where=`FROM session_shares x JOIN agent_sessions s ON s.id=x.session_id
      JOIN policy_effective e ON e.scope='member' AND e.subject_id=s.user_id
      WHERE x.recipient=? AND s.content_purged_at IS NULL AND
      json_extract(json_extract(e.document_json,'$.hot.runtime_rules_json'),'$."session.share"')=1 AND
      coalesce(julianday(s.ended_at)+json_extract(json_extract(e.document_json,'$.hot.runtime_rules_json'),'$."session.retention_days"')>julianday(?),1)`;
    const params=[actor.userId,iso(now())];
    const total=actor.db.get<{n:number}>(`SELECT count(*) AS n ${where}`,params)!.n;
    const items=actor.db.all(`SELECT s.id,s.agent,s.model,s.user_id,x.created_at ${where} ORDER BY x.created_at DESC,s.id LIMIT ? OFFSET ?`,[...params,p.limit,p.offset]);
    return c.json(p.page(items,total));
  });
  for (const method of ['GET','POST','DELETE'] as const) app.on(method,sessionPath+(method==='DELETE'?'/shares/:recipient':'/shares'),async c=>{
    const initial=reader(c,true),id=field(c.req.param('id'),'id');
    const recipient=method==='POST'?field((await json(c)).recipient,'recipient'):method==='DELETE'?field(c.req.param('recipient'),'recipient'):null;
    const result=await initial.db.write(sql=>{
      const actor=reader(c,true);
      purgeExpiredContent(sql,now(),id);
      const session=sql.get<{user_id:string;content_purged_at:string|null}>('SELECT user_id,content_purged_at FROM agent_sessions WHERE id=?',[id]);
      if (!session||session.content_purged_at||actor.userId!==session.user_id) return null;
      if (method==='POST') {
        if (!sessionPermissions(sql,session.user_id).share) throw new ApiError('forbidden');
        if (recipient===actor.userId||!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'",[recipient])) invalid('recipient');
        sql.run('INSERT OR IGNORE INTO session_shares(session_id,recipient,shared_by,created_at) VALUES(?,?,?,?)',[id,recipient,actor.userId,iso(now())]);
      } else if (method==='DELETE') sql.run('DELETE FROM session_shares WHERE session_id=? AND recipient=?',[id,recipient]);
      if (method!=='GET') sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_'+ulid(),actor.userId,method==='POST'?'session.share':'session.unshare',id,JSON.stringify({recipient}),iso(now())]);
      return {items:sql.all('SELECT recipient,created_at FROM session_shares WHERE session_id=? ORDER BY recipient',[id])};
    });
    if (!result) throw new ApiError('not_found');
    return c.json(result);
  });

  app.get(sessionPath+'/export',async c=>{
    const initial=reader(c,true),id=field(c.req.param('id'),'id'),p=pagination(c);
    const result=await initial.db.write(sql=>{
      const actor=reader(c,true),scope=scoped(actor.scope,'user_id');
      purgeExpiredContent(sql,now(),id);
      const session=sql.get<{user_id:string}>(`SELECT user_id FROM agent_sessions WHERE id=? AND content_purged_at IS NULL ${scope.sql}`,[id,...scope.params]);
      if (!session) return null;
      if (!sessionPermissions(sql,session.user_id).export) throw new ApiError('forbidden');
      const where='WHERE e.session_id=? AND e.seq<=coalesce((SELECT ack_seq FROM ingest_cursors c WHERE c.device_id=e.device_id),0)';
      const total=sql.get<{n:number}>(`SELECT count(*) AS n FROM session_events e ${where}`,[id])!.n;
      const rows=sql.all<{seq:number;kind:string;at:string;payload_json:string}>(`SELECT seq,kind,at,payload_json FROM session_events e ${where}
        ORDER BY seq LIMIT ? OFFSET ?`,[id,p.limit,p.offset]);
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_'+ulid(),actor.userId,'session.export',id,JSON.stringify({offset:p.offset,count:rows.length}),iso(now())]);
      return {session_id:id,...p.page(rows.map(({payload_json,...row})=>({...row,payload:JSON.parse(payload_json)})),total)};
    });
    if (!result) throw new ApiError('not_found');
    return c.json(result);
  });

  app.get('/v1/observe/stream', (c) => {
    if (closing) throw new ApiError('forbidden');
    const initial = reader(c);
    let tenant = subscribers.get(initial.id);
    if (!tenant) subscribers.set(initial.id, tenant = new Set());
    const listeners = tenant;
    const signal = c.req.raw.signal;
    let close = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const emit = (value: string) => {
          if ((controller.desiredSize ?? 0) <= 0) { close(); return; }
          controller.enqueue(encoder.encode(value));
        };
        const sub = {
          push(entries: Summary[]) {
            try {
              const actor = reader(c);
              const { self, group } = actor.scope;
              const allowed = self ? new Set([self]) : group ? new Set(actor.db.all<{ user_id: string }>(
                `SELECT user_id FROM members WHERE ${groupFilter}`, [group]).map(({ user_id }) => user_id)) : null;
              const visible = allowed ? entries.filter((entry) => allowed.has(entry.user_id)) : entries;
              if (visible.length) emit(visible.map((row) => `data: ${JSON.stringify(row)}\n\n`).join(''));
            } catch { close(); }
          },
          close: () => close(),
        };
        const interval = setInterval(() => {
          try { reader(c); emit(': heartbeat\n\n'); } catch { close(); }
        }, 15_000);
        close = () => {
          if (closed) return;
          closed = true;
          clearInterval(interval);
          signal.removeEventListener('abort', close);
          listeners.delete(sub);
          if (!listeners.size) subscribers.delete(initial.id);
          try { controller.close(); } catch { /* Reader already canceled. */ }
        };
        listeners.add(sub);
        signal.addEventListener('abort', close, { once: true });
        if (signal.aborted) close();
        else emit(': connected\n\n');
      },
      cancel() { close(); },
    }, { highWaterMark: 32 });
    return c.body(stream, 200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  });

  return {
    publish,
    close() {
      closing = true;
      for (const subs of subscribers.values()) for (const sub of subs) sub.close();
    },
  };
}
