import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { lntnWorkflowTool, lntnWorkflowArtifact } from '../src/lntn/tooth';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';
import { setWorkItemWriteMode } from '../src/work-item-write';

test('a managed agent creates, submits and starts its own work in the session workspace', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('owner', f.tenantId);
    const stranger = await f.member('stranger', f.tenantId);
    const { platformToken } = await f.enable();
    const p = cavePublisher(f.url, f.tenantId, platformToken);
    const skill = await p.publish(lntnWorkflowTool, lntnWorkflowArtifact);
    await p.sign([skill.id], ['codex']);
    const device = await f.call('devices', 201, owner.token, { name: 'host', os: 'darwin', arch: 'arm64' });
    const edge = connectDeviceSocket(f.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', device.device_token);
    try {
      await edge.hello({ os: 'darwin', arch: 'arm64' });
      const session = randomUUID();
      edge.send({ type: 'events', id: randomUUID(), batch: [{ seq: 1, session_id: session,
        kind: 'session_start', at: new Date().toISOString(),
        payload: { agent: 'codex', workspace: { root_hash: 'd'.repeat(64), name: 'project' } } }] });
      expect(await edge.nextOf('events_ack')).toMatchObject({ ack_seq: 1 });
      const workspace = (await f.call('observe/workspaces', 200, owner.token)).items[0].id;
      const action = (path: string, status: number, body: object, key?: string | null,
        deviceToken = device.device_token) =>
        f.call('edge/work-items' + path, status, deviceToken, body, key === undefined ? randomUUID() : key);

      await action('', 404, { session_id: randomUUID(), release_id: skill.id, title: 'x' });
      await f.store.tenant(f.tenantId).write(sql => setWorkItemWriteMode(sql, 'v2', owner.id, Date.now()));
      const key = randomUUID();
      const created = await action('', 201, { session_id: session, release_id: skill.id,
        title: '整理发布说明', body: '按昨天讨论的口径', idempotency_key: key }, key);
      expect(created.id).toMatch(/^wi_/);
      expect(created).toMatchObject({ status: 'draft', revision: 1,
        owner_id: owner.id, executor_kind: 'member', executor_id: owner.id });
      expect(created.actions).toEqual(['read', 'submit', 'cancel', 'update']);
      // The tool retry reuses the same idempotency key, so no duplicate draft appears.
      const replay = await action('', 200, { session_id: session, release_id: skill.id,
        title: '整理发布说明', body: '按昨天讨论的口径', idempotency_key: key });
      expect(replay.id).toBe(created.id);
      expect((await f.call('work-items?box=owned', 200, owner.token)).items).toHaveLength(1);

      await action('/' + created.id + '/submit', 404, { session_id: randomUUID(), release_id: skill.id });
      const submitted = await action('/' + created.id + '/submit', 200, { session_id: session, release_id: skill.id });
      expect(submitted).toMatchObject({ status: 'submitted', revision: 2 });
      const secondDevice = await f.call('devices', 201, owner.token,
        { name: 'second-host', os: 'darwin', arch: 'arm64' });
      const secondEdge = connectDeviceSocket(f.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', secondDevice.device_token);
      try {
        await secondEdge.hello({ os: 'darwin', arch: 'arm64' });
        const secondSession = randomUUID();
        secondEdge.send({ type: 'events', id: randomUUID(), batch: [{ seq: 1, session_id: secondSession,
          kind: 'session_start', at: new Date().toISOString(),
          payload: { agent: 'codex', workspace: { root_hash: 'e'.repeat(64), name: 'other-project' } } }] });
        expect(await secondEdge.nextOf('events_ack')).toMatchObject({ ack_seq: 1 });
        const startRequest = async (deviceToken: string, sessionId: string, key: string) => {
          const response = await fetch(new URL('/v1/edge/work-items/' + created.id + '/start', f.url), {
            method: 'POST', headers: { Authorization: 'Bearer ' + deviceToken,
              'Content-Type': 'application/json', 'Idempotency-Key': key },
            body: JSON.stringify({ session_id: sessionId, release_id: skill.id }),
          });
          return { status: response.status, body: await response.json() as any };
        };
        const firstStartKey = randomUUID(), secondStartKey = randomUUID();
        const starts = await Promise.all([
          startRequest(device.device_token, session, firstStartKey),
          startRequest(secondDevice.device_token, secondSession, secondStartKey),
        ]);
        expect(starts.map(result => result.status).sort()).toEqual([200, 409]);
        const winnerIndex = starts.findIndex(result => result.status === 200);
        const started = starts[winnerIndex].body;
        const loser = starts[1 - winnerIndex].body;
        expect(started).toMatchObject({ status: 'running', revision: 4,
          location: { source: 'managed_launch' }, launch: { work_item_id: created.id } });
        const winnerKey = winnerIndex === 0 ? firstStartKey : secondStartKey;
        const winnerSession = winnerIndex === 0 ? session : secondSession;
        const winnerDevice = winnerIndex === 0 ? device : secondDevice;
        const replay = await startRequest(winnerDevice.device_token, winnerSession, winnerKey);
        expect(replay.status).toBe(200);
        expect(replay.body).toMatchObject({ status: 'running', revision: 4,
          launch: started.launch, location: started.location });
        expect(loser.error.detail).toMatchObject({ reason: 'already_started',
          active_location: { workspace_id: started.launch.workspace_id, device_id: started.launch.device_id } });
      } finally { secondEdge.close(); }
      await action('/' + created.id + '/start', 403,
        { session_id: session, release_id: skill.id, workspace_id: 'wsp_' + '0'.repeat(32) });

      edge.send({ type: 'events', id: randomUUID(), batch: [{ seq: 2, session_id: session,
        kind: 'session_end', at: new Date().toISOString(), payload: {} }] });
      expect(await edge.nextOf('events_ack')).toMatchObject({ ack_seq: 2 });
      const endedWrite = await fetch(new URL('/v1/edge/work-items/' + created.id + '/submit', f.url), {
        method: 'POST', headers: { Authorization: 'Bearer ' + device.device_token,
          'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ session_id: session, release_id: skill.id }),
      });
      expect(endedWrite.status).toBe(403);
      const strangerDevice = await f.call('devices', 201, stranger.token,
        { name: 'stranger-host', os: 'darwin', arch: 'arm64' });
      const hiddenWrite = await fetch(new URL('/v1/edge/work-items/' + created.id + '/submit', f.url), {
        method: 'POST', headers: { Authorization: 'Bearer ' + strangerDevice.device_token,
          'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ session_id: session, release_id: skill.id }),
      });
      expect(hiddenWrite.status).toBe(404);

      // Another member cannot see or write the draft; a different release is refused.
      expect((await f.call('work-items/' + created.id, 404, stranger.token)).error).toBeDefined();
      await action('/' + created.id + '/submit', 403, { session_id: session, release_id: 'tool_' + '0'.repeat(26) });
    } finally { edge.close(); }
  } finally { await f.close(); }
}, 20000);
