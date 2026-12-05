import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { progressArtifact, progressTool } from '../src/dongtian/tooth';
import { lntnTool, lntnArtifact } from '../src/lntn/tooth';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('a live Tooth progress grant reads only the participant’s tasks in the bound session workspace', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('owner-reader',f.tenantId);
    const other = await f.member('other-reader',f.tenantId);
    const {platformToken,release:old} = await f.enable();
    const p = cavePublisher(f.url,f.tenantId,platformToken);
    const release = await p.publish(progressTool,progressArtifact);
    const lntn = await p.publish(lntnTool,lntnArtifact);
    await p.sign([release.id,lntn.id],progressTool.agents);
    const cave = await f.call('caves',201,owner.token,{title:'Private title',template:'review',invitee_ids:[other.id]});
    await f.call('caves/'+cave.id+'/accept-invite',200,other.token,{});
    const device = await f.call('devices',201,owner.token,{name:'reader',os:'darwin',arch:'arm64'});
    const otherDevice = await f.call('devices',201,other.token,{name:'second',os:'linux',arch:'x64'});
    const edge = connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',device.device_token);
    const sessions = progressTool.agents.map(agent=>({agent,id:randomUUID()}));
    try {
      await edge.hello({os:'darwin',arch:'arm64'});
      edge.send({type:'events',id:randomUUID(),batch:sessions.map((s,i)=>({seq:i+1,session_id:s.id,
        kind:'session_start',at:new Date().toISOString(),payload:{agent:s.agent,workspace:{root_hash:'a'.repeat(64),name:'review'}}}))});
      expect(await edge.nextOf('events_ack')).toMatchObject({ack_seq:3});
      const op = (status:number, token=device.device_token, session=sessions[0].id, id=release.id) =>
        f.call('edge/cave-progress',status,token,{cave_id:cave.id,session_id:session,release_id:id});
      await op(404);
      const spaces = await f.call('observe/workspaces',200,owner.token);
      const bound = await f.call('caves/'+cave.id+'/workspaces',200,owner.token,{workspace_id:spaces.items[0].id});
      await f.call('member-tasks',201,owner.token,{assignee_id:other.id,title:'Confidential',cave_id:cave.id});
      await f.call('member-tasks',201,owner.token,{assignee_id:other.id,title:'Outside this cave'});
      for (const session of sessions) {
        expect(await op(200,device.device_token,session.id)).toEqual({cave_id:cave.id,revision:bound.revision,task_counts:{assigned:1}});
      }
      const nestedSid = randomUUID();
      const parent = 'a'.repeat(64), child = 'b'.repeat(64);
      async function location(seq: number, kind: string, workspace?: object) {
        edge.send({type:'events',id:randomUUID(),batch:[{seq,session_id:nestedSid,kind,at:new Date().toISOString(),
          payload:{agent:'codex',workspace}}]});
        expect(await edge.nextOf('events_ack')).toMatchObject({ack_seq:seq});
      }
      const nestedRead = (id: string, status: number) => f.call('edge/cave-progress',status,device.device_token,
        {cave_id:id,session_id:nestedSid,release_id:lntn.id});
      const second = await f.call('caves',201,owner.token,{title:'Other cave',template:'personal'});
      await f.call('caves/'+second.id+'/workspaces',200,owner.token,{workspace_id:spaces.items[0].id});
      await location(4,'session_start',{root_hash:child,work_root_hash:parent,work_id:cave.id});
      await nestedRead(cave.id,200);
      await nestedRead(second.id,404);
      await op(404,device.device_token,nestedSid,release.id);
      await location(5,'session_resume',{root_hash:child});
      await nestedRead(cave.id,404);
      await location(6,'session_resume',{root_hash:child,work_root_hash:parent,work_id:second.id});
      await nestedRead(second.id,200);
      await nestedRead(cave.id,404);
      await location(7,'gap');
      await nestedRead(second.id,404);
      await op(404,otherDevice.device_token);
      await op(403,device.device_token,sessions[0].id,old.id);
      await p.sign([old.id],progressTool.agents);
      await op(403);
      await p.sign([release.id],['codex']);
      await op(403);
      await op(200,device.device_token,sessions[1].id);
    } finally { edge.close(); }
  } finally { await f.close(); }
});
