import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { lntnWorkflowTool, lntnWorkflowArtifact } from '../src/lntn/tooth';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('a managed session lists, reads and messages sessions without claiming a run is done', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('owner', f.tenantId);
    const stranger = await f.member('stranger', f.tenantId);
    const outsider = await f.member('outsider', f.tenantId);
    const { platformToken } = await f.enable();
    const p = cavePublisher(f.url, f.tenantId, platformToken);
    const skill = await p.publish(lntnWorkflowTool, lntnWorkflowArtifact);
    await p.sign([skill.id], ['codex']);
    const device = await f.call('devices', 201, owner.token, { name: 'host', os: 'darwin', arch: 'arm64' });
    const edge = connectDeviceSocket(f.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', device.device_token);
    try {
      await edge.hello({ os: 'darwin', arch: 'arm64' });
      const start = async (session: string, seq: number) => {
        edge.send({ type: 'events', id: randomUUID(), batch: [{ seq, session_id: session, kind: 'session_start',
          at: new Date().toISOString(), payload: { agent: 'codex', workspace: { root_hash: 'd'.repeat(64), name: 'project' } } }] });
        expect(await edge.nextOf('events_ack')).toMatchObject({ ack_seq: seq });
      };
      const caller = randomUUID(), other = randomUUID(), ended = randomUUID();
      await start(caller, 1);
      await start(other, 2);
      await start(ended, 3);
      edge.send({ type: 'events', id: randomUUID(), batch: [{ seq: 4, session_id: ended, kind: 'session_end',
        at: new Date().toISOString(), payload: {} }] });
      expect(await edge.nextOf('events_ack')).toMatchObject({ ack_seq: 4 });

      await f.store.tenant(f.tenantId).write(sql => {
        sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at,source_session_id,source_seq,excerpt)
          VALUES('cav_session_messages',?,'Session messages','discussion',1,?,?,?,?,?)`,
          [owner.id, new Date().toISOString(), new Date().toISOString(), other, 1, 'session messages']);
        sql.run(`INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES
          ('cav_session_messages',?,'creator',?,?),('cav_session_messages',?,'member',?,?)`,
          [owner.id, new Date().toISOString(), new Date().toISOString(), stranger.id,
            new Date().toISOString(), new Date().toISOString()]);
      });
      const query = `session_id=${caller}&release_id=${skill.id}`;
      const read = (id: string, token = device.device_token, release = skill.id) =>
        f.call(`edge/sessions/${id}?session_id=${caller}&release_id=${release}`, 200, token);
      const act = (path: string, status: number, body: object, token = device.device_token) =>
        f.call('edge/sessions' + path, status, token, body);
      const web = (path: string, status: number, token: string, body?: object, key?: string | null) =>
        f.call(path, status, token, body, key);
      const list = await f.call(`edge/sessions?${query}`, 200, device.device_token);
      expect(list.items.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining([caller, other, ended]));
      const states = Object.fromEntries(list.items.map((item: { id: string; state: string }) => [item.id, item.state]));
      expect(states).toMatchObject({ [caller]: 'running', [other]: 'running', [ended]: 'ended' });
      expect(list.items.find((item: { id: string }) => item.id === other).actions).toEqual(['read', 'message']);

      // A running session reports that it is still running and has no answer.
      const running = await read(other);
      expect(running).toMatchObject({ id: other, state: 'running', answer: null, turns: [], messages: [] });
      expect((await read(ended)).state).toBe('ended');

      // The message lands in the other session's inbox and stays unread until that session reads it.
      const sent = await act(`/${other}/messages`, 201, { session_id: caller, release_id: skill.id,
        content: '发布说明整理到哪一步了？' });
      expect(sent).toMatchObject({ target: { session_id: other, state: 'running' },
        message: { to_session: other, content: '发布说明整理到哪一步了？', mentions: [] } });
      expect((await read(other)).messages[0]).toMatchObject({ id: sent.message.id, read_at: null });
      expect((await read(other)).messages[0].read_at).toBeNull();
      const selfRead = await f.call(`edge/sessions/${other}?session_id=${other}&release_id=${skill.id}`, 200, device.device_token);
      expect(selfRead.messages[0].read_at).not.toBeNull();

      // Reading someone else's session never settles that session's inbox.
      const second = await act(`/${other}/messages`, 201, { session_id: caller, release_id: skill.id, content: '还在跑吗？' });
      expect((await read(other)).messages.find((m: { id: string }) => m.id === second.message.id).read_at).toBeNull();

      // @mention names sessions the caller can see.
      const mentioned = await act(`/${other}/messages`, 201, { session_id: caller, release_id: skill.id,
        content: '同步给这个会话', mentions: [ended] });
      expect(mentioned.message.mentions).toEqual([ended]);

      // Web Bearer can page the owner inbox, and an active cave member can read it.
      const webOwnerMessages = await web(`sessions/${other}/messages?limit=1`, 200, owner.token, undefined, null);
      expect(webOwnerMessages.items).toHaveLength(1);
      expect(webOwnerMessages.items[0]).toMatchObject({ id: mentioned.message.id, mentions: [ended] });
      const webMemberMessages = await web(`sessions/${other}/messages`, 200, stranger.token, undefined, null);
      expect(webMemberMessages.items).toHaveLength(3);
      const nextPage = await web(`sessions/${other}/messages?limit=1&cursor=${webOwnerMessages.next_cursor}`,
        200, owner.token, undefined, null);
      expect(nextPage.items).toHaveLength(1);
      expect(nextPage.items[0].id).not.toBe(webOwnerMessages.items[0].id);
      await web(`sessions/${other}/messages`, 404, outsider.token, undefined, null);
      const key = 'web-session-message';
      await web(`sessions/${other}/messages`, 422, owner.token, { content: 'missing key' }, null);
      const webSent = await web(`sessions/${other}/messages`, 201, owner.token,
        { content: '来自网页的消息', mentions: [] }, key);
      const webReplay = await web(`sessions/${other}/messages`, 201, owner.token,
        { content: '来自网页的消息', mentions: [] }, key);
      expect(webReplay).toEqual(webSent);
      await web(`sessions/${other}/messages`, 409, owner.token,
        { content: '不同参数', mentions: [] }, key);
      await web(`sessions/${other}/messages`, 403, stranger.token,
        { content: '成员不能写入', mentions: [] }, 'member-write');

      // Another member's device cannot read or message these sessions.
      const foreign = await f.call('devices', 201, stranger.token, { name: 'other-host', os: 'darwin', arch: 'arm64' });
      await act(`/${other}/messages`, 404, { session_id: caller, release_id: skill.id, content: 'x' }, foreign.device_token);
      expect((await f.call(`edge/sessions/${other}?${query}`, 404, foreign.device_token)).error).toBeDefined();
      await act(`/${other}/messages`, 422, { session_id: caller, release_id: skill.id, content: 'x', extra: 1 });
      expect((await f.call(`edge/sessions?session_id=${caller}&release_id=${skill.id}&state=done`, 422,
        device.device_token)).error).toBeDefined();
      expect((await f.call(`edge/sessions?session_id=${randomUUID()}&release_id=${skill.id}`, 404,
        device.device_token)).error).toBeDefined();
    } finally { edge.close(); }
  } finally { await f.close(); }
}, 20000);
