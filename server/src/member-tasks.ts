import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { hasCavePackage, hasLntnPackage, requireTaskCave } from './cave-package';
import { onStandaloneTaskAccepted } from './cave-creation-rule';
import { caveTemplates } from './dongtian/tooth';
import { decodeMemberBundle } from './member-task-bundle';
import { hash, iso } from './credentials';
import { enumField, expectRevision, int, pagination, tenantActor, type ManagementOptions } from './management';
import { createV2MemberDispatch, mirrorMemberTaskDelivery, mirrorMemberTaskReceipt, mirrorMemberTaskRevision, workItemWriteMode } from './work-item-write';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'all' | 'get'>;
export function canCreateInCave(sql: Reader, cave: string, user: string) {
  const row = sql.get<{template:keyof typeof caveTemplates}>(`SELECT c.template FROM caves c JOIN cave_members m ON m.cave_id=c.id
    WHERE c.id=? AND m.user_id=? AND m.status IN ('creator','member')`,[cave,user]);
  return !!row && (caveTemplates[row.template].actions as readonly string[]).includes('create_task');
}
type TaskStatus = 'assigned' | 'working' | 'submitted' | 'accepted';
type Command = 'claim' | 'deliver' | 'return' | 'accept';
type Task = {
  id: string; issuer_id: string; assignee_id: string; title: string; description: string;
  status: TaskStatus; revision: number; delivery_version: number; created_at: string; updated_at: string;
  both_active: number; cave_id: string | null;
};
type Delivery = { version: number; content: string; sha256: string; created_at: string; return_reason: string | null };
type Receipt = { version: number; sha256: string; accepted_by: string; accepted_at: string };
const taskSource = `FROM member_tasks t
  JOIN members issuer ON issuer.user_id = t.issuer_id
  JOIN members assignee ON assignee.user_id = t.assignee_id`;
const bothActive = "(issuer.status = 'active' AND assignee.status = 'active') AS both_active";
const taskColumns = 't.id,t.issuer_id,t.assignee_id,t.title,t.status,t.revision,t.delivery_version,t.created_at,t.updated_at,t.cave_id';
const commands: Record<Command, { by: 'issuer_id' | 'assignee_id'; from: TaskStatus; to: TaskStatus }> = {
  claim:   { by: 'assignee_id', from: 'assigned',  to: 'working' },
  deliver: { by: 'assignee_id', from: 'working',   to: 'submitted' },
  return:  { by: 'issuer_id',   from: 'submitted', to: 'working' },
  accept:  { by: 'issuer_id',   from: 'submitted', to: 'accepted' },
};

export function taskText(value: unknown, name: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim()) ||
      !value.isWellFormed() || value.includes('\0')) invalid(name);
  return value;
}

export function dispatchInput(body: Record<string, unknown>) {
  return {
    assignee_id: field(body.assignee_id, 'assignee_id'),
    cave_id: body.cave_id === undefined ? null : field(body.cave_id, 'cave_id'),
    title: taskText(body.title, 'title', 160),
    description: taskText(body.description === undefined ? '' : body.description, 'description', 4096, true),
  };
}

export type DispatchInput = ReturnType<typeof dispatchInput>;

type DispatchTarget = Pick<DispatchInput,'assignee_id'|'cave_id'>;

function requireDispatchAccess(store: Store, dataDir: string, sql: Reader, user: string, input: DispatchTarget) {
  if (!hasLntnPackage(store,dataDir,sql,user)) throw new ApiError('forbidden');
  const {assignee_id: assignee, cave_id: cave} = input;
  if (assignee === user) invalid('assignee_id');
  if (!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'",[assignee])) throw new ApiError('not_found');
  if (cave) {
    requireTaskCave(store,dataDir,sql,cave,user);
    requireTaskCave(store,dataDir,sql,cave,assignee);
  }
  if (!hasLntnPackage(store,dataDir,sql,assignee)) throw new ApiError('forbidden',{reason:'recipient_lntn_required'});
}

function requireDispatchTemplate(sql: Reader, user: string, cave: string | null) {
  if (cave && !canCreateInCave(sql,cave,user)) throw new ApiError('forbidden');
}

export function requireDispatch(store: Store, dataDir: string, sql: Reader, user: string, input: DispatchTarget) {
  requireDispatchAccess(store,dataDir,sql,user,input);
  requireDispatchTemplate(sql,user,input.cave_id);
}

export function insertMemberDispatch(sql: Transaction, user: string, input: DispatchInput, at: string) {
  const id = 'task_' + ulid();
  sql.run(`INSERT INTO member_tasks(id,issuer_id,assignee_id,title,description,status,created_at,updated_at,cave_id)
    VALUES (?,?,?,?,?,'assigned',?,?,?)`,[id,user,input.assignee_id,input.title,input.description,at,at,input.cave_id]);
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
    ['aud_'+ulid(),user,'member_task.create',id,JSON.stringify({revision:1,delivery_version:0}),at]);
  return id;
}

function memberNames(store: Store, ids: string[]) {
  const profiles = store.system.all<{id: string; name: string}>(`SELECT id,name FROM platform_users
    WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...new Set(ids)])]);
  return new Map(profiles.map(({id, name}) => [id, name]));
}

function summary({ both_active, cave_id, ...task }: Omit<Task, 'description'>, user: string, names: Map<string, string>) {
  const actions = ['read'];
  if (both_active) {
    for (const [action, { by, from }] of Object.entries(commands)) {
      if (task[by] === user && task.status === from) actions.push(action);
    }
  }
  return { ...task, ...(cave_id && {cave_id}), issuer_name: names.get(task.issuer_id) ?? task.issuer_id,
    assignee_name: names.get(task.assignee_id) ?? task.assignee_id, actions };
}

function detail(sql: Reader, store: Store, task: Task, user: string) {
  const { description, ...row } = task;
  const deliveries = sql.all<Delivery & { bundle_sha256: string | null; bundle_size: number | null }>(
    `SELECT d.version,d.content,d.sha256,d.created_at,d.return_reason,b.sha256 AS bundle_sha256,length(b.bytes) AS bundle_size
     FROM member_task_deliveries d LEFT JOIN member_task_bundles b USING (task_id,version)
     WHERE d.task_id=? ORDER BY d.version`, [task.id]
  ).map(({ bundle_sha256, bundle_size, ...delivery }) => ({
    ...delivery, ...(bundle_sha256 && { bundle: { sha256: bundle_sha256, size: bundle_size, actions: ['download'] } }),
  }));
  const signed = sql.get<Receipt>(`SELECT r.version,d.sha256,r.accepted_by,r.accepted_at
    FROM member_task_receipts r JOIN member_task_deliveries d ON d.task_id=r.task_id AND d.version=r.version
    WHERE r.task_id=?`, [task.id]);
  const bundle = signed && deliveries.find(d => d.version === signed.version)?.bundle;
  const receipt = signed && { ...signed, ...(bundle && { bundle_sha256: bundle.sha256 }) };
  return { ...summary(row, user, memberNames(store, [task.issuer_id, task.assignee_id])), description, deliveries, receipt };
}

function applyCommand(sql: Transaction, task: Task, action: Command, body: Record<string, unknown>, user: string, at: string) {
  const transition = commands[action];
  expectRevision(body.revision, task.revision);
  if (task.status !== transition.from) throw new ApiError('conflict');
  let version = task.delivery_version;
  if (action === 'deliver') {
    const content = taskText(body.content, 'content', 16_384);
    version++;
    sql.run(`INSERT INTO member_task_deliveries (task_id,version,content,sha256,created_at)
      VALUES (?,?,?,?,?)`, [task.id, version, content, hash(content), at]);
  }
  if (action === 'deliver' && body.bundle_base64 !== undefined) {
    const bundle = decodeMemberBundle(body.bundle_base64);
    sql.run('INSERT INTO member_task_bundles(task_id,version,sha256,bytes) VALUES (?,?,?,?)',
      [task.id, version, bundle.sha256, bundle.bytes]);
  }
  if (action === 'return' || action === 'accept') {
    if (int(body.delivery_version, 'delivery_version', 1) !== version) throw new ApiError('conflict');
    if (action === 'return') {
      const reason = taskText(body.reason, 'reason', 1024);
      sql.run('UPDATE member_task_deliveries SET return_reason=? WHERE task_id=? AND version=?', [reason, task.id, version]);
    } else {
      const bundle = sql.get<{ sha256: string; issuer_downloaded_at: string | null }>(
        'SELECT sha256,issuer_downloaded_at FROM member_task_bundles WHERE task_id=? AND version=?', [task.id, version]);
      if (bundle && (!bundle.issuer_downloaded_at || body.bundle_sha256 !== bundle.sha256)) {
        throw new ApiError('conflict', { reason: 'bundle_review_required' });
      }
      if (!bundle && body.bundle_sha256 !== undefined) invalid('bundle_sha256');
      sql.run(`INSERT INTO member_task_receipts (task_id,version,accepted_by,accepted_at) VALUES (?,?,?,?)`,
        [task.id, version, user, at]);
    }
  }
  // The version, signed receipt, task transition, audit and idempotency row commit together.
  sql.run('UPDATE member_tasks SET status=?, delivery_version=?, revision=revision+1, updated_at=? WHERE id=?',
    [transition.to, version, at, task.id]);
  if (workItemWriteMode(sql) === 'v2') {
    if (action === 'deliver') mirrorMemberTaskDelivery(sql, task.id, version, at);
    if (action === 'accept') mirrorMemberTaskReceipt(sql, task.id, version, at);
    mirrorMemberTaskRevision(sql, task.id, transition.to, task.revision + 1, at, `member_task.${action}`);
  }
}

export function memberTaskRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const base = '/v1/member-tasks';
  function findTask(sql: Reader, id: string, user: string) {
    const task = sql.get<Task>(`SELECT t.*, ${bothActive} ${taskSource}
      WHERE t.id=? AND (t.issuer_id=? OR t.assignee_id=?)`, [id,user,user]);
    if (!task) throw new ApiError('not_found');
    requireTaskCave(store, opts.dataDir, sql, task.cave_id, user);
    return task;
  }
  app.get(base + '/recipients', (c) => {
    const { db, id, userId } = tenantActor(store, c, opts.now());
    const p = pagination(c);
    let where = "status='active' AND user_id<>?";
    const params = [userId];
    const cave = c.req.query('cave_id');
    if (cave !== undefined) {
      requireTaskCave(store, opts.dataDir, db, field(cave,'cave_id'), userId);
      where += " AND user_id IN (SELECT user_id FROM cave_members WHERE cave_id=? AND status IN ('creator','member'))";
      params.push(cave);
    }
    if (p.query) {
      const matches = store.system.all<{id: string}>(`SELECT u.id FROM platform_users u
        JOIN memberships m ON m.user_id=u.id WHERE m.tenant_id=?
        AND (instr(lower(u.name),lower(?)) OR instr(u.id,?))`, [id,p.query,p.query]);
      where += ' AND user_id IN (SELECT value FROM json_each(?))';
      params.push(JSON.stringify(matches.map(m => m.id)));
    }
    const { n } = db.get<{n: number}>(`SELECT count(*) AS n FROM members WHERE ${where}`, params)!;
    const rows = db.all<{id: string; revision: number}>(`SELECT user_id AS id,revision FROM members WHERE ${where}
      ORDER BY user_id LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
    const names = memberNames(store, rows.map(row => row.id));
    const dispatch = c.req.query('purpose') === 'dispatch';
    if (dispatch && !hasLntnPackage(store,opts.dataDir,db,userId)) throw new ApiError('forbidden');
    return c.json(p.page(rows.map(row => ({...row, name: names.get(row.id) ?? row.id,
      actions: dispatch && hasLntnPackage(store,opts.dataDir,db,row.id) ? ['receive_task'] : []})), n));
  });
  app.get(base, (c) => {
    const { db, userId } = tenantActor(store, c, opts.now());
    const p = pagination(c);
    const box = c.req.query('box');
    let where = '(t.issuer_id=? OR t.assignee_id=?)';
    const params = [userId];
    if (box === undefined) params.push(userId);
    else where = enumField(box, 'box', ['inbox','sent']) === 'inbox' ? 't.assignee_id=?' : 't.issuer_id=?';
    const cave = c.req.query('cave_id');
    if (cave !== undefined) {
      requireTaskCave(store, opts.dataDir, db, field(cave,'cave_id'), userId);
      where += ' AND t.cave_id=?';
      params.push(cave);
    } else if (hasCavePackage(store, opts.dataDir, db, userId)) {
      where += " AND (t.cave_id IS NULL OR t.cave_id IN (SELECT cave_id FROM cave_members WHERE user_id=? AND status IN ('creator','member')))";
      params.push(userId);
    } else where += ' AND t.cave_id IS NULL';
    if (p.query) { where += ' AND instr(lower(t.title),lower(?))'; params.push(p.query); }
    const { n } = db.get<{n: number}>(`SELECT count(*) AS n FROM member_tasks t WHERE ${where}`, params)!;
    const rows = db.all<Omit<Task,'description'>>(`SELECT ${taskColumns},${bothActive} ${taskSource}
      WHERE ${where} ORDER BY t.updated_at DESC,t.id DESC LIMIT ? OFFSET ?`, [...params, p.limit, p.offset]);
    const names = memberNames(store, rows.flatMap(row => [row.issuer_id,row.assignee_id]));
    const actions = hasLntnPackage(store,opts.dataDir,db,userId) ? ['list_member_task_drafts','list_lntn_directories','list_self_requests'] : [];
    if (actions.length && (!cave || canCreateInCave(db,cave,userId))) actions.push('create_member_task');
    return c.json(p.page(rows.map(row => summary(row, userId, names)), n, actions));
  });
  app.get(base + '/:id', (c) => {
    const { db, userId } = tenantActor(store, c, opts.now());
    return c.json(detail(db, store, findTask(db, c.req.param('id')!, userId), userId));
  });
  app.get(base + '/:id/deliveries/:version/bundle', async c => {
    const { db } = tenantActor(store, c, opts.now());
    const raw = c.req.param('version');
    if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) invalid('version');
    const version = Number(raw);
    const { bytes, sha256 } = await db.write(sql => {
      const { userId } = tenantActor(store, c, opts.now());
      const task = findTask(sql, c.req.param('id')!, userId);
      const bundle = sql.get<{ bytes: Uint8Array<ArrayBuffer>; sha256: string }>(
        'SELECT bytes,sha256 FROM member_task_bundles WHERE task_id=? AND version=?', [task.id, version]);
      if (!bundle) throw new ApiError('not_found');
      if (c.req.method === 'GET' && userId === task.issuer_id) {
        sql.run(`UPDATE member_task_bundles SET issuer_downloaded_at=? WHERE task_id=? AND version=? AND issuer_downloaded_at IS NULL`,
          [iso(opts.now()), task.id, version]);
      }
      return bundle;
    });
    return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="delivery-v${version}.bundle"`, ETag: `"${sha256}"`, 'Cache-Control': 'no-store' });
  });
  function write(action?: Command) {
    return async (c: Context) => {
      const body = await json(c);
      const actor = tenantActor(store, c, opts.now());
      const op = operation(c, opts.codeSecret, opts.now(), actor.userId, body);
      return actor.db.write((sql) => {
        // A queued request may outlive the token, tenant, or member authorization.
        const at = opts.now();
        const { userId } = tenantActor(store, c, at);
        const timestamp = iso(at);
        let id: string;
        if (action) {
          id = c.req.param('id')!;
          const task = findTask(sql, id, userId);
          if (!task.both_active || task[commands[action].by] !== userId) throw new ApiError('forbidden');
          const replay = op.read(sql);
          if (replay) return replay;
          applyCommand(sql, task, action, body, userId, timestamp);
          if (action === 'accept') onStandaloneTaskAccepted(sql,store,opts.dataDir,task,timestamp);
        } else {
          const input = dispatchInput(body);
          requireDispatchAccess(store, opts.dataDir, sql, userId, input);
          const replay = op.read(sql);
          if (replay) return replay;
          requireDispatchTemplate(sql,userId,input.cave_id);
          if (workItemWriteMode(sql) === 'v2') {
            id = createV2MemberDispatch(store, opts, sql, userId, at, input).id;
          } else {
            id = insertMemberDispatch(sql, userId, input, timestamp);
          }
        }
        const task = findTask(sql, id, userId);
        if (action) sql.run(`INSERT INTO audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)`,
          ['aud_' + ulid(), userId, 'member_task.' + action, id,
            JSON.stringify({revision:task.revision, delivery_version:task.delivery_version}), timestamp]);
        return op.complete(sql, {status: action ? 200 : 201, payload: detail(sql, store, task, userId)});
      });
    };
  }
  app.post(base, write());
  for (const action of Object.keys(commands) as Command[]) app.post(base + '/:id/' + action, write(action));
}
