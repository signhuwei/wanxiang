import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// P2: existing member_tasks, lntn_drafts and their deliveries/receipts move
// into the work_items entity with a one-to-one state mapping
// (contracts/work-item.md §6). The legacy tables stay readable until the
// work-item API takes over.
test('member tasks and drafts migrate into work_items with their deliveries and receipts', () => {
  const db = new Database(':memory:');
  const dir = join(import.meta.dir, '../migrations/tenant');
  const files = readdirSync(dir).filter(f => /^\d+_/.test(f)).sort();
  const run = (file: string) => db.transaction(() => db.exec(readFileSync(join(dir, file), 'utf8')))();
  try {
    db.exec('PRAGMA foreign_keys=ON');
    files.filter(f => Number(f.slice(0, 3)) <= 40).forEach(run);
    db.exec(`INSERT INTO members(user_id,role,status) VALUES('owner','member','active'),('worker','member','active');
      INSERT INTO member_tasks(id,issuer_id,assignee_id,title,description,status,revision,delivery_version,created_at,updated_at) VALUES
        ('task-assigned','owner','worker','A','assigned body','assigned',3,0,'2026-01-01','2026-01-02'),
        ('task-working','owner','worker','B','working body','working',2,0,'2026-01-01','2026-01-02'),
        ('task-delivered','owner','worker','C','delivered body','submitted',4,1,'2026-01-01','2026-01-02'),
        ('task-accepted','owner','worker','D','accepted body','accepted',5,1,'2026-01-01','2026-01-02');
      INSERT INTO member_task_deliveries(task_id,version,content,sha256,created_at,return_reason) VALUES
        ('task-delivered',1,'answer','${'a'.repeat(64)}','2026-01-02',NULL),
        ('task-accepted',1,'done','${'d'.repeat(64)}','2026-01-02',NULL);
      INSERT INTO member_task_receipts(task_id,version,accepted_by,accepted_at) VALUES
        ('task-accepted',1,'owner','2026-01-03');
      INSERT INTO lntn_drafts(id,owner_id,assignee_id,cave_id,title,description,inspect_session_id,revision,
        task_id,create_key_hash,create_fingerprint,created_at,updated_at) VALUES
        ('draft-open','owner','worker',NULL,'Draft','draft body',NULL,1,NULL,'${'b'.repeat(64)}','fp-open','2026-01-01','2026-01-02'),
        ('draft-merged','owner','worker',NULL,'Draft merged','same record',NULL,2,'task-delivered','${'c'.repeat(64)}','fp-merged','2026-01-01','2026-01-02');`);
    files.filter(f => Number(f.slice(0, 3)) > 40).forEach(run);

    const rows = db.query(`SELECT id,owner_id,executor_kind,executor_id,title,body,status,revision,create_key_hash,create_fingerprint
      FROM work_items ORDER BY id`).all() as Record<string, unknown>[];
    expect(rows).toEqual([
      { id: 'draft-open', owner_id: 'owner', executor_kind: 'member', executor_id: 'worker', title: 'Draft',
        body: 'draft body', status: 'draft', revision: 1, create_key_hash: 'b'.repeat(64), create_fingerprint: 'fp-open' },
      { id: 'task-accepted', owner_id: 'owner', executor_kind: 'member', executor_id: 'worker', title: 'D',
        body: 'accepted body', status: 'accepted', revision: 5, create_key_hash: null, create_fingerprint: null },
      { id: 'task-assigned', owner_id: 'owner', executor_kind: 'member', executor_id: 'worker', title: 'A',
        body: 'assigned body', status: 'submitted', revision: 3, create_key_hash: null, create_fingerprint: null },
      { id: 'task-delivered', owner_id: 'owner', executor_kind: 'member', executor_id: 'worker', title: 'C',
        body: 'delivered body', status: 'returned', revision: 4, create_key_hash: 'c'.repeat(64), create_fingerprint: 'fp-merged' },
      { id: 'task-working', owner_id: 'owner', executor_kind: 'member', executor_id: 'worker', title: 'B',
        body: 'working body', status: 'running', revision: 2, create_key_hash: null, create_fingerprint: null },
    ]);
    // The submitted draft never becomes a second row; its idempotency material
    // lands on the merged record instead.
    expect(db.query("SELECT count(*) AS n FROM work_items WHERE id='draft-merged'").get()).toEqual({ n: 0 });
    expect(db.query('SELECT work_item_id,version,content,sha256,return_reason FROM work_item_deliveries ORDER BY work_item_id,version').all()).toEqual([
      { work_item_id: 'task-accepted', version: 1, content: 'done', sha256: 'd'.repeat(64), return_reason: null },
      { work_item_id: 'task-delivered', version: 1, content: 'answer', sha256: 'a'.repeat(64), return_reason: null },
    ]);
    expect(db.query('SELECT work_item_id,version,accepted_by,accepted_at FROM work_item_receipts').all()).toEqual([
      { work_item_id: 'task-accepted', version: 1, accepted_by: 'owner', accepted_at: '2026-01-03' },
    ]);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    // The old paths still read their tables during the rollout window.
    expect(db.query('SELECT count(*) AS n FROM member_tasks').get()).toEqual({ n: 4 });
    expect(db.query('SELECT count(*) AS n FROM lntn_drafts').get()).toEqual({ n: 2 });
  } finally { db.close(); }
});
