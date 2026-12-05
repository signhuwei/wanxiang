import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPresence } from '../src/presence';
import { seedTenant } from '../src/seed';
import { createServer } from '../src/server';
import { enableLntnPackage } from './cave-package-fixture';
import { reviewBundles } from './member-bundle-fixture';
import { seedWorkMember } from './member-work-fixture';

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'onex-member-work-'));
  const codes = new Map<string, string>();
  const opts = { dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 3, heartbeatMs: 15000,
    codeSecret: crypto.randomUUID(), commit: 'member-work-test',
    deliverCode: (target: string, code: string) => { codes.set(target, code); } };
  const start = () => createServer({ ...opts, presence: new MemoryPresence() });
  let app: Awaited<ReturnType<typeof start>> | undefined;
  function request(path: string, token?: string, body?: object, key: string = crypto.randomUUID()) {
    const headers = new Headers({ 'Content-Type': 'application/json', 'Idempotency-Key': key });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    return fetch(new URL('/v1/' + path, app!.server.url), {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
    });
  }
  async function call(path: string, status: number, token?: string, body?: object, key?: string) {
    const response = await request(path, token, body, key);
    const result = await response.json() as any;
    expect(response.status, path + ' ' + JSON.stringify(result.error)).toBe(status);
    return result;
  }
  async function close() {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
  try {
    app = await start();
    const target = 'owner@work.test';
    const { tenantId } = await seedTenant(app.store, { target, platformAdmin:true });
    let platformToken: string;
    async function loginPlatform() {
      if (platformToken) return platformToken;
      await call('auth/code', 202, undefined, { target });
      const { token } = await call('auth/login', 200, undefined, { target, code: codes.get(target), kind: 'web' });
      platformToken = token;
      return platformToken;
    }
    async function loginOwner() {
      return (await call('auth/select-tenant', 200, await loginPlatform(), { tenant_id: tenantId })).token as string;
    }
    async function member(username: string, tenant = tenantId) {
      const account = await seedWorkMember(app!.store, tenant, username);
      const { token } = await call('auth/password-login', 200, undefined, {
        tenant, username, password: account.password, kind: 'web',
      });
      return { id: account.id, token: token as string };
    }
    return { dataDir, get app() { return app!; }, tenantDb: () => app!.store.tenant(tenantId),
      close, loginOwner, member, request, call,
      async authorize() {
        await enableLntnPackage(app!,tenantId,await loginPlatform());
      }, async restart() { await app!.close(); app = await start(); } };
  } catch (error) {
    await close();
    throw error;
  }
}

test('member work preserves the exact reviewed revision across failed writes, restart and concurrent retries', async () => {
  const f = await fixture();
  const { dataDir, call, member, tenantDb } = f;
  try {
    const other = await seedTenant(f.app.store, { target: 'other-owner@work.test' });
    const issuer = await member('issuer'), worker = await member('worker');
    const observer = await member('observer'), foreign = await member('foreign', other.tenantId);
    const base = 'member-tasks';
    const initial = { assignee_id: worker.id, title: '成本复核', description: '请提交计算过程' };
    await call(base, 401);
    expect((await call(base,200,issuer.token)).actions).toEqual([]);
    await call(base,403,issuer.token,initial);
    await f.authorize();
    await call(base, 422, issuer.token, { ...initial, assignee_id: issuer.id });
    await call(base, 404, issuer.token, { ...initial, assignee_id: foreign.id });
    const created = await call(base, 201, issuer.token, initial, 'dispatch');
    expect(await call(base, 201, issuer.token, initial, 'dispatch')).toEqual(created);
    expect(created).toMatchObject({ status: 'assigned', delivery_version: 0, receipt: null });
    const path = base + '/' + created.id;
    expect((await call(base + '?box=inbox', 200, worker.token)).items.map((r: any) => r.id)).toEqual([created.id]);
    expect((await call(base + '?box=sent', 200, worker.token)).total).toBe(0);
    for (const denied of [observer, foreign]) {
      expect((await call(base, 200, denied.token)).total).toBe(0);
      await call(path, 404, denied.token);
      await call(path + '/claim', 404, denied.token, { revision: created.revision });
    }
    await call(path + '/claim', 403, issuer.token, { revision: created.revision });
    const claimed = await call(path + '/claim', 200, worker.token, { revision: created.revision });
    const stale = { revision: created.revision, content: '迟到的交付' };
    await call(path + '/deliver', 409, worker.token, stale);
    const first = await call(path + '/deliver', 200, worker.token, { revision: claimed.revision, content: '30' });
    const returned = await call(path + '/return', 200, issuer.token,
      { revision: first.revision, delivery_version: 1, reason: '补上过程和单位' });
    const content = '12 + 18 = 30 毫橡皮';
    const [, bundle] = reviewBundles(dataDir);
    const deliveryRequest = { revision: returned.revision, content, bundle_base64: bundle.bytes.toString('base64') };
    const corrupt = Buffer.from(bundle.bytes);
    corrupt[corrupt.length - 1] ^= 1;
    await call(path + '/deliver', 422, worker.token, { ...deliveryRequest, bundle_base64: corrupt.toString('base64') });
    const second = await call(path + '/deliver', 200, worker.token, deliveryRequest, 'bundle-v2');
    expect(await call(path + '/deliver', 200, worker.token, deliveryRequest, 'bundle-v2')).toEqual(second);
    expect(second.deliveries[1].bundle).toMatchObject({ sha256: bundle.sha256, size: bundle.bytes.length });
    expect(second.deliveries).toHaveLength(2);
    const sign = { revision: second.revision, delivery_version: 2, bundle_sha256: bundle.sha256 };
    const bundlePath = path + '/deliveries/2/bundle';
    await call(bundlePath, 404, observer.token);
    await call(bundlePath, 404, foreign.token);
    await call(path + '/deliveries/1/bundle', 404, issuer.token);
    const url = new URL('/v1/' + bundlePath, f.app.server.url);
    const headers = { Authorization: 'Bearer ' + issuer.token };
    expect((await fetch(url, { method: 'HEAD', headers })).status).toBe(200);
    await call(path + '/accept', 409, issuer.token, sign);
    const downloaded = await fetch(url, { headers });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(bundle.bytes)).toBe(true);
    await call(path + '/accept', 409, issuer.token, { ...sign, bundle_sha256: '0'.repeat(64) });
    await call(path + '/accept', 409, issuer.token, { ...sign, delivery_version: 1 });
    await call(path + '/accept', 403, worker.token, sign);
    // Fail after each write in turn, regardless of their order within the transaction.
    for (const point of ['AFTER INSERT ON member_task_receipts', 'AFTER UPDATE OF status ON member_tasks']) {
      await tenantDb().write(sql => sql.run("CREATE TRIGGER fail_sign " + point + " BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END"));
      await call(path + '/accept', 500, issuer.token, sign, 'sign-v2');
      await tenantDb().write(sql => sql.run('DROP TRIGGER fail_sign'));
      expect(await call(path, 200, issuer.token)).toMatchObject({ revision: second.revision, status: 'submitted', receipt: null });
      expect(tenantDb().get('SELECT count(*) n FROM member_task_receipts')).toEqual({ n: 0 });
    }
    const signed = await call(path + '/accept', 200, issuer.token, sign, 'sign-v2');
    expect(signed).toMatchObject({ status: 'accepted', receipt: { version: 2, accepted_by: issuer.id, bundle_sha256: bundle.sha256,
      sha256: createHash('sha256').update(content).digest('hex') } });
    // Simulate losing the response after commit. The same request must still replay after reopening the databases.
    await f.restart();
    const replay = () => call(path + '/accept', 200, issuer.token, sign, 'sign-v2');
    expect(await Promise.all([replay(), replay()])).toEqual([signed, signed]);
    expect(await call(path, 200, issuer.token)).toEqual(signed);
    expect(tenantDb().get('SELECT count(*) n FROM member_task_receipts')).toEqual({ n: 1 });
    expect(tenantDb().get("SELECT count(*) n FROM audit WHERE action='member_task.accept'")).toEqual({ n: 1 });
    const recipients = await call(base + '/recipients?q=worker', 200, issuer.token);
    expect(recipients.items.map((r: { id: string }) => r.id)).toEqual([worker.id]);
    // An old operation key cannot confer access once the assignee has been disabled.
    await tenantDb().write(sql => sql.run("UPDATE members SET status='disabled' WHERE user_id=?", [worker.id]));
    expect((await call(base + '/recipients?q=worker', 200, issuer.token)).items).toEqual([]);
    expect((await call(path, 200, issuer.token)).actions).toEqual(['read']);
    await call(path, 403, worker.token);
    await call(bundlePath, 403, worker.token);
    await call(path + '/accept', 403, issuer.token, sign, 'sign-v2');
    await call(base, 404, issuer.token, initial, 'dispatch');
    for (const table of ['leases','usage','agent_sessions'])
      expect(tenantDb().get('SELECT count(*) n FROM ' + table)).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
}, 30_000);

async function submitForReview(f: Awaited<ReturnType<typeof fixture>>, issuer: string, worker: { id: string; token: string }) {
  const task = await f.call('member-tasks', 201, issuer, { assignee_id: worker.id, title: '验收计算过程' });
  const path = 'member-tasks/' + task.id;
  const claimed = await f.call(path + '/claim', 200, worker.token, { revision: task.revision });
  const submitted = await f.call(path + '/deliver', 200, worker.token, { revision: claimed.revision, content: '12 + 18 = 30' });
  return { taskId: task.id, path, review: { revision: submitted.revision, delivery_version: submitted.delivery_version } };
}

test('tenant owner and admin only see and act on their own member tasks', async () => {
  const f = await fixture();
  try {
    const owner = await f.loginOwner();
    const admin = await f.member('team-admin');
    await f.call('members/' + admin.id, 200, owner, { revision: 1, role: 'admin' });
    expect((await f.call('me', 200, owner)).role).toBe('owner');
    expect((await f.call('me', 200, admin.token)).role).toBe('admin');

    const issuer = await f.member('issuer'), worker = await f.member('worker');
    await f.authorize();
    const unrelated = await submitForReview(f, issuer.token, worker);
    const own = await f.call('member-tasks', 201, owner, { assignee_id: admin.id, title: '负责人委派' });
    for (const [token, box] of [[owner, 'sent'], [admin.token, 'inbox']]) {
      for (const filter of ['', '?box=inbox', '?box=sent']) {
        const ids = !filter || filter === '?box=' + box ? [own.id] : [];
        const page = await f.call('member-tasks' + filter, 200, token);
        expect(page.items.map((row: { id: string }) => row.id)).toEqual(ids);
        expect(page.total).toBe(ids.length);
      }
      await f.call(unrelated.path, 404, token);
      await f.call(unrelated.path + '/accept', 404, token, unrelated.review);
    }
    expect(await f.call('member-tasks/' + own.id + '/claim', 200, admin.token, { revision: own.revision }))
      .toMatchObject({ id: own.id, status: 'working' });
    expect(await f.call(unrelated.path, 200, issuer.token)).toMatchObject({ status: 'submitted', receipt: null });
  } finally { await f.close(); }
});

test('a stale review tab cannot accept the returned draft or its replacement', async () => {
  const f = await fixture();
  try {
    const issuer = await f.member('issuer'), worker = await f.member('worker');
    await f.authorize();
    const { path, review } = await submitForReview(f, issuer.token, worker);
    const tab = await f.call(path, 200, issuer.token);
    const stale = { revision: tab.revision, delivery_version: tab.delivery_version };
    const reason = '补充计算依据';
    const returned = await f.call(path + '/return', 200, issuer.token, { ...review, reason });
    await f.call(path + '/accept', 409, issuer.token, stale);
    expect(await f.call(path, 200, issuer.token)).toEqual(returned);

    const next = await f.call(path + '/deliver', 200, worker.token, { revision: returned.revision, content: '修订稿' });
    await f.call(path + '/accept', 409, issuer.token, stale);
    await f.call(path + '/accept', 409, issuer.token, { ...stale, delivery_version: next.delivery_version });
    await f.call(path + '/accept', 409, issuer.token, { ...stale, revision: next.revision });
    expect(await f.call(path, 200, issuer.token)).toMatchObject({ status: 'submitted', revision: next.revision, receipt: null,
      deliveries: [{ version: 1, return_reason: reason }, { version: 2, content: '修订稿', return_reason: null }] });
  } finally { await f.close(); }
});

test('concurrent acceptance and return commit exactly one review decision', async () => {
  const f = await fixture();
  try {
    const issuer = await f.member('issuer'), worker = await f.member('worker');
    const reason = '补充计算依据';
    await f.authorize();
    for (const order of [['accept', 'return'], ['return', 'accept']] as const) {
      const { taskId, path, review } = await submitForReview(f, issuer.token, worker);
      const decisions = await Promise.all(order.map(async action => ({
        action, response: await f.request(path + '/' + action, issuer.token, action === 'return' ? { ...review, reason } : review),
      })));
      expect(decisions.map(d => d.response.status).sort()).toEqual([200, 409]);
      const winner = decisions.find(d => d.response.status === 200)!;
      const accepted = winner.action === 'accept';
      const final = await f.call(path, 200, issuer.token);
      expect(final).toEqual(await winner.response.json());
      expect(final).toMatchObject({ status: accepted ? 'accepted' : 'working', revision: review.revision + 1,
        delivery_version: review.delivery_version });
      const receipts = f.tenantDb().all('SELECT version,accepted_by FROM member_task_receipts WHERE task_id=?', [taskId]);
      const receipt = { version: review.delivery_version, accepted_by: issuer.id };
      if (accepted) expect(final.receipt).toMatchObject(receipt);
      else expect(final.receipt).toBeNull();
      expect(receipts).toEqual(accepted ? [receipt] : []);
      expect(final.deliveries[0].return_reason).toBe(accepted ? null : reason);
      expect(f.tenantDb().all(`SELECT action FROM audit WHERE target=?
        AND action IN ('member_task.accept','member_task.return')`, [taskId]))
        .toEqual([{ action: 'member_task.' + winner.action }]);
    }
  } finally { await f.close(); }
});
