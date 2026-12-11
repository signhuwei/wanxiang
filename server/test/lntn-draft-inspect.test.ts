import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { lntnDraftTool, lntnDraftArtifact, lntnTool, lntnArtifact, lntnWorkflowTool, lntnWorkflowArtifact } from '../src/lntn/tooth';
import { cavePublisher } from './cave-package-fixture';
import { caveFlowFixture } from './cave-flow-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('a managed session creates a cross-member draft; only member confirmation delivers it once', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('draft-writer',f.tenantId), recipient = await f.member('draft-recipient',f.tenantId);
    const { platformToken } = await f.enable();
    const publisher = cavePublisher(f.url, f.tenantId, platformToken);
    const workflow = await publisher.publish(lntnWorkflowTool, lntnWorkflowArtifact);
    await publisher.sign([workflow.id], ['codex']);
    const cave = await f.call('caves',201,owner.token,{title:'Review',template:'review',invitee_ids:[recipient.id]});
    await f.call('caves/'+cave.id+'/accept-invite',200,recipient.token,{});
    const device = await f.call('devices',201,owner.token,{name:'draft-host',os:'darwin',arch:'arm64'});
    const edge = connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',device.device_token);
    try {
      const session = randomUUID();
      await edge.hello({os:'darwin',arch:'arm64'});
      edge.send({type:'events',id:randomUUID(),batch:[{seq:1,session_id:session,kind:'session_start',at:new Date().toISOString(),
        payload:{agent:'codex',workspace:{root_hash:'e'.repeat(64),name:'project'}}}]});
      expect(await edge.nextOf('events_ack')).toMatchObject({ack_seq:1});
      const workspaces = await f.call('observe/workspaces',200,owner.token);
      await f.call('caves/'+cave.id+'/workspaces',200,owner.token,{workspace_id:workspaces.items[0].id});
      const input = {session_id:session,release_id:workflow.id,recipient:recipient.id,title:'Review the draft',
        body:'Please review this proposal.',cave_id:cave.id};
      const path = 'edge/lntn/draft-create';
      const first = await f.call(path,201,device.device_token,input,'managed-draft-create');
      expect(first).toMatchObject({recipient:recipient.id,revision:1});
      expect(typeof first.draft_id).toBe('string');
      expect(first.draft_id).toMatch(/^draft_/);
      expect(await f.call(path,201,device.device_token,input,'managed-draft-create')).toEqual(first);
      await f.call(path,409,device.device_token,{...input,title:'Changed'},'managed-draft-create');
      const db = f.store.tenant(f.tenantId);
      expect(db.get('SELECT count(*) n FROM lntn_drafts WHERE owner_id=?',[owner.id])).toEqual({n:1});
      expect((await f.call('member-tasks?box=inbox',200,recipient.token)).total).toBe(0);
      const draft = await f.call('lntn/drafts/'+first.draft_id,200,owner.token);
      expect(draft).toMatchObject({assignee_id:recipient.id,inspect_session_id:session,revision:1,task_id:null});
      await f.call('lntn/drafts/'+first.draft_id+'/submit',409,owner.token,{revision:2});
      await db.write(sql => sql.run("UPDATE members SET status='disabled' WHERE user_id=?", [recipient.id]));
      await f.call('lntn/drafts/'+first.draft_id+'/submit',404,owner.token,{revision:1});
      expect(db.get('SELECT count(*) n FROM member_tasks WHERE assignee_id=?',[recipient.id])).toEqual({n:0});
      await db.write(sql => sql.run("UPDATE members SET status='active' WHERE user_id=?", [recipient.id]));
      await db.write(sql => sql.run('DELETE FROM cave_members WHERE cave_id=? AND user_id=?', [cave.id, recipient.id]));
      await f.call('lntn/drafts/'+first.draft_id+'/submit',404,owner.token,{revision:1});
      expect(db.get('SELECT count(*) n FROM member_tasks WHERE assignee_id=?',[recipient.id])).toEqual({n:0});
      await db.write(sql => sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES(?,?,'member',?,?)",
        [cave.id, recipient.id, new Date().toISOString(), new Date().toISOString()]));
      const confirmed = await f.call('lntn/drafts/'+first.draft_id+'/submit',200,owner.token,{revision:1});
      expect(confirmed).toMatchObject({task_id:expect.any(String),revision:2,status:'submitted'});
      const replay = await f.call('lntn/drafts/'+first.draft_id+'/submit',200,owner.token,{revision:1});
      expect(replay.task_id).toEqual(confirmed.task_id);
      expect((await f.call('member-tasks?box=inbox',200,recipient.token)).total).toBe(1);
      expect(db.get('SELECT count(*) n FROM member_tasks WHERE issuer_id=? AND assignee_id=?',[owner.id,recipient.id])).toEqual({n:1});
    } finally { edge.close(); }
  } finally { await f.close(); }
});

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
