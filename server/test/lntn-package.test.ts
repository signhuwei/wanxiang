import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { projectDeviceTools, toolTargets, type ToolReleaseDescriptor } from '../src/tool-releases';
import { isProgressSkill, hasLntnPackage } from '../src/cave-package';
import { lntnArtifact, lntnTool, lntnWorkflowArtifactSha, lntnWorkflowTool } from '../src/lntn/tooth';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('an issued lntn artifact upgrades a bound cave in place and revocation takes effect in the live session', async () => {
  const f = await caveFlowFixture();
  try {
    const member = await f.member('owner', f.tenantId);
    const {platformToken, release: legacy} = await f.enable();
    const p = cavePublisher(f.url, f.tenantId, platformToken);
    const cave = await f.call('caves', 201, member.token, {title:'Project', template:'personal'});
    const enabled = () => hasLntnPackage(f.store, f.store.dir, f.store.tenant(f.tenantId), member.id);
    expect(enabled()).toBe(false);

    const release = await p.publish(lntnTool, lntnArtifact);
    await p.sign([release.id], ['codex']);
    expect(enabled()).toBe(true);
    const device = await f.call('devices', 201, member.token, {name:'codex',os:'darwin',arch:'arm64'});
    const read = (status: number) => f.call('edge/tool-artifacts/'+release.id, status, device.device_token);
    expect(await read(200)).toEqual(JSON.parse(lntnArtifact));
    const socket = connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws', device.device_token);
    try {
      await socket.hello({os:'darwin',arch:'arm64'});
      const sid = randomUUID();
      socket.send({type:'events',id:randomUUID(),batch:[{seq:1,session_id:sid,kind:'session_start',
        at:new Date().toISOString(),payload:{agent:'codex',workspace:{root_hash:'b'.repeat(64),name:'Project'}}}]});
      expect(await socket.nextOf('events_ack')).toMatchObject({ack_seq:1});
      const spaces = await f.call('observe/workspaces',200,member.token);
      await f.call('caves/'+cave.id+'/workspaces',200,member.token,{workspace_id:spaces.items[0].id});
      const progress = (status: number) => f.call('edge/cave-progress',status,device.device_token,
        {session_id:sid,cave_id:cave.id,release_id:release.id});
      expect(await progress(200)).toMatchObject({cave_id:cave.id,task_counts:{}});
      await p.sign([legacy.id], ['codex']);
      expect(enabled()).toBe(false);
      await progress(403);
      await read(404);
      expect((await f.call('caves/'+cave.id,200,member.token)).id).toBe(cave.id);
    } finally { socket.close(); }
  } finally { await f.close(); }
});

test('publishing different bytes with the lntn name cannot grant lntn capabilities', async () => {
  const f = await caveFlowFixture();
  try {
    const member = await f.member('owner', f.tenantId);
    const { platformToken } = await f.enable();
    const p = cavePublisher(f.url, f.tenantId, platformToken);
    const changed = await p.publish(lntnTool, lntnArtifact+'\n');
    await p.sign([changed.id], ['codex']);
    expect(hasLntnPackage(f.store,f.store.dir,f.store.tenant(f.tenantId),member.id)).toBe(false);
    expect((await f.call('caves',200,member.token)).actions).toEqual([]);
  } finally { await f.close(); }
});

test('human dispatch needs both current packages even when there is no Agent on either Edge', async () => {
  const f = await caveFlowFixture();
  try {
    const sender = await f.member('sender',f.tenantId), recipient = await f.member('recipient',f.tenantId);
    const task = {assignee_id:recipient.id, title:'核实材料范围'};
    const {platformToken} = await f.enable();
    await f.call('member-tasks',403,sender.token,task);
    const publisher = cavePublisher(f.url,f.tenantId,platformToken);
    const release = await publisher.publish(lntnTool,lntnArtifact);
    await publisher.sign([release.id],[]);
    const device = await f.call('devices',201,sender.token,{name:'human',os:'darwin',arch:'arm64'});
    const socket = connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',device.device_token);
    try {
      await socket.hello({capabilities:[]});
      expect(await socket.nextOf('config')).toMatchObject({agents:[],tools:[],policy:{lntn_granted:true}});
    } finally { socket.close(); }
    const draftKey = randomUUID();
    const sent = await f.call('member-tasks',201,sender.token,task,draftKey);
    const db = f.store.tenant(f.tenantId);
    await db.write(sql => sql.run(`UPDATE policy_effective SET document_json=json_set(document_json,
      '$.hot.tool_release_ids_json','[]') WHERE scope='member' AND subject_id=?`,[recipient.id]));
    const candidates = await f.call('member-tasks/recipients?purpose=dispatch&q='+recipient.id,200,sender.token);
    expect(candidates.items).toHaveLength(1);
    expect(candidates.items[0].actions).toEqual([]);
    await f.call('member-tasks',403,sender.token,task);
    await f.call('member-tasks',403,sender.token,task,draftKey);
    expect((await f.call('member-tasks/'+sent.id,200,recipient.token)).id).toBe(sent.id);
  } finally { await f.close(); }
});

test('lntn 1.2 keeps legacy hosts and projects desktop skills only for capable assigned devices', () => {
  const agents = Object.keys(toolTargets) as ToolReleaseDescriptor['agents'];
  expect(new Set(lntnWorkflowTool.agents)).toEqual(new Set(agents));
  const tool: ToolReleaseDescriptor = { id: 'tool_test', name: 'lntn', version: '1.2.0', kind: 'skill', delivery: 'selected',
    sha256: lntnWorkflowArtifactSha, os: null, arch: null, entrypoint: null, args: [], size: 1, agents };
  const issued = { ...tool, delivery: 'selected', agents_json: JSON.stringify(agents) };
  expect(isProgressSkill(issued, 'workbuddy')).toBe(true);
  expect(isProgressSkill({ ...issued, sha256: '0'.repeat(64) }, 'workbuddy')).toBe(false);
  const hosts = new Set(['workbuddy', 'codex-desktop']);
  const advertised = { workbuddy: ['skill'], 'codex-desktop': ['mcp'], 'claude-desktop': ['skill'] };
  // release.json widens its agents to string[]; the projection returns the
  // typed union, so assert the release's literal list against that type.
  const legacy = lntnTool.agents as ToolReleaseDescriptor['agents'];
  expect(projectDeviceTools([tool], hosts, advertised)[0]?.agents).toEqual(legacy);
  expect(projectDeviceTools([tool], hosts, advertised, true)[0]?.agents).toEqual([...legacy, 'workbuddy']);
});
