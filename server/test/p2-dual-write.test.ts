import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store';
import { seedTenant } from '../src/seed';
import { createV2MemberDispatch, createV2MemberWorkItem, replayWorkItemOutbox, setWorkItemWriteMode } from '../src/work-item-write';
import { iso } from '../src/credentials';

test('v2 writes work_items/member_tasks atomically and replays outbox by command_id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'onex-p2-dual-write-'));
  const store = new Store(dir, 2);
  const now = Date.parse('2026-12-10T00:00:00.000Z');
  try {
    const { tenantId, userId } = await seedTenant(store, { target: 'p2-owner@example.test', now });
    const db = store.tenant(tenantId);
    const assignee = 'usr_assignee';
    await db.write(sql => {
      sql.run("INSERT INTO members(user_id,role,status) VALUES (?,'member','active')", [assignee]);
      setWorkItemWriteMode(sql, 'v2', userId, now);
    });
    const created = await db.write(sql => createV2MemberWorkItem(store, { dataDir: dir } as any, sql, userId, now,
      { executor_kind: 'member', executor_id: assignee, title: 'dual', body: 'body' }, 'p2-key'));
    expect(created.status).toBe(201);
    expect(db.get('SELECT id,owner_id,executor_id,status,revision FROM work_items')).toMatchObject({ id: created.id, owner_id: userId, executor_id: assignee, status: 'draft', revision: 1 });
    expect(db.get('SELECT id,issuer_id,assignee_id,status,revision FROM member_tasks')).toMatchObject({ id: 'task_' + created.id.slice(3), issuer_id: userId, assignee_id: assignee, status: 'assigned', revision: 1 });
    expect(db.get('SELECT state,attempts FROM work_item_outbox WHERE command_id=?', [created.command_id])).toMatchObject({ state: 'queued', attempts: 0 });
    const replay = await db.write(sql => createV2MemberWorkItem(store, { dataDir: dir } as any, sql, userId, now,
      { executor_kind: 'member', executor_id: assignee, title: 'dual', body: 'body' }, 'p2-key'));
    expect(replay).toMatchObject({ status: 200, id: created.id, command_id: created.command_id });
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM work_items')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM member_tasks')?.n).toBe(1);

    let deliveries = 0;
    await replayWorkItemOutbox(db, now, async row => { deliveries++; expect(row.command_id).toBe(created.command_id); });
    expect(deliveries).toBe(1);
    expect(db.get('SELECT state,attempts FROM work_item_outbox WHERE command_id=?', [created.command_id])).toMatchObject({ state: 'delivered', attempts: 1 });
    await replayWorkItemOutbox(db, now, async () => { deliveries++; });
    expect(deliveries).toBe(1);

    await expect(db.write(sql => {
      createV2MemberWorkItem(store, { dataDir: dir } as any, sql, userId, now,
        { executor_kind: 'member', executor_id: assignee, title: 'rollback', body: 'body' }, 'rollback-key');
      throw new Error('crash before commit');
    })).rejects.toThrow('crash before commit');
    const dispatch = await db.write(sql => createV2MemberDispatch(store, { dataDir: dir } as any, sql, userId, now,
      { assignee_id: assignee, cave_id: null, title: 'legacy adapter', description: 'body' }));
    expect(dispatch.id).toMatch(/^task_/);
    expect(db.get('SELECT id FROM work_items WHERE id=?', [dispatch.work_item_id])).toBeTruthy();
    expect(db.get('SELECT id FROM member_tasks WHERE id=?', [dispatch.id])).toBeTruthy();
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM work_items WHERE title='rollback'")?.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM member_tasks WHERE title='rollback'")?.n).toBe(0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
