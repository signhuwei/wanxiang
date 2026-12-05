import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('verified work events span distinct device roots while original session visibility, history and retries are preserved', async () => {
  const f = await caveFlowFixture();
  const sockets: ReturnType<typeof connectDeviceSocket>[] = [];
  try {
    const alice = await f.member('alice', f.tenantId);
    const bob = await f.member('bob', f.tenantId);
    const outsider = await f.member('outside', f.tenantId);
    const { platformToken } = await f.enable('lntn');
    const cave = await f.call('caves', 201, alice.token, {title:'跨设备',template:'review',invitee_ids:[bob.id]});
    const path = 'caves/' + cave.id;
    const events = 'observe/work/' + cave.id + '/events?q=user_message';
    await f.call(path + '/accept-invite', 200, bob.token, {});
    await f.call(events,404,outsider.token);

    async function prepare(token: string, root: string) {
      const device = await f.call('devices',201,token,{name:'edge-'+root[0],os:'darwin',arch:'arm64'});
      const socket = connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',device.device_token);
      sockets.push(socket);
      await socket.hello({os:'darwin',arch:'arm64'});
      const sid = randomUUID();
      async function send(seq: number, kind: string, payload: object, ack = seq) {
        socket.send({type:'events',id:randomUUID(),batch:[{seq,session_id:sid,kind,at:new Date().toISOString(),payload}]});
        expect(await socket.nextOf('events_ack')).toMatchObject({ack_seq:ack});
      }
      await send(1,'session_start',{agent:'codex',workspace:{root_hash:root}});
      await send(2,'user_message',{content:'历史消息',work_id:cave.id});
      const workspace = (await f.call('observe/workspaces',200,token)).items.find((w:any)=>w.device_id===device.device_id);
      await f.call(path+'/workspaces',200,token,{workspace_id:workspace.id});
      return {sid,send,root,workspace:workspace.id as string};
    }
    const a = await prepare(alice.token,'a'.repeat(64));
    const b = await prepare(bob.token,'b'.repeat(64));
    for (const peer of [a,b]) {
      await peer.send(3,'session_resume',{workspace:{root_hash:'c'.repeat(64),work_root_hash:peer.root,work_id:cave.id}});
      await peer.send(4,'user_message',{content:'已归属'});
      await peer.send(4,'user_message',{content:'重复'});
    }
    const read = async (token:string) => (await f.call(events,200,token)).items;
    expect(await read(alice.token)).toMatchObject([{seq:4,session_id:a.sid,work_id:cave.id}]);
    expect(await read(bob.token)).toMatchObject([{seq:4,session_id:b.sid}]);

    await f.call('observe/sessions/'+b.sid+'/shares',200,bob.token,{recipient:alice.id});
    expect((await read(alice.token)).map((row:any)=>row.session_id).sort()).toEqual([a.sid,b.sid].sort());
    const db = f.store.tenant(f.tenantId);
    expect(db.get("SELECT 1 FROM audit WHERE actor=? AND action='observe.work.events.read' AND target=?",[alice.id,cave.id])).toBeTruthy();

    // A valid cave ID with a root bound only on the other device cannot authorise an epoch.
    await a.send(5,'session_resume',{workspace:{root_hash:b.root,work_id:cave.id}});
    await a.send(6,'user_message',{content:'无绑定',workspace:{root_hash:a.root,work_id:cave.id}});
    // An old producer's empty resume terminates an otherwise valid attribution.
    await b.send(5,'session_resume',{});
    await b.send(6,'user_message',{content:'无标记',work_id:cave.id});
    expect(await read(alice.token)).toHaveLength(2);
    // A missing earlier sequence could be a new boundary; never tag this event speculatively.
    await a.send(7,'session_resume',{workspace:{root_hash:a.root,work_id:cave.id}});
    await a.send(9,'user_message',{content:'跨越缺口'},7);
    await a.send(8,'session_resume',{},9);
    expect(await read(alice.token)).toHaveLength(2);

    const second = await f.call('caves',201,alice.token,{title:'新事项',template:'personal'});
    await f.call('caves/'+second.id+'/workspaces',200,alice.token,{workspace_id:a.workspace});
    await a.send(10,'session_resume',{workspace:{root_hash:a.root,work_id:second.id}});
    await a.send(11,'user_message',{content:'同一原生会话的新归属'});
    const secondEvents = await f.call('observe/work/'+second.id+'/events?q=user_message',200,alice.token);
    expect(secondEvents.items).toMatchObject([{seq:11,session_id:a.sid,work_id:second.id}]);
    expect(await read(alice.token)).toHaveLength(2);
    await cavePublisher(f.url,f.tenantId,platformToken).sign([],['codex']);
    await a.send(12,'user_message',{content:'撤权后仍回流'});
    await f.call(events,403,alice.token);
    expect(db.get('SELECT 1 FROM session_event_work WHERE seq=12')).toBeNull();
    const original = await f.call('observe/sessions/'+a.sid+'/events',200,alice.token);
    expect(original.items.find((r:any)=>r.seq===12)?.payload.content).toBe('撤权后仍回流');
  } finally {
    for (const socket of sockets) socket.close();
    await f.close();
  }
});

test('an inherited marker can use the exact bound child at the time of the event, with the bound marker root preferred',async()=>{
  const f=await caveFlowFixture();
  let ws:ReturnType<typeof connectDeviceSocket>|undefined;
  try {
    const {call,tenantId}=f;
    const alice=await f.member('child-owner',tenantId), bob=await f.member('child-peer',tenantId);
    await f.enable('lntn');
    const cave=await call('caves',201,alice.token,{title:'scope',template:'personal',invitee_ids:[bob.id]});
    await call('caves/'+cave.id+'/accept-invite',200,bob.token,{});
    const second=await call('caves',201,alice.token,{title:'elsewhere',template:'personal'});
    const register=(token:string,name:string)=>call('devices',201,token,{name,os:'darwin',arch:'arm64'});
    const local=await register(alice.token,'local'), remote=await register(alice.token,'remote'), peer=await register(bob.token,'peer');
    ws=connectDeviceSocket(f.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',local.device_token);
    await ws.hello({os:'darwin',arch:'arm64'});
    const db=f.store.tenant(tenantId);
    const child='c'.repeat(64), parent='d'.repeat(64), foreign='e'.repeat(64), sibling='f'.repeat(64);
    const now=new Date().toISOString(), earlier=new Date(Date.now()-3600000).toISOString();
    async function bind(id:string,root:string,device:string,owner:string,work:string) {
      await db.write(sql=>{
        sql.run('INSERT INTO workspaces(id,canonical_root_hash,device_id,user_id) VALUES(?,?,?,?)',[id,root,device,owner]);
        sql.run('INSERT INTO workspace_locations VALUES(?,?,?,?)',[device,owner,root,id]);
        sql.run('INSERT INTO cave_workspace_bindings VALUES(?,?,?,?,?)',[work,owner,id,device,now]);
      });
    }
    await bind('w-child',child,local.device_id,alice.id,cave.id);
    await bind('w-sibling',sibling,local.device_id,alice.id,second.id);
    await bind('w-remote',foreign,remote.device_id,alice.id,cave.id);
    await bind('w-peer',foreign,peer.device_id,bob.id,cave.id);
    let seq=0;
    async function start(root_hash:string,work_root_hash:string,work_id:string,expected:string|null,at=now) {
      const sid=randomUUID(),first=++seq,last=++seq;
      ws!.send({type:'events',id:randomUUID(),batch:[
        {seq:first,session_id:sid,kind:'session_start',at,payload:{agent:'codex',workspace:{root_hash,work_root_hash,work_id}}},
        {seq:last,session_id:sid,kind:'user_message',at,payload:{content:'private message'}}]});
      expect(await ws!.nextOf('events_ack')).toMatchObject({ack_seq:last});
      const tags=db.all('SELECT work_id,binding_workspace_id FROM session_event_work WHERE device_id=? AND seq IN (?,?) ORDER BY seq',
        [local.device_id,first,last]);
      expect(tags).toEqual(expected ? [1,2].map(()=>({work_id,binding_workspace_id:expected})) : []);
      return sid;
    }
    await start(child,parent,cave.id,'w-child');
    await start(child,parent,cave.id,null,earlier);
    await start(foreign,parent,cave.id,null);
    await start(sibling,parent,cave.id,null);
    await start(child,parent,second.id,null);
    await bind('w-parent',parent,local.device_id,alice.id,cave.id);
    await start(child,parent,cave.id,'w-parent');
    const events='observe/work/'+cave.id+'/events?q=user_message';
    expect((await call(events,200,alice.token)).total).toBe(2);
    expect((await call(events,200,bob.token)).total).toBe(0);

    const enabled=new Date(Date.parse(now)+1000).toISOString();
    const disabled=new Date(Date.parse(enabled)+1000).toISOString();
    await db.write(sql=>{
      for (const [action,at] of [['gngn.enable',enabled],['gngn.disable',disabled]]) {
        sql.run("INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,'{}',?)",[randomUUID(),alice.id,action!,cave.id,at!]);
      }
    });
    const physical=(id:string)=>db.get<{workspace_id:string;workspace_source:string}>('SELECT workspace_id,workspace_source FROM agent_sessions WHERE id=?',[id]);
    const original=await start(child,parent,cave.id,'w-parent',now);
    expect(physical(original)?.workspace_id).toBe('w-child');
    const nested=await start(child,parent,cave.id,'w-parent',enabled);
    expect(physical(nested)).toEqual({workspace_id:'w-parent',workspace_source:'lntn_workflow'});
    expect(physical(await start(child,parent,cave.id,'w-parent',disabled))?.workspace_id).toBe('w-child');
    expect(db.get("SELECT json_extract(payload_json,'$.workspace.root_hash') AS root FROM session_events WHERE session_id=? AND kind='session_start'",[nested])).toEqual({root:child});
    await db.write(sql=>sql.run("UPDATE agent_sessions SET workspace_id='w-sibling',workspace_source='manual' WHERE id=?",[original]));
    ws.send({type:'events',id:randomUUID(),batch:[{seq:++seq,session_id:original,kind:'session_resume',at:enabled,
      payload:{workspace:{root_hash:child,work_root_hash:parent,work_id:cave.id}}}]});
    expect(await ws.nextOf('events_ack')).toMatchObject({ack_seq:seq});
    expect(physical(original)).toEqual({workspace_id:'w-sibling',workspace_source:'manual'});
  } finally {ws?.close();await f.close();}
});
