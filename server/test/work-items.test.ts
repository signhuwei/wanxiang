import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPresence } from '../src/presence';
import { seedTenant } from '../src/seed';
import { createServer } from '../src/server';
import { enableLntnPackage } from './cave-package-fixture';
import { seedWorkMember } from './member-work-fixture';

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'onex-work-items-'));
  const codes = new Map<string, string>();
  const opts = { dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 3, heartbeatMs: 15000,
    codeSecret: crypto.randomUUID(), commit: 'work-items-test',
    deliverCode: (target: string, code: string) => { codes.set(target, code); } };
  const app = await createServer({ ...opts, presence: new MemoryPresence() });
  async function call(path: string, status: number, token?: string, body?: object, key?: string, method?: string) {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (key !== '') headers.set('Idempotency-Key', key ?? crypto.randomUUID());
    if (token) headers.set('Authorization', 'Bearer ' + token);
    const response = await fetch(new URL('/v1/' + path, app.server.url), {
      method: method ?? (body ? 'POST' : 'GET'), headers, body: body && JSON.stringify(body),
    });
    const result = await response.json() as any;
    expect(response.status, path + ' ' + JSON.stringify(result)).toBe(status);
    return result;
  }
  try {
    const target = 'owner@items.test';
    const { tenantId, userId: ownerId } = await seedTenant(app.store, { target, platformAdmin: true });
    await call('auth/code', 202, undefined, { target });
    const { token: platform } = await call('auth/login', 200, undefined, { target, code: codes.get(target), kind: 'web' });
    const { token: owner } = await call('auth/select-tenant', 200, platform, { tenant_id: tenantId });
    async function member(username: string) {
      const account = await seedWorkMember(app.store, tenantId, username);
      const { token } = await call('auth/password-login', 200, undefined,
        { tenant: tenantId, username, password: account.password, kind: 'web' });
      return { id: account.id, token: token as string };
    }
    async function grant() { await enableLntnPackage(app, tenantId, platform as string); }
    const db = () => app.store.tenant(tenantId);
    async function device(user: string, name: string, { active = true } = {}) {
      const id = 'dev_' + name, workspace = 'wsp_' + name;
      await db().write(sql => {
        sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status,last_seen_at)
          VALUES(?,?,?,'darwin','arm64','pk',?,'2099-01-01T00:00:00.000Z',?,?)`,
          [id, user, name, 'tok_' + name, active ? 'active' : 'revoked', '2026-01-01T00:00:00.000Z']);
        sql.run(`INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,NULL)`,
          [workspace, id, user, name]);
      });
      return { deviceId: id, workspaceId: workspace };
    }
    return { app, close: () => app.close().then(() => rm(dataDir, { recursive: true, force: true })),
      call, member, owner: owner as string, ownerId, grant, db, device, tenantId };
  } catch (error) {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    throw error;
  }
}

const base = 'work-items';

test('a work item moves through draft, submitted, claimed, running, returned and accepted with revisions', async () => {
  const f = await fixture();
  try {
    const worker = await f.member('worker');
    const stranger = await f.member('stranger');
    await f.grant();
    const { deviceId, workspaceId } = await f.device(worker.id, 'w');
    await f.db().write(sql => sql.run(`INSERT INTO leases(id,device_id,user_id,budget_milli,used_milli,expires_at,status)
      VALUES('lease-worker',?,?,1000,0,'2099-01-01T00:00:00.000Z','active')`, [deviceId, worker.id]));

    const key = crypto.randomUUID();
    const created = await f.call(base, 201, f.owner, {
      executor_kind: 'member', executor_id: worker.id, title: '成本复核', body: '请提交计算过程',
    }, key);
    expect(created.id).toMatch(/^wi_/);
    expect(created).toMatchObject({ status: 'draft', revision: 1,
      owner_id: expect.any(String), executor_id: worker.id, actions: ['read', 'submit', 'cancel', 'update'] });
    // The same idempotency key returns the stored result; a changed body conflicts.
    const replay = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id,
      title: '成本复核', body: '请提交计算过程' }, key);
    expect(replay.id).toBe(created.id);
    await f.call(base, 409, f.owner, { executor_kind: 'member', executor_id: worker.id,
      title: '换了标题', body: '请提交计算过程' }, key);
    await f.call(base, 422, f.owner, { executor_kind: 'member', executor_id: worker.id, title: 'x' }, '');

    // Readiness is the pre-dispatch roll call: worker is eligible, nobody blocked.
    const ready = await f.call(`${base}/${created.id}/readiness`, 200, f.owner);
    expect(ready.eligible).toEqual([{ user_id: worker.id, agent_role: null, device_id: 'dev_w' }]);
    expect(ready.blocked).toEqual([]);

    expect((await f.call(`${base}/${created.id}`, 404, stranger.token)).error).toBeDefined();
    const submitted = await f.call(`${base}/${created.id}/submit`, 200, f.owner, { revision: 1 });
    expect(submitted).toMatchObject({ status: 'submitted', revision: 2 });
    await f.call(`${base}/${created.id}/claim`, 409, worker.token, { revision: 1, workspace_id: workspaceId });
    const claimed = await f.call(`${base}/${created.id}/claim`, 200, worker.token, { revision: 2, workspace_id: workspaceId });
    expect(claimed).toMatchObject({ status: 'claimed', revision: 3,
      location: { workspace_id: workspaceId, device_id: 'dev_w', source: 'manual' } });
    // One active claim only.
    await f.call(`${base}/${created.id}/deliver`, 404, stranger.token, { revision: 3, content: 'x' });
    const running = await f.call(`${base}/${created.id}/start`, 200, worker.token, { revision: 3 });
    expect(running).toMatchObject({ status: 'running', revision: 4,
      location: { workspace_id: workspaceId, source: 'managed_launch' },
      launch: { work_item_id: created.id, workspace_id: workspaceId, device_id: 'dev_w' } });
    const delivered = await f.call(`${base}/${created.id}/deliver`, 200, worker.token, { revision: 4, content: '计算过程' });
    expect(delivered).toMatchObject({ status: 'returned', revision: 5 });
    expect(delivered.deliveries).toHaveLength(1);
    expect(delivered.deliveries[0]).toMatchObject({ version: 1, content: '计算过程' });
    await f.call(`${base}/${created.id}/accept`, 422, f.owner, { revision: 5 });
    const accepted = await f.call(`${base}/${created.id}/accept`, 200, f.owner, { revision: 5, delivery_version: 1 });
    expect(accepted).toMatchObject({ status: 'accepted', revision: 6,
      receipt: { version: 1, accepted_by: expect.any(String) } });
    // Revision is the optimistic lock: stale requests are refused, never applied.
    await f.call(`${base}/${created.id}/accept`, 409, f.owner, { revision: 5, delivery_version: 1 });

    const inbox = await f.call(`${base}?box=assigned`, 200, worker.token);
    expect(inbox.items.map((item: { id: string }) => item.id)).toEqual([created.id]);
    expect((await f.call(`${base}?box=owned`, 200, f.owner)).items.map((item: { id: string }) => item.id)).toEqual([created.id]);

    // A stranger sees neither the item nor the list entry.
    await f.call(`${base}/${created.id}`, 404, stranger.token);
    expect((await f.call(`${base}?box=owned`, 200, stranger.token)).items).toEqual([]);
  } finally { await f.close(); }
});

test('v2 member actions claim and start atomically with the same location, lease, revision and replay checks', async () => {
  const f = await fixture();
  try {
    const worker = await f.member('v2-claim-worker');
    await f.grant();
    const { deviceId, workspaceId } = await f.device(worker.id, 'v2-claim');
    await f.db().write(sql => sql.run(`INSERT INTO leases(id,device_id,user_id,budget_milli,used_milli,expires_at,status)
      VALUES('lease-v2-claim',?,?,100,0,'2099-01-01T00:00:00.000Z','active')`, [deviceId, worker.id]));
    await f.call('work-item-write-mode', 200, f.owner, { mode: 'v2' }, undefined, 'PUT');

    const created = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id,
      title: 'V2 dispatch', body: 'Claim and start' }, crypto.randomUUID());
    const submitted = await f.call(`${base}/${created.id}/submit`, 200, f.owner, { revision: 1 });
    const inbox = await f.call(`${base}?box=assigned`, 200, worker.token);
    expect(inbox.items[0]).toMatchObject({ id: created.id, status: 'submitted', actions: ['read', 'claim'] });
    expect((await f.call(`${base}/${created.id}/readiness`, 200, f.owner)).eligible)
      .toEqual([{ user_id: worker.id, agent_role: null, device_id: deviceId }]);

    const claimKey = 'v2-claim-once';
    const claimBody = { revision: submitted.revision, workspace_id: workspaceId };
    const claimed = await f.call(`${base}/${created.id}/claim`, 200, worker.token, claimBody, claimKey);
    expect(claimed).toMatchObject({ status: 'claimed', revision: 3,
      location: { workspace_id: workspaceId, device_id: deviceId, source: 'manual' } });
    expect(await f.call(`${base}/${created.id}/claim`, 200, worker.token, claimBody, claimKey)).toEqual(claimed);
    expect(f.db().get('SELECT count(*) AS n FROM work_item_locations WHERE work_item_id=? AND released_at IS NULL',
      [created.id])).toEqual({ n: 1 });
    await f.call(`${base}/${created.id}/start`, 409, worker.token, { revision: 2 }, 'stale-start');

    const startKey = 'v2-start-once';
    const startBody = { revision: claimed.revision };
    const started = await f.call(`${base}/${created.id}/start`, 200, worker.token, startBody, startKey);
    expect(started).toMatchObject({ status: 'running', revision: 4,
      location: { workspace_id: workspaceId, device_id: deviceId, source: 'managed_launch' } });
    expect(await f.call(`${base}/${created.id}/start`, 200, worker.token, startBody, startKey)).toEqual(started);
    expect(f.db().get('SELECT status,revision FROM member_tasks WHERE id=?', ['task_'+created.id.slice(3)]))
      .toMatchObject({ status: 'working', revision: 4 });
    expect(f.db().get('SELECT count(*) AS n FROM work_item_outbox WHERE work_item_id=? AND kind IN (\'work_item.compatibility\')',
      [created.id])).toEqual({ n: 3 });

    const offline = await f.member('v2-no-location');
    const blocked = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: offline.id, title: 'No claim location' }, crypto.randomUUID());
    await f.call(`${base}/${blocked.id}/submit`, 200, f.owner, { revision: 1 });
    expect((await f.call(`${base}?box=assigned`, 200, offline.token)).items.find((row: { id: string }) => row.id === blocked.id).actions)
      .not.toContain('claim');
    await f.call(`${base}/${blocked.id}/claim`, 404, offline.token, { revision: 2, workspace_id: 'wsp_missing' });
    expect(f.db().get('SELECT status,revision FROM work_items WHERE id=?', [blocked.id]))
      .toMatchObject({ status: 'submitted', revision: 2 });
    expect(f.db().get('SELECT count(*) AS n FROM work_item_locations WHERE work_item_id=?', [blocked.id])).toEqual({ n: 0 });
  } finally { await f.close(); }
});

test('open work in a cave is claimable by a member, can wait in blocked, and nests up to three levels', async () => {
  const f = await fixture();
  try {
    const worker = await f.member('worker');
    await f.grant();
    const { deviceId, workspaceId } = await f.device(worker.id, 'w');
    await f.db().write(sql => {
      sql.run(`INSERT INTO leases(id,device_id,user_id,budget_milli,used_milli,expires_at,status)
        VALUES('lease-open-worker',?,?,1000,0,'2099-01-01T00:00:00.000Z','active')`, [deviceId, worker.id]);
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES('cav_1',?,'Team','discussion',1,'2026-01-01','2026-01-01')`, [f.ownerId]);
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_1',?,'creator','2026-01-01','2026-01-01')", [f.ownerId]);
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_1',?,'member','2026-01-01','2026-01-01')", [worker.id]);
    });
    const item = await f.call(base, 201, f.owner, { executor_kind: 'open', cave_id: 'cav_1', title: '公开任务', body: '' });
    const ready = await f.call(`${base}/${item.id}/readiness`, 200, f.owner);
    expect(ready.eligible.map((row: { user_id: string }) => row.user_id).sort()).toEqual([worker.id].sort());
    expect(ready.location).toBeNull();
    await f.call(`${base}/${item.id}/submit`, 200, f.owner, { revision: 1 });
    const claimed = await f.call(`${base}/${item.id}/claim`, 200, worker.token, { revision: 2, workspace_id: workspaceId });
    expect(claimed.actions).toContain('block');
    await f.call(`${base}/${item.id}/block`, 422, worker.token, { revision: 3, reason: 'not_a_reason' });
    const blocked = await f.call(`${base}/${item.id}/block`, 200, worker.token, { revision: 3, reason: 'material_pending' });
    expect(blocked).toMatchObject({ status: 'blocked', blocked_reason: 'material_pending', revision: 4 });
    const resumed = await f.call(`${base}/${item.id}/resume`, 200, worker.token, { revision: 4 });
    expect(resumed).toMatchObject({ status: 'running', revision: 5 });
    expect(resumed.blocked_reason).toBeUndefined();

    // Shared box: another cave member sees items they neither own nor execute.
    const other = await f.member('other');
    await f.db().write(sql => sql.run(
      "INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_1',?,'member','2026-01-01','2026-01-01')", [other.id]));
    expect((await f.call(`${base}?box=shared`, 200, other.token)).items.map((row: { id: string }) => row.id)).toEqual([item.id]);

    const parent = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id, title: 'L1' });
    const child = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id, title: 'L2', parent_id: parent.id });
    const grandchild = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id, title: 'L3', parent_id: child.id });
    await f.call(base, 422, f.owner, { executor_kind: 'member', executor_id: worker.id, title: 'L4', parent_id: grandchild.id });
    // The three levels are navigable through parent_id: roots, their children, then leaves.
    const roots = await f.call(`${base}?parent_id=root`, 200, f.owner);
    expect(roots.items.find((row: { id: string }) => row.id === parent.id)).toMatchObject({ child_count: 1, parent_id: null });
    const children = await f.call(`${base}?parent_id=${parent.id}`, 200, f.owner);
    expect(children.items.map((row: { id: string }) => row.id)).toEqual([child.id]);
    expect(children.items[0].child_count).toBe(1);
    expect((await f.call(`${base}?parent_id=${grandchild.id}`, 200, f.owner)).items).toEqual([]);
  } finally { await f.close(); }
});

test('readiness names the fixed blocked reasons for a device-less member and reports budget', async () => {
  const f = await fixture();
  try {
    const worker = await f.member('worker');
    await f.grant();
    const offline = await f.device(worker.id, 'off', { active: false });
    const item = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id, title: 'T' });
    const ready = await f.call(`${base}/${item.id}/readiness`, 200, f.owner);
    expect(offline.deviceId).toBe('dev_off');
    expect(ready.blocked).toEqual([{ user_id: worker.id, reason: 'device_offline' }]);
    expect(ready.budget).toEqual({ total_milli: 0, used_milli: 0, by_owner: { [f.ownerId]: 0 } });
    expect(ready.materials).toEqual({ count: 0, memory: 0, audiences: [] });
  } finally { await f.close(); }
});

test('materials separate the private stash from shared material and audit every read', async () => {
  const f = await fixture();
  try {
    const worker = await f.member('worker');
    const stranger = await f.member('stranger');
    await f.grant();
    await f.db().write(sql => {
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES('cav_m',?,'Materials','discussion',1,'2026-01-01','2026-01-01')`, [f.ownerId]);
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_m',?,'creator','2026-01-01','2026-01-01')", [f.ownerId]);
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_m',?,'member','2026-01-01','2026-01-01')", [worker.id]);
    });
    const privateNote = await f.call('materials', 201, f.owner, { kind: 'note', cave_id: 'cav_m', title: '我的宝地', content: '私人草稿' });
    expect(privateNote.audiences).toEqual(['private']);
    // Private material: only the owner sees it, and a denied read looks missing.
    expect(await f.call(`materials/${privateNote.id}`, 200, f.owner))
      .toMatchObject({ content: '私人草稿', audiences: ['private'] });
    await f.call(`materials/${privateNote.id}`, 404, worker.token);
    await f.call('materials', 422, f.owner, { kind: 'note', title: 'T', content: 'x', audience: 'everyone' });

    const shared = await f.call('materials', 201, f.owner, { kind: 'note', title: '公共材料', content: '共享内容',
      cave_id: 'cav_m', audience: 'cave_members' });
    expect(shared.audiences).toEqual(['cave_members']);
    expect(await f.call(`materials/${shared.id}?purpose=readiness`, 200, worker.token))
      .toMatchObject({ content: '共享内容', audiences: ['cave_members'] });
    await f.call(`materials/${shared.id}`, 404, stranger.token);

    const explicit = await f.call('materials', 201, f.owner, { kind: 'note', title: '定向材料', content: '只给陌生人',
      cave_id: 'cav_m', audience: 'explicit', readers: [stranger.id] });
    expect(explicit.audiences).toEqual(['explicit']);
    await f.call(`materials/${explicit.id}`, 404, worker.token);
    expect(await f.call(`materials/${explicit.id}`, 200, stranger.token))
      .toMatchObject({ content: '只给陌生人', audiences: ['explicit'] });
    const listed = await f.call('materials', 200, f.owner);
    expect(listed.items.map((material: { id: string; audiences: string[] }) => [material.id, material.audiences]))
      .toEqual(expect.arrayContaining([[privateNote.id, ['private']], [shared.id, ['cave_members']], [explicit.id, ['explicit']]]));
    await f.call('materials', 422, f.owner, { kind: 'note', title: 'T', content: 'x', cave_id: 'cav_m',
      audience: 'explicit', readers: [] });

    const audits = f.db().all<{ actor: string }>(`SELECT actor FROM audit WHERE action='material.read' ORDER BY at,rowid`);
    // Three audited reads: private note (owner), shared via readiness (worker),
    // explicit material (stranger). Denied reads leave no audit row.
    expect(audits.map(row => row.actor)).toEqual([f.ownerId, worker.id, stranger.id]);
    // Readiness reports the cave's material inventory.
    const item = await f.call(base, 201, f.owner, { executor_kind: 'member', executor_id: worker.id, cave_id: 'cav_m', title: 'T' });
    expect((await f.call(`${base}/${item.id}/readiness`, 200, f.owner)).materials)
      .toEqual({ count: 2, memory: 0, audiences: ['cave_members', 'explicit'] });

    // Project memory is shared with the project by default, so an outsider
    // gets no read and leaves no audit row; it never needs a private flag.
    await f.call('materials', 422, f.owner, { kind: 'note', role: 'memory', title: '无洞天记忆', content: 'x' });
    await f.call('materials', 422, f.owner, { kind: 'note', role: 'memory', cave_id: 'cav_m',
      title: '私有记忆', content: 'x', audience: 'private' });
    const memory = await f.call('materials', 201, f.owner, { kind: 'note', role: 'memory', cave_id: 'cav_m',
      title: '项目约定', content: '口径以财务复核为准' });
    expect(memory).toMatchObject({ role: 'memory', cave_id: 'cav_m', revision: 1 });
    expect((await f.call(`materials/${memory.id}`, 200, worker.token)).content).toBe('口径以财务复核为准');
    const auditsBefore = f.db().all<unknown>("SELECT 1 FROM audit WHERE action='material.read'").length;
    const rowsBefore = f.db().all<unknown>('SELECT 1 FROM materials').length;
    await f.call(`materials/${memory.id}`, 404, stranger.token);
    expect(f.db().all<unknown>("SELECT 1 FROM audit WHERE action='material.read'").length).toBe(auditsBefore);
    expect(f.db().all<unknown>('SELECT 1 FROM materials').length).toBe(rowsBefore);
    expect((await f.call(`${base}/${item.id}/readiness`, 200, f.owner)).materials)
      .toEqual({ count: 3, memory: 1, audiences: ['cave_members', 'explicit'] });

    // The owner can publish a private stash item and later narrow it again;
    // readers are replaced with the audience on the same revision.
    const published = await f.call(`materials/${privateNote.id}`, 200, f.owner, { revision: 1, audience: 'cave_members' }, undefined, 'PATCH');
    expect(published).toMatchObject({ revision: 2, title: '我的宝地', content: '私人草稿', audiences: ['cave_members'] });
    expect((await f.call(`materials/${privateNote.id}`, 200, worker.token)).content).toBe('私人草稿');
    await f.call(`materials/${privateNote.id}`, 409, f.owner, { revision: 1, title: '过期修订' }, undefined, 'PATCH');
    await f.call(`materials/${privateNote.id}`, 403, worker.token, { revision: 2, title: '越权修改' }, undefined, 'PATCH');
    await f.call(`materials/${privateNote.id}`, 422, f.owner, { revision: 2, audience: 'explicit', readers: [] }, undefined, 'PATCH');
    await f.call(`materials/${privateNote.id}`, 200, f.owner, { revision: 2, audience: 'explicit', readers: [stranger.id] }, undefined, 'PATCH');
    await f.call(`materials/${privateNote.id}`, 404, worker.token);
    expect((await f.call(`materials/${privateNote.id}`, 200, stranger.token)).content).toBe('私人草稿');
    const updates = f.db().all<{ actor: string }>(`SELECT actor FROM audit WHERE action='material.update' ORDER BY rowid`);
    expect(updates.map(row => row.actor)).toEqual([f.ownerId, f.ownerId]);
  } finally { await f.close(); }
});

test('project cost slices owner, cave and workspace from the written attribution', async () => {
  const f = await fixture();
  try {
    const worker = await f.member('worker');
    const stranger = await f.member('stranger');
    await f.grant();
    const { workspaceId } = await f.device(worker.id, 'w');
    await f.db().write(sql => {
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES('cav_c',?,'Cost','discussion',1,'2026-01-01','2026-01-01')`, [f.ownerId]);
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_c',?,'creator','2026-01-01','2026-01-01')", [f.ownerId]);
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES('cav_c',?,'member','2026-01-01','2026-01-01')", [worker.id]);
      sql.run(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,title,body,status,created_at,updated_at)
        VALUES('wi_cost',?,'member',?,'cav_c','T','B','running','2026-01-01','2026-01-01')`, [f.ownerId, worker.id]);
      for (const [seq, cost] of [[1, 7], [2, 11]] as const) {
        sql.run(`INSERT INTO usage(device_id,seq,request_id,session_id,lease_id,provider_id,model_id,model,input_tokens,output_tokens,
          cache_read_tokens,cache_write_tokens,cost_milli,status,at,complete,settlement_status,workspace_id,work_item_id,cave_id)
          VALUES('dev_w',?,'r${seq}',NULL,NULL,NULL,'m','m',10,5,0,0,?,'ok','2026-01-03T00:00:0${seq}.000Z',1,'pending',?, 'wi_cost','cav_c')`,
          [seq, cost, workspaceId]);
      }
    });
    const owner = await f.call('observe/project-cost?scope=owner', 200, f.owner);
    expect(owner.scope).toBe('owner');
    expect(owner.items).toEqual([{ id: f.ownerId, cost_milli: 18, input_tokens: 20, output_tokens: 10,
      cache_read_tokens: 0, cache_write_tokens: 0, pending_usage_count: 2, last_usage_at: '2026-01-03T00:00:02.000Z', actions: ['read'] }]);
    const cave = await f.call('observe/project-cost?scope=cave', 200, worker.token);
    expect(cave.items.map((row: { id: string; cost_milli: number }) => [row.id, row.cost_milli])).toEqual([['cav_c', 18]]);
    expect((await f.call('observe/project-cost?scope=cave', 200, stranger.token)).items).toEqual([]);
    const workspace = await f.call(`observe/project-cost?scope=workspace&id=${workspaceId}`, 200, worker.token);
    expect(workspace.items.map((row: { id: string; cost_milli: number }) => [row.id, row.cost_milli])).toEqual([[workspaceId, 18]]);
    // The owner slice is scoped to the member's own work; a stranger sees none.
    expect((await f.call('observe/project-cost?scope=owner', 200, stranger.token)).items).toEqual([]);
    await f.call('observe/project-cost', 422, f.owner);
  } finally { await f.close(); }
});
