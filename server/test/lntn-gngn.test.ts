import { expect, test } from 'bun:test';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';

test('gngn requires a bound parent and either enables it or atomically registers a separate nested workflow', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('sender',f.tenantId), peer = await f.member('reviewer',f.tenantId);
    const pkg = await f.enable('lntn');
    const root = await f.call('caves',201,owner.token,{title:'产品',template:'discussion',invitee_ids:[peer.id]});
    const first = await f.call('devices',201,owner.token,{name:'Mac',os:'darwin',arch:'arm64'});
    const second = await f.call('devices',201,peer.token,{name:'Linux',os:'linux',arch:'x64'});
    const rootHash = 'a'.repeat(64), rootObject = 'b'.repeat(64);
    const ownWorkspace = 'wsp_'+'1'.repeat(32), peerWorkspace = 'wsp_'+'2'.repeat(32);
    const db = () => f.store.tenant(f.tenantId);
    const auth = (dev:typeof first) => ({token:dev.device_token as string,id:dev.device_id as string});
    const post = async (phase:'prepare'|'start',body:object,status=200,who=auth(first)) => {
      const res = await fetch(new URL('/v1/edge/lntn/gngn/'+phase,f.url),{method:'POST',headers:{
        Authorization:'Bearer '+who.token,'X-OneX-Device-Id':who.id,'Content-Type':'application/json'},body:JSON.stringify(body)});
      const data=await res.json() as any;
      expect(res.status,JSON.stringify(data)).toBe(status);
      return data;
    };
    const parent = {parent_cave_id:root.id,parent_root_hash:rootHash,parent_directory_id:rootObject};
    const all = {scope:'cave',...parent};
    const work = {scope:'task',...parent,child_name:'交付一',child_root_hash:'c'.repeat(64)};
    await post('prepare',work,404); // No bound physical workspace yet.
    await post('start',all,404);
    await db().write(sql=>{
      for (const [space,person,dev] of [[ownWorkspace,owner.id,first.device_id],[peerWorkspace,peer.id,second.device_id]]) {
        sql.run('INSERT INTO workspaces(id,user_id,device_id,canonical_root_hash) VALUES(?,?,?,?)',[space,person,dev,rootHash]);
        sql.run('INSERT INTO workspace_locations VALUES(?,?,?,?)',[dev,person,rootHash,space]);
      }
    });
    await f.call('caves/'+root.id+'/workspaces',200,owner.token,{workspace_id:ownWorkspace});
    await post('prepare',work,401,{id:first.device_id,token:owner.token});
    await post('prepare',work,409,{id:first.device_id,token:second.device_token});
    await post('prepare',work,404,auth(second));
    await f.call('caves/'+root.id+'/accept-invite',200,peer.token,{});
    await f.call('caves/'+root.id+'/workspaces',200,peer.token,{workspace_id:peerWorkspace});
    await post('start',all,403,auth(second));
    for (const name of ['../bad','.lntn','NUL.txt','CONIN$','CONOUT$.doc','CON .txt','a/b','bad\u202e','x '.repeat(60)]) {
      await post('prepare',{...work,child_name:name},422);
    }
    await post('prepare',{...work,child_root_hash:rootHash},422);
    const prior = await post('prepare',all);
    expect(prior).toMatchObject({cave_id:root.id,enabled:false});
    const [one,two] = await Promise.all([post('prepare',work),post('prepare',work)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({parent_cave_id:root.id,parent_workspace_id:ownWorkspace,enabled:false});
    expect(one.cave_id).not.toBe(root.id);
    expect(db().get('SELECT 1 FROM caves WHERE id=?',[one.cave_id])).toBeNull();
    const start = {...work,cave_id:one.cave_id,directory_id:'d'.repeat(64)};
    await post('start',{...start,cave_id:root.id},409);
    await post('start',{...start,parent_directory_id:'f'.repeat(64)},409);
    await post('start',{...start,directory_id:rootObject},422);
    await post('start',start,409,auth(second));
    const publisher = cavePublisher(f.url,f.tenantId,pkg.platformToken);
    await publisher.sign([],[]);
    await post('start',start,403);
    await publisher.sign([pkg.release.id],['codex']);
    await f.restart();
    const [created,replay] = await Promise.all([post('start',start),post('start',start)]);
    expect(created).toEqual(replay);
    expect(created).toMatchObject({cave_id:one.cave_id,parent_cave_id:root.id,parent_workspace_id:ownWorkspace,enabled:true});
    expect(created.workspace_id).not.toBe(ownWorkspace);
    // Once any child is registered, its parent object pins the top-level workspace
    // even when the replacement carries the same cave marker and canonical path.
    const replaced = {parent_directory_id:'9'.repeat(64)};
    const otherTask = {...work,...replaced,child_name:'另一项',child_root_hash:'8'.repeat(64)};
    expect((await post('prepare',otherTask,409)).error.detail.reason).toBe('parent_directory_changed');
    expect((await post('start',{...all,...replaced},409)).error.detail.reason).toBe('parent_directory_changed');
    expect(db().get('SELECT 1 FROM lntn_subcave_intents WHERE child_name=?',[otherTask.child_name])).toBeNull();
    expect(db().get('SELECT 1 FROM gngn_workflows WHERE cave_id=?',[root.id])).toBeNull();
    expect((await post('prepare',work)).cave_id).toBe(created.cave_id);
    await post('start',{...start,directory_id:'e'.repeat(64)},409);
    expect(db().get('SELECT 1 FROM gngn_workflows WHERE cave_id=?',[root.id])).toBeNull();
    expect(db().get('SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=?',[created.cave_id,peer.id])).toBeNull();
    expect((await f.call('caves/'+created.cave_id,200,owner.token)).members).toHaveLength(1);
    await f.call('caves/'+created.cave_id,404,peer.token);
    const grand = {...work,parent_cave_id:created.cave_id,parent_root_hash:work.child_root_hash,parent_directory_id:start.directory_id,
      child_root_hash:'e'.repeat(64),child_name:'复核'};
    await post('prepare',{...grand,parent_directory_id:rootObject},409);
    const next = await post('prepare',grand);
    const nested = await post('start',{...grand,cave_id:next.cave_id,directory_id:'f'.repeat(64)});
    expect(nested.parent_workspace_id).toBe(created.workspace_id);
    expect(nested.parent_cave_id).toBe(one.cave_id);
    const before = await f.call('caves/'+root.id,200,owner.token);
    expect(before.template).toBe('discussion');
    expect((await post('start',all)).enabled).toBe(true);
    const after = await f.call('caves/'+root.id,200,owner.token);
    expect(after).toMatchObject({template:'review',revision:before.revision+1});
    expect(after.actions).toContain('create_task');
    await post('start',all);
    expect(db().get('SELECT COUNT(*) AS n FROM gngn_workflows')).toEqual({n:3});
    expect(db().get("SELECT COUNT(*) AS n FROM audit WHERE action='gngn.enable'")).toEqual({n:3});
    const child = await f.call('caves/'+created.cave_id,200,owner.token);
    await f.call('caves/'+created.cave_id+'/template',200,owner.token,{template:'personal',revision:child.revision});
    expect(db().get('SELECT 1 FROM gngn_workflows WHERE cave_id=?',[created.cave_id])).toBeNull();
    expect(db().get('SELECT parent_cave_id FROM lntn_subcaves WHERE cave_id=?',[created.cave_id])).toEqual({parent_cave_id:root.id});
    await post('start',start,409);
    await post('start',{scope:'cave',parent_cave_id:created.cave_id,parent_root_hash:work.child_root_hash,parent_directory_id:start.directory_id});
    expect((await f.call('caves/'+created.cave_id,200,owner.token)).template).toBe('review');
    // A joined member can create a private workflow on their own bound Edge.
    const peers = await post('prepare',work,200,auth(second));
    const privateChild = await post('start',{...start,cave_id:peers.cave_id},200,auth(second));
    expect(privateChild).toMatchObject({parent_cave_id:root.id,parent_workspace_id:peerWorkspace,enabled:true});
    expect(privateChild.cave_id).not.toBe(created.cave_id);
    await f.call('caves/'+privateChild.cave_id,404,owner.token);
    // Parent-rebinding a workspace or claiming a registered filesystem object cannot create a cycle.
    const colliding = {...grand,child_root_hash:rootHash,child_name:'取代根'};
    await post('prepare',colliding,409);
    const alias = {...work,child_name:'同一对象',child_root_hash:'1'.repeat(64)};
    const aliasIntent = await post('prepare',alias);
    await post('start',{...alias,cave_id:aliasIntent.cave_id,directory_id:start.directory_id},409);
    expect(db().get('SELECT 1 FROM caves WHERE id=?',[aliasIntent.cave_id])).toBeNull();
    expect(db().all('PRAGMA foreign_key_check')).toEqual([]);
  } finally { await f.close(); }
});
