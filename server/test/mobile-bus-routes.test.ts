import { test, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { randomToken, hash, iso } from '../src/credentials';
import { seedTenant } from '../src/seed';
import { busV1Routes } from '../src/bus-v1-routes';
import { Store } from '../src/store';

test('mobile approval decision is idempotent and session stop is repeat-safe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'onex-mobile-bus-'));
  const store = new Store(dir, 2);
  const now = Date.parse('2026-12-10T00:00:00.000Z');
  try {
    const { tenantId, userId } = await seedTenant(store, { target: 'mobile-bus@example.test', now });
    const db = store.tenant(tenantId);
    const browser = randomToken();
    const device = randomToken();
    const deviceId = 'dev_mobile';
    const sessionId = 'session-mobile';
    const secondSessionId = 'session-mobile-2';
    await store.system.write(sql => sql.run(
      `INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES (?,?,?,'web',?)`,
      [hash(browser), userId, tenantId, iso(now + 86_400_000)]));
    await db.write(sql => {
      sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES (?,?,?,'darwin','arm64','key',?,?,'active')`,
        [deviceId, userId, 'mobile', hash(device), iso(now + 86_400_000)]);
      sql.run(`INSERT INTO approvals(id,install_id,instance_id,native_request_id,generation,request_revision,created_at)
        VALUES ('apr_mobile',?,'instance','native',1,1,?)`, [deviceId, iso(now)]);
      sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,revision)
        VALUES (?,?,?,'codex','test',?,1),(?,?,?,'codex','test',?,1)`,
        [sessionId, deviceId, userId, iso(now), secondSessionId, deviceId, userId, iso(now)]);
    });

    const app = new Hono();
    app.onError((error, c) => {
      const e = error as { status?: number; body?: () => unknown };
      if (typeof e.status === 'number' && typeof e.body === 'function') return c.json(e.body(), e.status as never);
      throw error;
    });
    busV1Routes(app, store, { codeSecret: 'mobile-bus-secret', now: () => now, dataDir: dir });
    const request = (path: string, token: string, body?: object, method = body ? 'POST' : 'GET', key?: string) => app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

    const first = await request('/v1/approvals/apr_mobile/decision', browser, { decision: 'approved', note: 'allow it' }, 'POST', 'approval-1');
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ id: 'apr_mobile', decision: 'approved', note: 'allow it', already_decided: false });
    const replay = await request('/v1/approvals/apr_mobile/decision', browser, { decision: 'approved', note: 'allow it' }, 'POST', 'approval-1');
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ decision: 'approved', already_decided: false });
    const sameDecision = await request('/v1/approvals/apr_mobile/decision', browser, { decision: 'approved' });
    expect(sameDecision.status).toBe(200);
    expect(await sameDecision.json()).toMatchObject({ decision: 'approved', already_decided: true });
    const changedDecision = await request('/v1/approvals/apr_mobile/decision', browser, { decision: 'rejected' });
    expect(changedDecision.status).toBe(409);
    expect(await changedDecision.json()).toMatchObject({ code: 'conflict', detail: { reason: 'already_decided', decision: 'approved' } });
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE action='approval.decide' AND target='apr_mobile'")?.n).toBe(1);

    const stop = await request(`/v1/edge/sessions/${sessionId}/stop`, browser, undefined, 'POST');
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({ id: sessionId, status: 'ended', already_ended: false, revision: 2 });
    const stopAgain = await request(`/v1/edge/sessions/${sessionId}/status`, device, { status: 'ended' }, 'PUT', 'stop-2');
    expect(stopAgain.status).toBe(200);
    expect(await stopAgain.json()).toMatchObject({ id: sessionId, status: 'ended', already_ended: true, revision: 2 });
    const stopSecond = await request(`/v1/edge/sessions/${secondSessionId}/status`, device, { status: 'ended' }, 'PUT', 'stop-3');
    expect(stopSecond.status).toBe(200);
    const stoppedSecond = await stopSecond.json() as { status: string };
    expect(stoppedSecond.status).toBe('ended');
    expect(db.get<{ ended_at: string | null; revision: number }>('SELECT ended_at,revision FROM agent_sessions WHERE id=?', [secondSessionId])).toMatchObject({ revision: 2 });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
