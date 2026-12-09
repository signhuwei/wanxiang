import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ApiError } from '../src/api';
import { day, hash, iso, randomToken } from '../src/credentials';
import { eventItems, ingestEvents } from '../src/ingest';
import { observationRoutes } from '../src/observe';
import { ensureUser, seedTenant } from '../src/seed';
import { Store } from '../src/store';

const alpha = 'wsp_' + 'a'.repeat(32), beta = 'wsp_' + 'b'.repeat(32);
const otherDevice = 'wsp_' + 'c'.repeat(32), privateSpace = 'wsp_' + 'd'.repeat(32);
const at = Date.parse('2026-12-01T00:00:00Z');
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'onex-observe-workspaces-'));
  const store = new Store(dir, 4);
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { userId: owner, tenantId } = await seedTenant(store, { target: 'owner@observe.test', now: at });
  const otherTenant = await seedTenant(store, { target: 'owner@observe.test', now: at });
  const tokens = { owner: randomToken(), member: randomToken(), group: randomToken(), otherTenant: randomToken() };
  const deviceTokens = { dev: randomToken(), laptop: randomToken(), private: randomToken() };
  const member = await store.system.write(sql => {
    const person = ensureUser(sql, { kind: 'email', value: 'member@observe.test' }, at).id;
    const admin = ensureUser(sql, { kind: 'email', value: 'group@observe.test' }, at).id;
    for (const [token, user, tenant] of [[tokens.owner, owner, tenantId], [tokens.member, person, tenantId],
      [tokens.group, admin, tenantId], [tokens.otherTenant, owner, otherTenant.tenantId]]) {
      sql.run("INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES (?,?,?,'web',?)",
        [hash(token), user, tenant, iso(at + day)]);
    }
    return { person, admin };
  });
  const db = store.tenant(tenantId);
  await db.write(sql => {
    sql.run("INSERT INTO groups(id,name,parent_id) VALUES ('root','Root',NULL),('child','Child','root')");
    sql.run("INSERT INTO members(user_id,role,status,group_id) VALUES (?,'member','active','child'),(?,'group_admin','active','root')", [member.person, member.admin]);
    for (const [device, user] of [['dev', member.person], ['laptop', member.person], ['private', owner]] as const) {
      sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES (?,?,'Test','darwin','arm64','test',?,?,'active')`, [device, user, hash(deviceTokens[device]), iso(at + day)]);
    }
    for (const [id, device, user, name] of [[alpha, 'dev', member.person, 'Alpha'], [beta, 'dev', member.person, null],
      [otherDevice, 'laptop', member.person, 'Alpha'], [privateSpace, 'private', owner, 'Private']]) {
      sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name) VALUES (?,?,?,?)', [id, device, user, name]);
    }
    for (const [id, agent, workspace, device, user, minute, ended] of [
      ['coder', 'codex', alpha, 'dev', member.person, 0, false],
      ['kimi', 'kimi-code', alpha, 'dev', member.person, 1, true],
      ['lost', 'codex', null, 'dev', member.person, 2, false],
      ['laptop', 'codex', otherDevice, 'laptop', member.person, 3, true],
      ['secret', 'codex', privateSpace, 'private', owner, 4, false],
      ['unknown', 'codex', null, 'private', owner, 5, false],
    ] as const) {
      sql.run(`INSERT INTO agent_sessions(id,agent,agent_version,workspace_id,device_id,user_id,started_at,ended_at,last_event_at)
        VALUES (?,?,'test',?,?,?,?,?,?)`, [id, agent, workspace, device, user, iso(at + minute * 60000),
        ended ? iso(at + day) : null, id === 'coder' ? iso(at + day) : null]);
    }
    sql.run(`INSERT INTO session_events(device_id,seq,session_id,kind,at,payload_json) VALUES
      ('dev',1,'lost','user_message',?,'{"content":"one"}'),('dev',2,'lost','tool_call',?,'{"cwd":"subdir"}')`, [iso(at),iso(at + 1)]);
    sql.run("INSERT INTO ingest_cursors(device_id,ack_seq) VALUES ('dev',3)");
    sql.run("UPDATE agent_sessions SET event_count=2 WHERE id='lost'");
    sql.run(`INSERT INTO usage(device_id,seq,request_id,session_id,model_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
      cost_milli,status,at,complete,settlement_status) VALUES ('dev',3,'request','lost','model',3,2,0,0,13,'ok',?,1,'pending')`, [iso(at)]);
  });
  const app = new Hono();
  app.onError((error, c) => { if (error instanceof ApiError) return c.json(error.body(), error.status); throw error; });
  const observe = observationRoutes(app, store, () => at, 'test-secret');
  cleanup.push(observe.close);
  const credentials = { ...tokens, device: deviceTokens.dev };
  const request = (path: string, who: keyof typeof credentials = 'member', body?: object, key?: string) =>
    app.request('/v1/observe/' + path, { method: body ? 'PUT' : 'GET',
      headers: { Authorization: 'Bearer ' + credentials[who], ...(key && { 'Idempotency-Key': key }) },
      body: body && JSON.stringify(body) });
  const page = async (path: string, who: keyof typeof credentials = 'member') => {
    const response = await request(path, who);
    expect(response.status).toBe(200);
    return await response.json() as { items: {id: string; actions: string[]; [key: string]: unknown}[];
      total: number; next_cursor: string | null };
  };
  return { db, store, member: member.person, owner, request, page, observe, tenantId };
}

test('Space session JSON includes space_id, coarse status and last_active_at', async () => {
  const { db, page, member } = await fixture();
  const space = 'spc_' + 'A'.repeat(26);
  await db.write(sql => {
    sql.run('INSERT INTO spaces(id,name,owner_id,created_at) VALUES (?,?,?,?)', [space, 'Space', member, iso(at)]);
    sql.run('UPDATE agent_sessions SET space_id=? WHERE id IN (?,?)', [space, 'coder', 'kimi']);
  });
  for (const credential of ['member', 'device'] as const) {
    const { total, items } = await page('sessions?space_id=' + space, credential);
    expect(total).toBe(2);
    expect(items.map(({ id, space_id, status, last_active_at }) => ({ id, space_id, status, last_active_at }))).toEqual([
      { id: 'kimi', space_id: space, status: 'ended', last_active_at: iso(at + 60_000) },
      { id: 'coder', space_id: space, status: 'active', last_active_at: iso(at + day) },
    ]);
  }
});

test('workspace pages group only matching visible sessions and agree with the legacy session list', async () => {
  const { member, page, request } = await fixture();
  const visible = await page('workspaces');
  expect(visible).toMatchObject({ total: 3, items: [
    { id: alpha, display_name: 'Alpha', device_id: 'dev', session_count: 2, last_active_at: iso(at + day), actions: ['read'] },
    { id: otherDevice, display_name: 'Alpha', device_id: 'laptop', session_count: 1 },
    { id: 'unassigned', display_name: '未关联工作空间', device_id: null, session_count: 1, last_active_at: iso(at + 120000) },
  ] });
  expect(await page('workspaces', 'group')).toEqual(visible);
  expect(await page('workspaces?workspace_id=unassigned', 'owner')).toMatchObject({ items: [{ session_count: 2 }] });
  expect(await page('workspaces', 'otherTenant')).toMatchObject({ total: 0 });
  expect(await page('workspaces?workspace_id=' + privateSpace)).toMatchObject({ items: [] });
  const first = await page('workspaces?limit=1');
  expect(await page('workspaces?limit=1&cursor=' + first.next_cursor)).toMatchObject({ total: 3, items: [{ id: otherDevice }] });
  const filter = '?device_id=dev&agent=codex&status=active&user_id=' + member +
    '&started_from=2026-12-01T00:00:00Z&started_to=2026-12-01T00:02:00Z';
  expect(await page('workspaces' + filter)).toMatchObject({ total: 1, items: [{ id: alpha, session_count: 1 }] });
  expect(await page('sessions' + filter)).toMatchObject({ total: 1, items: [{ id: 'coder', workspace_id: alpha }] });
  expect(await page('sessions?status=ended&workspace_id=' + alpha)).toMatchObject({ total: 1, items: [{ id: 'kimi' }] });
  expect(await page('sessions?workspace_id=unassigned&q=lost')).toMatchObject({ total: 1, items: [{ id: 'lost', workspace_id: 'unassigned' }] });
  for (const path of ['sessions', 'workspaces']) {
    for (const query of ['status=idle','agent=bad','workspace_id=invalid','started_from=2026-02-31T00:00:00Z',
      'started_to=2026-12-01T01:00:00%2B01:00','started_from=2026-12-02T00:00:00Z&started_to=2026-12-01T00:00:00Z']) {
      expect((await request(path + '?' + query)).status).toBe(422);
    }
  }
});

test('only the owner of a session may move it to an existing same-device workspace; retries preserve history', async () => {
  const { db, store, owner, member, page, request, observe, tenantId } = await fixture();
  const path = 'sessions/lost/workspace';
  const move = { workspace_id: beta, revision: 1 };
  const [session] = (await page('sessions?workspace_id=unassigned')).items;
  expect(session.actions).toContain('reassign_workspace');
  expect((await page('sessions?q=laptop')).items[0].actions).not.toContain('reassign_workspace');
  expect((await page('sessions?q=lost', 'owner')).items[0].actions).not.toContain('reassign_workspace');
  expect((await page(path + '-options')).items).toEqual([
    { id: alpha, display_name: 'Alpha', device_id: 'dev', actions: ['read'] },
    { id: beta, display_name: '工作空间 bbbbbbbb', device_id: 'dev', actions: ['read'] },
  ]);
  for (const actor of ['owner', 'group', 'otherTenant'] as const) {
    expect((await request(path, actor, move, 'unauthorized')).status).toBe(404);
    expect((await request(path + '-options', actor)).status).toBe(404);
  }
  for (const target of [otherDevice, privateSpace, 'wsp_' + '0'.repeat(32)]) {
    expect((await request(path, 'member', { ...move, workspace_id: target }, 'forbidden')).status).toBe(404);
  }
  expect((await request(path, 'member', { ...move, workspace_id: 'unassigned' }, 'bad')).status).toBe(422);
  expect((await request(path, 'member', move)).status).toBe(422);
  const events = await page('sessions/lost/events');
  const reader = (await request('stream')).body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('connected');
    // Queue an invisible change before the real one. The member must receive only their own.
    observe.publish(tenantId, [{ type: 'workspace', user_id: owner, session_id: 'secret', previous_workspace_id: 'unassigned', workspace_id: privateSpace }]);
    const success = { id: 'lost', workspace_id: beta, revision: 2 };
    const concurrent = await Promise.all([request(path, 'member', move, 'move'), request(path, 'member', move, 'move')]);
    for (const response of concurrent) expect(await response.json()).toEqual(success);
    const notification = new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(notification.slice(6))).toEqual({ type: 'workspace', user_id: member,
      session_id: 'lost', previous_workspace_id: 'unassigned', workspace_id: beta });
    expect((await request(path, 'member', { ...move, workspace_id: alpha }, 'move')).status).toBe(409);
    expect((await request(path, 'member', { ...move, workspace_id: alpha }, 'stale')).status).toBe(409);
    expect(await (await request(path, 'member', { workspace_id: beta, revision: 2 }, 'noop')).json()).toEqual(success);
    expect(await page('sessions?q=lost')).toMatchObject({ items: [{ ...session, workspace_id: beta, revision: 2, cost_milli: 13, turn_count: 1 }] });
    observe.publish(tenantId, [{ type: 'cursor', user_id: member, seq: 3 }]);
    expect(JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))).toEqual({ type: 'cursor', user_id: member, seq: 3 });
    expect(await page('sessions/lost/events')).toEqual(events);
    expect((await page(path + '-options')).items.map(row => row.id)).toEqual([alpha]);
    expect(db.get("SELECT workspace_source FROM agent_sessions WHERE id='lost'")).toEqual({ workspace_source: 'manual' });
    expect(db.all("SELECT actor,target,detail_json FROM audit WHERE action='session.workspace.reassign'")).toEqual([
      { actor: member, target: 'lost', detail_json: JSON.stringify({ previous_workspace_id: 'unassigned', workspace_id: beta, previous_revision: 1, revision: 2 }) },
    ]);
    expect(db.get("SELECT count(*) AS n FROM audit WHERE action='observe.events.read'")).toEqual({ n: 2 });
    expect((await request(path, 'member', { workspace_id: alpha, revision: 2 }, 'correct')).status).toBe(200);
    expect(await (await request(path, 'member', move, 'move')).json()).toEqual(success);
    expect(await page('sessions?q=lost')).toMatchObject({ items: [{ workspace_id: alpha, revision: 3 }] });
    expect(await page('workspaces?workspace_id=unassigned&user_id=' + owner, 'owner')).toMatchObject({ total: 1 });

    const resume = { seq: 4, session_id: 'lost', kind: 'session_resume', at: iso(at + day),
      payload: { workspace: { root_hash: 'e'.repeat(64), name: 'Another directory' } } };
    await ingestEvents(store, tenantId, 'dev', member, at, () => true, eventItems([resume]), observe.publish);
    expect(await page('sessions?q=lost')).toMatchObject({ items: [{ workspace_id: alpha, revision: 4, event_count: 3, cost_milli: 13 }] });
    const competing = await Promise.all(['first', 'second'].map(key => request(path, 'member', { workspace_id: beta, revision: 4 }, key)));
    expect(competing.map(response => response.status).sort()).toEqual([200, 409]);
  } finally { await reader.cancel(); }
});
