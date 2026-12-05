import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { lntnDraftTool, lntnDraftArtifact, lntnTool, lntnArtifact } from '../src/lntn/tooth';
import { cavePublisher } from './cave-package-fixture';
import { caveFlowFixture } from './cave-flow-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('a managed session reads only a named draft specifically granted to it by its owner', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('owner',f.tenantId), worker = await f.member('worker',f.tenantId);
    const { platformToken } = await f.enable();
    const p = cavePublisher(f.url, f.tenantId, platformToken);
    const current = await p.publish(lntnDraftTool,lntnDraftArtifact);
    const old = await p.publish(lntnTool,lntnArtifact);
    await p.sign([current.id],['codex']);
    const cave = await f.call('caves',201,owner.token,{title:'Review',template:'review',invitee_ids:[worker.id]});
    await f.call('caves/'+cave.id+'/accept-invite',200,worker.token,{});
    const device = await f.call('devices',201,owner.token,{name:'worker',os:'darwin',arch:'arm64'});
    const edge = connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',device.device_token);
    try {
      const [first, second] = [randomUUID(),randomUUID()];
      await edge.hello({os:'darwin',arch:'arm64'});
      edge.send({type:'events',id:randomUUID(),batch:[first,second].map((session,i) => ({
        seq:i+1,session_id:session,kind:'session_start',at:new Date().toISOString(),
        payload:{agent:'codex',workspace:{root_hash:'c'.repeat(64),name:'project'}}}))});
      expect(await edge.nextOf('events_ack')).toMatchObject({ack_seq:2});
      const spaces = await f.call('observe/workspaces',200,owner.token);
      await f.call('caves/'+cave.id+'/workspaces',200,owner.token,{workspace_id:spaces.items[0].id});
      const input = {assignee_id:worker.id,cave_id:cave.id,title:'Named',description:'Only this draft'};
      const named = await f.call('lntn/drafts',201,owner.token,{...input,inspect_session_id:first});
      const other = await f.call('lntn/drafts',201,owner.token,input);
      const inspect = (status:number,id:string,sid:string,release=current.id) =>
        f.call('edge/lntn/draft-inspect',status,device.device_token,
          {cave_id:cave.id,session_id:sid,release_id:release,draft_id:id});
      expect(await inspect(200,named.id,first)).toMatchObject({
        id:named.id,revision:1,description:input.description,actions:['read'],task_id:null});
      await inspect(404,named.id,second);
      await inspect(404,other.id,first);
      await p.sign([old.id],['codex']);
      await inspect(403,named.id,first,current.id);
      await inspect(403,named.id,first,old.id);
      expect((await f.call('member-tasks',200,owner.token)).total).toBe(0);
    } finally { edge.close(); }
  } finally { await f.close(); }
});
