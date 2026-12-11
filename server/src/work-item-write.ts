import { ulid } from 'ulid';
import { ApiError, field } from './api';
import { hash, iso } from './credentials';
import { requireTaskCave } from './cave-package';
import type { ManagementOptions } from './management';
import type { Store, Transaction } from './store';

type WriteMode = 'legacy' | 'v2';
type LegacyInput = { assignee_id: string; cave_id: string | null; title: string; description: string };
type LegacyTask = { id: string; issuer_id: string; assignee_id: string; title: string; description: string; status: string; revision: number; delivery_version: number; created_at: string; updated_at: string; cave_id: string | null };

export function workItemWriteMode(sql: Pick<Transaction, 'get'>): WriteMode {
  try { return sql.get<{ mode: WriteMode }>('SELECT mode FROM work_item_write_mode WHERE id=1')?.mode ?? 'legacy'; }
  catch { return 'legacy'; }
}

export function setWorkItemWriteMode(sql: Transaction, mode: WriteMode, actor: string, at: number) {
  sql.run('UPDATE work_item_write_mode SET mode=?,updated_at=?,updated_by=? WHERE id=1', [mode, iso(at), actor]);
}

export function migrationRestricted(): never {
  throw new ApiError('not_applicable', { reason: 'migration_restricted' });
}

function text(value: unknown, name: string, max: number, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim()) || !value.isWellFormed() || value.includes('\0')) {
    throw new ApiError('invalid', { fields: [name] });
  }
  return value;
}

function restrictedCreate(body: Record<string, unknown>) {
  if (body.executor_kind !== undefined && body.executor_kind !== 'member') migrationRestricted();
  if (body.executor_id === undefined || typeof body.executor_id !== 'string') migrationRestricted();
  if (body.workspace_id !== undefined && body.workspace_id !== null) migrationRestricted();
  if (body.parent_id !== undefined || body.agent_role !== undefined || body.space_id !== undefined) migrationRestricted();
}

function legacyStatus(status: string) {
  switch (status) {
    case 'draft': case 'submitted': return 'assigned';
    case 'claimed': case 'running': return 'working';
    case 'returned': return 'submitted';
    case 'accepted': return 'accepted';
    case 'cancelled': case 'blocked': return 'assigned';
    default: return 'assigned';
  }
}

function workItemStatus(status: string) {
  switch (status) {
    case 'assigned': return 'submitted';
    case 'working': return 'claimed';
    case 'submitted': return 'returned';
    case 'accepted': return 'accepted';
    default: return 'submitted';
  }
}

function legacyWorkItemId(taskId: string) {
  return taskId.startsWith('task_') ? 'wi_' + taskId.slice('task_'.length) : taskId;
}

function findMappedWorkItem(sql: Pick<Transaction, 'get'>, taskId: string) {
  const mapped = legacyWorkItemId(taskId);
  return sql.get<{ id: string }>('SELECT id FROM work_items WHERE id=?', [mapped])
    ?? sql.get<{ id: string }>('SELECT id FROM work_items WHERE id=?', [taskId]);
}

export function memberTaskWorkItemId(sql: Pick<Transaction, 'get'>, taskId: string) {
  return findMappedWorkItem(sql, taskId)?.id ?? null;
}

function outbox(sql: Transaction, itemId: string, kind: string, payload: Record<string, unknown>, at: string) {
  const commandId = 'cmd_' + ulid();
  sql.run(`INSERT INTO work_item_outbox(command_id,work_item_id,kind,payload_json,state,attempts,next_attempt_at,created_at)
    VALUES(?,?,?,?, 'queued',0,?,?)`, [commandId, itemId, kind, JSON.stringify(payload), at, at]);
  return commandId;
}

/** Create the restricted P2 member subset and its legacy compatibility row in one transaction. */
export function createV2MemberDispatch(store: Store, opts: ManagementOptions, sql: Transaction, user: string, at: number,
  input: { assignee_id: string; cave_id: string | null; title: string; description: string }): { id: string; work_item_id: string; command_id: string } {
  const stamp = iso(at);
  const workItemId = 'wi_' + ulid(at);
  const taskId = 'task_' + workItemId.slice(3);
  requireTaskCave(store, opts.dataDir, sql, input.cave_id, user);
  if (!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [input.assignee_id])) throw new ApiError('not_found');
  sql.run(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,title,body,status,revision,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'draft',1,?,?)`, [workItemId, user, 'member', input.assignee_id, input.cave_id, input.title, input.description, stamp, stamp]);
  sql.run(`INSERT INTO member_tasks(id,issuer_id,assignee_id,title,description,status,revision,delivery_version,created_at,updated_at,cave_id)
    VALUES(?,?,?,?,?,'assigned',1,0,?,?,?)`, [taskId, user, input.assignee_id, input.title, input.description, stamp, stamp, input.cave_id]);
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
    ['aud_' + ulid(at), user, 'work_item.create', workItemId, JSON.stringify({ revision: 1, compatibility: true, legacy_id: taskId }), stamp]);
  const command_id = outbox(sql, workItemId, 'work_item.created', { work_item_id: workItemId, member_task_id: taskId }, stamp);
  return { id: taskId, work_item_id: workItemId, command_id };
}

export function createV2MemberWorkItem(store: Store, opts: ManagementOptions, sql: Transaction, user: string, at: number,
  body: Record<string, unknown>, key: string): { id: string; command_id: string; status: 200 | 201 } {
  restrictedCreate(body);
  const assignee = field(body.executor_id, 'executor_id');
  const cave = body.cave_id === undefined ? null : field(body.cave_id, 'cave_id');
  const title = text(body.title, 'title', 160);
  const description = text(body.body === undefined ? '' : body.body, 'body', 4096, true);
  if (!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [assignee])) throw new ApiError('not_found');
  requireTaskCave(store, opts.dataDir, sql, cave, user);
  if (cave) requireTaskCave(store, opts.dataDir, sql, cave, assignee);
  const keyHash = hash(key), fingerprint = hash(JSON.stringify(body));
  const known = sql.get<{ id: string; create_fingerprint: string | null }>(
    'SELECT id,create_fingerprint FROM work_items WHERE owner_id=? AND create_key_hash=?', [user, keyHash]);
  if (known) {
    if (known.create_fingerprint !== fingerprint) throw new ApiError('conflict');
    return { id: known.id, command_id: sql.get<{ command_id: string }>(
      "SELECT command_id FROM work_item_outbox WHERE work_item_id=? AND kind='work_item.created' ORDER BY created_at LIMIT 1", [known.id])?.command_id ?? '', status: 200 };
  }
  const stamp = iso(at);
  const id = 'wi_' + ulid(at);
  const legacyId = 'task_' + id.slice(3);
  sql.run(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,title,body,status,revision,create_key_hash,create_fingerprint,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'draft',1,?,?,?,?)`, [id, user, 'member', assignee, cave, title, description, keyHash, fingerprint, stamp, stamp]);
  if (assignee !== user) {
    sql.run(`INSERT INTO member_tasks(id,issuer_id,assignee_id,title,description,status,revision,delivery_version,created_at,updated_at,cave_id)
      VALUES(?,?,?,?,?,'assigned',1,0,?,?,?)`, [legacyId, user, assignee, title, description, stamp, stamp, cave]);
  }
  const command_id = outbox(sql, id, 'work_item.created', { work_item_id: id, ...(assignee !== user && { member_task_id: legacyId }) }, stamp);
  return { id, command_id, status: 201 };
}

export function mirrorMemberTaskRevision(sql: Transaction, taskId: string, status: string, revision: number, at: string, kind: string) {
  const item = findMappedWorkItem(sql, taskId);
  if (!item) return null;
  sql.run('UPDATE work_items SET status=?,revision=?,updated_at=? WHERE id=?', [workItemStatus(status), revision, at, item.id]);
  return outbox(sql, item.id, kind, { work_item_id: item.id, member_task_id: taskId, revision }, at);
}

export function mirrorMemberTaskDelivery(sql: Transaction, taskId: string, version: number, at: string) {
  const delivery = sql.get<{ content: string; sha256: string; return_reason: string | null }>(
    'SELECT content,sha256,return_reason FROM member_task_deliveries WHERE task_id=? AND version=?', [taskId, version]);
  const item = findMappedWorkItem(sql, taskId);
  if (!delivery || !item) return;
  sql.run(`INSERT INTO work_item_deliveries(work_item_id,version,content,sha256,created_at,return_reason)
    VALUES(?,?,?,?,?,?) ON CONFLICT(work_item_id,version) DO UPDATE SET content=excluded.content,sha256=excluded.sha256,return_reason=excluded.return_reason`,
    [item.id, version, delivery.content, delivery.sha256, at, delivery.return_reason]);
}

export function mirrorMemberTaskReceipt(sql: Transaction, taskId: string, version: number, at: string) {
  const receipt = sql.get<{ accepted_by: string; accepted_at: string }>(
    'SELECT accepted_by,accepted_at FROM member_task_receipts WHERE task_id=? AND version=?', [taskId, version]);
  const item = findMappedWorkItem(sql, taskId);
  if (!receipt || !item) return;
  sql.run(`INSERT INTO work_item_receipts(work_item_id,version,accepted_by,accepted_at) VALUES(?,?,?,?)
    ON CONFLICT(work_item_id) DO UPDATE SET version=excluded.version,accepted_by=excluded.accepted_by,accepted_at=excluded.accepted_at`,
    [item.id, version, receipt.accepted_by, receipt.accepted_at]);
}

export function mirrorWorkItemToLegacy(sql: Transaction, item: { id: string; owner_id: string; executor_id: string | null; title: string; body: string; status: string; revision: number; created_at: string; updated_at: string; cave_id: string | null }, at: string) {
  if (!item.executor_id) migrationRestricted();
  // member_tasks cannot represent a self-directed L1 item; keep the V2 row and
  // outbox authoritative for that case instead of violating its legacy CHECK.
  if (item.executor_id === item.owner_id) return outbox(sql, item.id, 'work_item.compatibility', { work_item_id: item.id, revision: item.revision }, at);
  const legacyId = item.id.startsWith('wi_') ? 'task_' + item.id.slice('wi_'.length) : item.id;
  const existing = sql.get<LegacyTask>('SELECT * FROM member_tasks WHERE id=?', [legacyId]);
  const deliveryVersion = sql.get<{ version: number }>('SELECT coalesce(max(version),0) AS version FROM work_item_deliveries WHERE work_item_id=?', [item.id])!.version;
  if (!existing) {
    sql.run(`INSERT INTO member_tasks(id,issuer_id,assignee_id,title,description,status,revision,delivery_version,created_at,updated_at,cave_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`, [legacyId, item.owner_id, item.executor_id, item.title, item.body, legacyStatus(item.status), item.revision, deliveryVersion, item.created_at, at, item.cave_id]);
  } else {
    sql.run(`UPDATE member_tasks SET issuer_id=?,assignee_id=?,title=?,description=?,status=?,revision=?,delivery_version=?,updated_at=?,cave_id=? WHERE id=?`,
      [item.owner_id, item.executor_id, item.title, item.body, legacyStatus(item.status), item.revision, deliveryVersion, at, item.cave_id, legacyId]);
  }
  for (const delivery of sql.all<{ version: number; content: string; sha256: string; created_at: string; return_reason: string | null }>(
    'SELECT version,content,sha256,created_at,return_reason FROM work_item_deliveries WHERE work_item_id=?', [item.id])) {
    sql.run(`INSERT INTO member_task_deliveries(task_id,version,content,sha256,created_at,return_reason) VALUES(?,?,?,?,?,?)
      ON CONFLICT(task_id,version) DO UPDATE SET content=excluded.content,sha256=excluded.sha256,return_reason=excluded.return_reason`,
      [legacyId, delivery.version, delivery.content, delivery.sha256, delivery.created_at, delivery.return_reason]);
  }
  const receipt = sql.get<{ version: number; accepted_by: string; accepted_at: string }>(
    'SELECT version,accepted_by,accepted_at FROM work_item_receipts WHERE work_item_id=?', [item.id]);
  if (receipt) sql.run(`INSERT INTO member_task_receipts(task_id,version,accepted_by,accepted_at) VALUES(?,?,?,?)
    ON CONFLICT(task_id) DO UPDATE SET version=excluded.version,accepted_by=excluded.accepted_by,accepted_at=excluded.accepted_at`,
    [legacyId, receipt.version, receipt.accepted_by, receipt.accepted_at]);
  return outbox(sql, item.id, 'work_item.compatibility', { work_item_id: item.id, member_task_id: legacyId, revision: item.revision }, at);
}

export type WorkItemOutboxRow = { command_id: string; work_item_id: string; kind: string; payload_json: string; attempts: number };

export async function replayWorkItemOutbox(db: import('./store').QueuedDatabase, at: number,
  deliver: (row: WorkItemOutboxRow) => Promise<void> = async () => {}) {
  const rows = await db.write(sql => {
    const stamp = iso(at);
    const pending = sql.all<WorkItemOutboxRow>(`SELECT command_id,work_item_id,kind,payload_json,attempts FROM work_item_outbox
      WHERE (state IN ('queued','failed') AND next_attempt_at<=?) OR (state='processing' AND lease_until<=?)
      ORDER BY created_at,command_id LIMIT 50`, [stamp, stamp]);
    for (const row of pending) sql.run(`UPDATE work_item_outbox SET state='processing',attempts=attempts+1,lease_until=?
      WHERE command_id=? AND ((state IN ('queued','failed') AND next_attempt_at<=?) OR (state='processing' AND lease_until<=?))`,
      [iso(at + 30_000), row.command_id, stamp, stamp]);
    return pending;
  });
  for (const row of rows) {
    try {
      await deliver(row);
      await db.write(sql => sql.run('UPDATE work_item_outbox SET state=\'delivered\',delivered_at=?,lease_until=NULL,last_error=NULL WHERE command_id=?', [iso(at), row.command_id]));
    } catch (error) {
      await db.write(sql => sql.run('UPDATE work_item_outbox SET state=\'failed\',next_attempt_at=?,lease_until=NULL,last_error=? WHERE command_id=?',
        [iso(at + 1000), error instanceof Error ? error.message : String(error), row.command_id]));
    }
  }
  return rows.length;
}
