import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPresence } from '../src/presence';
import { seedTenant } from '../src/seed';
import { createServer } from '../src/server';
import { reviewBundles } from './member-bundle-fixture';
import { seedWorkMember } from './member-work-fixture';

test('member work preserves the exact reviewed revision across failed writes, restart and concurrent retries', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'onex-member-work-'));
  const opts = { dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 3, heartbeatMs: 15000,
    codeSecret: crypto.randomUUID(), commit: 'member-work-test' };
  const start = () => createServer({ ...opts, presence: new MemoryPresence() });
  let app: Awaited<ReturnType<typeof start>> | undefined;
  async function call(path: string, status: number, token?: string, body?: object, key: string = crypto.randomUUID()) {
    const headers = new Headers({ 'Content-Type': 'application/json', 'Idempotency-Key': key });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    const response = await fetch(new URL('/v1/' + path, app!.server.url), {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
    });
    const result = await response.json() as any;
    expect(response.status, path + ' ' + JSON.stringify(result.error)).toBe(status);
    return result;
  }
  try {
    app = await start();
    const { tenantId } = await seedTenant(app.store, { target: 'owner@work.test' });
    const other = await seedTenant(app.store, { target: 'other-owner@work.test' });
    async function member(username: string, tenant = tenantId) {
      const account = await seedWorkMember(app!.store, tenant, username);
      const { token } = await call('auth/password-login', 200, undefined, {
        tenant, username, password: account.password, kind: 'web',
      });
      return { id: account.id, token: token as string };
    }
    const issuer = await member('issuer'), worker = await member('worker');
    const observer = await member('observer'), foreign = await member('foreign', other.tenantId);
    const base = 'member-tasks';
    const initial = { assignee_id: worker.id, title: '成本复核', description: '请提交计算过程' };
    await call(base, 401);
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
    const url = new URL('/v1/' + bundlePath, app.server.url);
    const headers = { Authorization: 'Bearer ' + issuer.token };
    expect((await fetch(url, { method: 'HEAD', headers })).status).toBe(200);
    await call(path + '/accept', 409, issuer.token, sign);
    const downloaded = await fetch(url, { headers });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(bundle.bytes)).toBe(true);
    await call(path + '/accept', 409, issuer.token, { ...sign, bundle_sha256: '0'.repeat(64) });
    await call(path + '/accept', 409, issuer.token, { ...sign, delivery_version: 1 });
    await call(path + '/accept', 403, worker.token, sign);
    const tenantDb = () => app!.store.tenant(tenantId);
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
    await app.close();
    app = await start();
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
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
