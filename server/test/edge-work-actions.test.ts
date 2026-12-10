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
      const action = (path: string, status: number, body: object, key?: string | null) =>
        f.call('edge/work-items' + path, status, device.device_token, body, key === undefined ? randomUUID() : key);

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
      const started = await action('/' + created.id + '/start', 200, { session_id: session, release_id: skill.id });
      expect(started).toMatchObject({ status: 'running', revision: 4,
        location: { workspace_id: workspace, device_id: device.device_id, source: 'managed_launch' },
        launch: { work_item_id: created.id, workspace_id: workspace, device_id: device.device_id } });
      // Starting again is a no-op, and a workspace outside the session is refused.
      expect(await action('/' + created.id + '/start', 200, { session_id: session, release_id: skill.id }))
        .toMatchObject({ status: 'running', revision: 4 });
      await action('/' + created.id + '/start', 403,
        { session_id: session, release_id: skill.id, workspace_id: 'wsp_' + '0'.repeat(32) });

      // Another member cannot see or write the draft; a different release is refused.
      expect((await f.call('work-items/' + created.id, 404, stranger.token)).error).toBeDefined();
      await action('/' + created.id + '/submit', 403, { session_id: session, release_id: 'tool_' + '0'.repeat(26) });
    } finally { edge.close(); }
  } finally { await f.close(); }
}, 20000);
