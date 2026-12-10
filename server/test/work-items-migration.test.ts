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

test('cave workspace bindings become released location evidence of their work items', () => {
  const db = new Database(':memory:');
  const dir = join(import.meta.dir, '../migrations/tenant');
  const run = (file: string) => db.transaction(() => db.exec(readFileSync(join(dir, file), 'utf8')))();
  try {
    db.exec('PRAGMA foreign_keys=ON');
    readdirSync(dir).filter(f => /^\d+_/.test(f) && Number(f.slice(0, 3)) <= 40).sort().forEach(run);
    db.exec(`INSERT INTO members(user_id,role,status) VALUES('owner','member','active');
      INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES('dev_1','owner','laptop','darwin','arm64','pk','tok','2027-01-01','active');
      INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash)
        VALUES('wsp_1','dev_1','owner','project','${'e'.repeat(64)}');
      INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES('cav_1','owner','Project','review',1,'2026-01-01','2026-01-01');
      INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_1','owner','creator','2026-01-01','2026-01-01');
      INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at)
        VALUES('cav_1','owner','wsp_1','dev_1','2026-01-02');`);
    run('041_work_items.sql');
    db.exec(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,title,body,status,created_at,updated_at)
      VALUES('wi_1','owner','member','owner','cav_1','T','B','accepted','2026-01-02','2026-01-02')`);
    run('042_work_item_locations.sql');

    const location = db.query(`SELECT work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence
      FROM work_item_locations`).all();
    expect(location).toEqual([{ work_item_id: 'wi_1', workspace_id: 'wsp_1', device_id: 'dev_1', user_id: 'owner',
      root_hash: 'e'.repeat(64), claimed_at: '2026-01-02', released_at: '2026-01-02', evidence: 'manual' }]);
    // Historical bindings are not claims: the same work item can still be claimed once.
    db.exec(`INSERT INTO work_item_locations(work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence)
      VALUES('wi_1','wsp_1','dev_1','owner',NULL,'2026-01-03',NULL,'managed_launch')`);
    expect(() => db.exec(`INSERT INTO work_item_locations(work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence)
      VALUES('wi_1','wsp_1','dev_1','owner',NULL,'2026-01-04',NULL,'native_resume')`)).toThrow();
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
});

test('migration 061 backfills later cave bindings and protects lntn_subcaves after v2 cutover', () => {
  const db = new Database(':memory:');
  const dir = join(import.meta.dir, '../migrations/tenant');
  const run = (file: string) => db.transaction(() => db.exec(readFileSync(join(dir, file), 'utf8')))();
  try {
    db.exec('PRAGMA foreign_keys=ON');
    readdirSync(dir).filter(f => /^\d+_/.test(f) && Number(f.slice(0, 3)) <= 60).sort().forEach(run);
    db.exec(`INSERT INTO members(user_id,role,status) VALUES('owner','member','active');
      INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES('dev_1','owner','laptop','darwin','arm64','pk','tok','2027-01-01','active');
      INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES
        ('wsp_1','dev_1','owner','parent','${'e'.repeat(64)}'),('wsp_2','dev_1','owner','child','${'f'.repeat(64)}');
      INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at) VALUES
        ('cav_parent','owner','Parent','review',1,'2026-01-01','2026-01-01'),
        ('cav_child','owner','Child','review',1,'2026-01-01','2026-01-01');
      INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES
        ('cav_parent','owner','creator','2026-01-01','2026-01-01'),
        ('cav_child','owner','creator','2026-01-01','2026-01-01');
      INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at) VALUES
        ('cav_parent','owner','wsp_1','dev_1','2026-01-02'),('cav_child','owner','wsp_2','dev_1','2026-01-03');`);
    db.exec(`INSERT INTO lntn_subcaves(cave_id,parent_cave_id,parent_workspace_id,workspace_id,device_id,user_id,
      parent_directory_id,child_name,child_root_hash,directory_id,created_at)
      VALUES('cav_child','cav_parent','wsp_1','wsp_2','dev_1','owner','${'a'.repeat(64)}','child',
        '${'f'.repeat(64)}','${'b'.repeat(64)}','2026-01-03')`);
    db.exec(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,title,body,status,created_at,updated_at)
      VALUES('wi_late','owner','member','owner','cav_child','Later','body','accepted','2026-01-04','2026-01-04');
      INSERT INTO work_item_locations(work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence) VALUES
        ('wi_late','wsp_2','dev_1','owner','${'f'.repeat(64)}','2026-01-03','2026-01-03','manual'),
        ('wi_late','wsp_2','dev_1','owner','${'f'.repeat(64)}','2026-01-05',NULL,'managed_launch');`);
    // A second historical binding added after the 042 snapshot models data that
    // needs the 061 backfill, without fabricating hierarchy in work_items.
    db.exec(`INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at)
      VALUES('cav_child','owner','wsp_1','dev_1','2026-01-04')`);
    run('061_subcave_parent.sql');
    expect(db.query(`SELECT workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence FROM work_item_locations
      WHERE work_item_id='wi_late' ORDER BY workspace_id,claimed_at`).all()).toEqual([
      { workspace_id: 'wsp_1', device_id: 'dev_1', user_id: 'owner', root_hash: 'e'.repeat(64),
        claimed_at: '2026-01-04', released_at: '2026-01-04', evidence: 'manual' },
      { workspace_id: 'wsp_2', device_id: 'dev_1', user_id: 'owner', root_hash: 'f'.repeat(64),
        claimed_at: '2026-01-03', released_at: '2026-01-03', evidence: 'manual' },
      { workspace_id: 'wsp_2', device_id: 'dev_1', user_id: 'owner', root_hash: 'f'.repeat(64),
        claimed_at: '2026-01-05', released_at: null, evidence: 'managed_launch' },
    ]);
    expect(db.query("SELECT parent_id FROM work_items WHERE id='wi_late'").get()).toEqual({ parent_id: null });
    expect(db.query('SELECT count(*) AS n FROM lntn_subcaves').get()).toEqual({ n: 1 });
    // Legacy mode is the rollout default so the current GNGN writer remains
    // compatible; v2 freezes writes while preserving the old read model.
    db.exec(`INSERT INTO lntn_subcaves(cave_id,parent_cave_id,parent_workspace_id,workspace_id,device_id,user_id,
      parent_directory_id,child_name,child_root_hash,directory_id,created_at)
      VALUES('cav_parent','cav_child','wsp_2','wsp_1','dev_1','owner','${'c'.repeat(64)}','reverse',
        '${'e'.repeat(64)}','${'d'.repeat(64)}','2026-01-05')`);
    expect(db.query('SELECT count(*) AS n FROM lntn_subcaves').get()).toEqual({ n: 2 });
    db.exec("UPDATE work_item_read_mode SET mode='v2' WHERE id=1");
    expect(() => db.exec(`INSERT INTO lntn_subcaves(cave_id,parent_cave_id,parent_workspace_id,workspace_id,device_id,user_id,
      parent_directory_id,child_name,child_root_hash,directory_id,created_at)
      VALUES('cav_parent','cav_child','wsp_2','wsp_1','dev_1','owner','${'c'.repeat(64)}','blocked',
        '${'e'.repeat(64)}','${'d'.repeat(64)}','2026-01-06')`)).toThrow(/lntn_subcaves_read_only/);
    expect(() => db.exec("UPDATE lntn_subcaves SET child_name='renamed' WHERE cave_id='cav_child'")).toThrow(/lntn_subcaves_read_only/);
    expect(() => db.exec("DELETE FROM lntn_subcaves WHERE cave_id='cav_child'")).toThrow(/lntn_subcaves_read_only/);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
});

test('an existing cave excerpt becomes a cave-member material with its content intact', () => {
  const db = new Database(':memory:');
  const dir = join(import.meta.dir, '../migrations/tenant');
  const run = (file: string) => db.transaction(() => db.exec(readFileSync(join(dir, file), 'utf8')))();
  try {
    db.exec('PRAGMA foreign_keys=ON');
    readdirSync(dir).filter(f => /^\d+_/.test(f) && Number(f.slice(0, 3)) <= 43).sort().forEach(run);
    db.exec(`INSERT INTO members(user_id,role,status) VALUES('owner','member','active');
      INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES('dev_1','owner','laptop','darwin','arm64','pk','tok','2027-01-01','active');
      INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at)
        VALUES('ses_1','dev_1','owner','codex','1','2026-01-01');
      INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at,source_session_id,source_seq,excerpt)
        VALUES('cav_1','owner','Shared excerpt','discussion',1,'2026-01-01','2026-01-01','ses_1',3,'原摘录');`);
    run('044_materials.sql');
    expect(db.query('SELECT id,cave_id,owner_id,kind,title,revision,sha256,content FROM materials').all()).toEqual([
      { id: 'mat_cav_1', cave_id: 'cav_1', owner_id: 'owner', kind: 'excerpt', title: 'Shared excerpt',
        revision: 1, sha256: null, content: '原摘录' },
    ]);
    expect(db.query('SELECT material_id,audience FROM material_audiences').all())
      .toEqual([{ material_id: 'mat_cav_1', audience: 'cave_members' }]);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
});
