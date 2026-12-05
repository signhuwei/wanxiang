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
