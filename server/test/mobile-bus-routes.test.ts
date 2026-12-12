import { test, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { randomToken, hash, iso } from '../src/credentials';
import { ensureUser, seedTenant } from '../src/seed';
import { busV1Routes } from '../src/bus-v1-routes';
import { eventItems, ingestEvents } from '../src/ingest';
import { observationRoutes } from '../src/observe';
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
    observationRoutes(app, store, () => now, 'mobile-bus-secret');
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

    const member = randomToken();
    const otherUser = await store.system.write(sql => ensureUser(sql, { kind: 'email', value: 'other-mobile@example.test' }, now));
    await store.system.write(sql => sql.run(
      `INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES (?,?,?,'web',?)`,
      [hash(member), otherUser.id, tenantId, iso(now + 86_400_000)]));
    await db.write(sql => sql.run("INSERT INTO members(user_id,role,status) VALUES(?,'member','active')", [otherUser.id]));
    const otherDeviceToken = randomToken();
    await db.write(sql => sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
      VALUES ('dev_other_mobile',?,'other','darwin','arm64','key',?,?,'active')`,
      [otherUser.id, hash(otherDeviceToken), iso(now + 86_400_000)]));
    const stop = await request(`/v1/edge/sessions/${sessionId}/stop`, browser, undefined, 'POST', 'stop-1');
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({ id: sessionId, status: 'stop_requested', stop_requested_at: iso(now), ended_at: null,
      end_reason: null, end_outcome: null, already_ended: false, revision: 2 });
    expect(db.get<{ ended_at: string | null; stop_requested_at: string | null; revision: number }>(
      'SELECT ended_at,stop_requested_at,revision FROM agent_sessions WHERE id=?', [sessionId]))
      .toEqual({ ended_at: null, stop_requested_at: iso(now), revision: 2 });
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE action='session.stop' AND target=?", [sessionId])?.n).toBe(1);
    const oldServerRetry = await request(`/v1/edge/sessions/${sessionId}/stop`, browser, undefined, 'POST', 'stop-1');
    expect(oldServerRetry.status).toBe(200);
    expect(await oldServerRetry.json()).toMatchObject({ status: 'stop_requested', ended_at: null, revision: 2 });
    const changedReplay = await request(`/v1/edge/sessions/${sessionId}/stop`, browser, undefined, 'POST', 'stop-1');
    expect(changedReplay.status).toBe(200);
    const invalidAlias = await request(`/v1/edge/sessions/${sessionId}/status`, browser, { status: 'stop_requested' }, 'PUT', 'stop-1');
    expect(invalidAlias.status).toBe(422);
    const unauthorized = await request(`/v1/edge/sessions/${sessionId}/stop`, member, undefined, 'POST');
    expect(unauthorized.status).toBe(404);
    const wrongDevice = await request(`/v1/edge/sessions/${sessionId}/stop`, otherDeviceToken, undefined, 'POST');
    expect(wrongDevice.status).toBe(404);
    const repeatedRequest = await request(`/v1/edge/sessions/${sessionId}/stop`, device, undefined, 'POST', 'stop-2');
    expect(repeatedRequest.status).toBe(200);
    expect(await repeatedRequest.json()).toMatchObject({ status: 'stop_requested', ended_at: null, revision: 2 });
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE action='session.stop' AND target=?", [sessionId])?.n).toBe(1);

    const list = await (await request('/v1/observe/sessions?status=stop_requested', browser)).json() as { items: { id: string; status: string }[] };
    expect(list.items.find(item => item.id === sessionId)).toMatchObject({ id: sessionId, status: 'stop_requested', ended_at: null });
    const activeList = await (await request('/v1/observe/sessions?status=active', browser)).json() as { items: { id: string }[] };
    expect(activeList.items.some(item => item.id === sessionId)).toBe(false);

    const ingest = (seq: number, kind: string, reason?: string) => ingestEvents(store, tenantId, deviceId, userId, now, () => true,
      eventItems([{ seq, session_id: sessionId, kind, at: iso(now + seq * 1000), payload: reason === undefined ? {} : { reason } }]), () => {});
    await ingest(1, 'session_start');
    await ingest(2, 'session_end', 'unknown');
    const lifecycle = () => db.get('SELECT ended_at,stop_requested_at,end_reason,end_outcome,ended_seq,revision FROM agent_sessions WHERE id=?', [sessionId]);
    expect(lifecycle()).toMatchObject({ ended_at: null, stop_requested_at: iso(now), ended_seq: null });
    await ingest(3, 'session_end', 'exit_code:17');
    const terminal = lifecycle();
    expect(terminal).toMatchObject({ ended_at: iso(now + 3000), stop_requested_at: iso(now), end_reason: 'exit_code:17', end_outcome: 'failed', ended_seq: 3 });
    expect(await ingest(3, 'session_end', 'exit_code:17')).toBe(3);
    expect(lifecycle()).toEqual(terminal);
    expect(db.get("SELECT count(*) AS n FROM session_events WHERE session_id=? AND kind='session_end'", [sessionId])).toEqual({ n: 2 });
    const terminalResponse = await request(`/v1/edge/sessions/${sessionId}/stop`, browser, undefined, 'POST', 'stop-terminal');
    expect(await terminalResponse.json()).toMatchObject({ status: 'failed', ended_at: iso(now + 3000), end_outcome: 'failed', already_ended: true });
    const acceptanceReplay = await request(`/v1/edge/sessions/${sessionId}/stop`, browser, undefined, 'POST', 'stop-1');
    expect(await acceptanceReplay.json()).toMatchObject({ status: 'stop_requested', ended_at: null, revision: 2 });

    await db.write(sql => sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,stop_requested_at,revision)
      VALUES ('session-daemon-restart',?,?, 'codex','test',?,?,4)`, [deviceId, userId, iso(now), iso(now),]));
    const daemonEnd = (seq: number, id: string, reason: string) => ingestEvents(store, tenantId, deviceId, userId, now, () => true,
      eventItems([{ seq, session_id: id, kind: 'session_end', at: iso(now + seq * 1000), payload: { reason } }]), () => {});
    await daemonEnd(4, 'session-daemon-restart', 'daemon_restart');
    expect(db.get('SELECT ended_at,stop_requested_at,end_reason,end_outcome,termination_unverified_seq,ended_seq FROM agent_sessions WHERE id=?',
      ['session-daemon-restart'])).toEqual({ ended_at: null, stop_requested_at: iso(now), end_reason: null, end_outcome: null,
      termination_unverified_seq: 4, ended_seq: null });
    const disconnectList = await (await request('/v1/observe/sessions?status=disconnect_pending_verification', browser)).json() as { items: { id: string; status: string }[] };
    expect(disconnectList.items.find(item => item.id === 'session-daemon-restart')).toMatchObject({ id: 'session-daemon-restart', status: 'disconnect_pending_verification' });
    await daemonEnd(5, 'session-daemon-restart', 'desktop_process_exited');
    expect(db.get('SELECT ended_at,end_outcome,end_reason,termination_unverified_seq,ended_seq FROM agent_sessions WHERE id=?',
      ['session-daemon-restart'])).toEqual({ ended_at: iso(now + 5000), end_outcome: null,
      end_reason: 'desktop_process_exited', termination_unverified_seq: null, ended_seq: 5 });
    await daemonEnd(6, 'session-daemon-restart', 'daemon_restart');
    expect(db.get('SELECT ended_at,end_outcome,end_reason,termination_unverified_seq,ended_seq FROM agent_sessions WHERE id=?', ['session-daemon-restart']))
      .toEqual({ ended_at: iso(now + 5000), end_outcome: null, end_reason: 'desktop_process_exited', termination_unverified_seq: null, ended_seq: 5 });
    const disconnectedSession = 'session-disconnected';
    await db.write(sql => sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,stop_requested_at,revision)
      VALUES (?,?,?,'codex','test',?,?,3)`, [disconnectedSession, deviceId, userId, iso(now), iso(now)]));
    await daemonEnd(7, disconnectedSession, 'daemon_restart');
    expect(db.get('SELECT ended_at,end_reason,end_outcome,termination_unverified_seq,ended_seq FROM agent_sessions WHERE id=?', [disconnectedSession]))
      .toEqual({ ended_at: null, end_reason: null, end_outcome: null, termination_unverified_seq: 7, ended_seq: null });
    await daemonEnd(8, disconnectedSession, 'exited');
    expect(db.get('SELECT ended_at,end_reason,end_outcome,termination_unverified_seq,ended_seq FROM agent_sessions WHERE id=?', [disconnectedSession]))
      .toEqual({ ended_at: iso(now + 8000), end_reason: 'exited', end_outcome: 'completed', termination_unverified_seq: null, ended_seq: 8 });

    expect(await ingest(10, 'session_resume')).toBe(8);
    expect(await ingest(9, 'session_end', 'exited')).toBe(10);
    expect(lifecycle()).toMatchObject({ ended_at: null, stop_requested_at: null, end_reason: null, end_outcome: null });
    expect(await ingest(11, 'session_end', 'exited')).toBe(11);
    expect(lifecycle()).toMatchObject({ ended_at: iso(now + 11_000), end_outcome: 'completed' });

    const natural = 'session-natural';
    await db.write(sql => sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,started_seq,revision)
      VALUES (?,?,?,'codex','test',?,11,1)`, [natural, deviceId, userId, iso(now)]));
    await daemonEnd(12, natural, 'exited');
    expect(db.get('SELECT ended_at,end_reason,end_outcome FROM agent_sessions WHERE id=?', [natural]))
      .toEqual({ ended_at: iso(now + 12_000), end_reason: 'exited', end_outcome: 'completed' });
    const successTerminal = await request(`/v1/edge/sessions/${natural}/stop`, browser, undefined, 'POST', 'stop-natural');
    expect(await successTerminal.json()).toMatchObject({ status: 'completed', end_outcome: 'completed', already_ended: true });

    const alias = await request(`/v1/edge/sessions/${secondSessionId}/status`, device, { status: 'ended' }, 'PUT', 'stop-alias');
    expect(alias.status).toBe(200);
    expect(await alias.json()).toMatchObject({ status: 'stop_requested', ended_at: null, already_ended: false, revision: 2 });
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE action='session.stop' AND target=?", [sessionId])?.n).toBe(1);
    expect(db.get('SELECT ended_at,stop_requested_at,revision FROM agent_sessions WHERE id=?', [secondSessionId]))
      .toEqual({ ended_at: null, stop_requested_at: iso(now), revision: 2 });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
