import { expect, test } from 'bun:test';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { currentTargetRelease, resolveExecutionTarget } from '../src/lntn/targets';
import { seedQualifiedCodex } from './lntn-target-fixture';

test('an execution candidate needs the exact issued host, directory identity, device and cave', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('sender',f.tenantId), other = await f.member('observer',f.tenantId);
    const pkg = await f.enable('lntn');
    const dev = await f.call('devices',201,owner.token,{name:'Mac',os:'darwin',arch:'arm64'});
    const claim = await seedQualifiedCodex(f.store);
    await cavePublisher(f.url,f.tenantId,pkg.platformToken).sign([pkg.release.id],['codex'],{'lease.budget':1000});
    const cave = await f.call('caves',201,owner.token,{title:'私有洞天',template:'review'});
    let timestamp = Date.now()-1000;
    const publish = async (extra:object,code=201) => {
      const res = await fetch(new URL('/v1/edge/lntn/directories',f.url),{method:'POST',headers:{
        Authorization:'Bearer '+dev.device_token,'Content-Type':'application/json','X-OneX-Device-Id':dev.device_id},
        body:JSON.stringify({root_name:'Workspace',names:['Repo','constructor','Old'],captured_at_ms:++timestamp,...extra})});
      const payload = await res.json() as any;
      expect(res.status,JSON.stringify(payload)).toBe(code);
      return payload.snapshot_id as string;
    };
    const select = (snap:string) => 'lntn/directories/'+dev.device_id+'?snapshot_id='+snap+'&cave_id='+cave.id;
    const identities = {Repo:{root_hash:'a'.repeat(64),directory_id:'b'.repeat(64)}};
    const meta = {codex_release:claim,root_hashes:identities};
    await publish({...meta,root_hashes:{unlisted:identities.Repo}},422);
    await publish({...meta,root_hashes:{Repo:{...identities.Repo,absolute_path:'/secret'}}},422);
    await publish({...meta,root_hashes:{Repo:identities.Repo,Old:identities.Repo}},422);
    const names = Array.from({length:256},(_,i)=>'p'.repeat(160)+i);
    const root_hashes = Object.fromEntries(names.map((name,i)=>[name,{
      root_hash:(i+1).toString(16).padStart(64,'0'),directory_id:(i+257).toString(16).padStart(64,'0'),cave_id:cave.id}]));
    await publish({names,root_hashes,codex_release:claim});
    await publish({names:['x'.repeat(193*1024)]},422);
    const old = await publish({});
    expect((await f.call(select(old),200,owner.token)).items.every((r:any)=>r.actions.length===0)).toBe(true);
    const snap = await publish(meta);
    const list = await f.call(select(snap),200,owner.token);
    expect(list.agent_release).toEqual({...claim,agent:'codex'});
    expect(list.items.find((r:any)=>r.name==='Repo')).toMatchObject({...identities.Repo,binding:'needs_binding',actions:['select']});
    expect(list.items.find((r:any)=>r.name==='constructor').actions).toEqual([]);
    await f.call(select(snap),404,other.token);
    await f.call(select(old),409,owner.token);
    const db = f.store.tenant(f.tenantId);
    const ref = {device_id:dev.device_id,snapshot_id:snap,relative_path:'Repo',cave_id:cave.id,description:'private draft'};
    const chosen = resolveExecutionTarget(f.store,db,owner.id,ref,Date.now());
    expect(chosen).not.toHaveProperty('description');
    expect(chosen).toMatchObject({root_name:'Workspace',device_name:'Mac',directory_id:identities.Repo.directory_id});
    await db.write(sql=>{
      sql.run('INSERT INTO workspaces(id,device_id,user_id,canonical_root_hash) VALUES(?,?,?,?)',['wsp_test',dev.device_id,owner.id,identities.Repo.root_hash]);
      sql.run('INSERT INTO workspace_locations VALUES(?,?,?,?)',[dev.device_id,owner.id,identities.Repo.root_hash,'wsp_test']);
      sql.run('INSERT INTO cave_workspace_bindings VALUES(?,?,?,?,?)',[cave.id,owner.id,'wsp_test',dev.device_id,new Date().toISOString()]);
    });
    expect(resolveExecutionTarget(f.store,db,owner.id,ref,Date.now()).binding).toBe('needs_binding');
    const matched = await publish({...meta,root_hashes:{Repo:{...identities.Repo,cave_id:cave.id}}});
    expect(resolveExecutionTarget(f.store,db,owner.id,{...ref,snapshot_id:matched},Date.now())).toMatchObject({binding:'bound',workspace_id:'wsp_test'});
    const elsewhere = await publish({...meta,root_hashes:{Repo:{...identities.Repo,cave_id:'cav_01ARZ3NDEKTSV4RRFFQ69G5FAV'}}});
    expect((await f.call(select(elsewhere),200,owner.token)).items.find((r:any)=>r.name==='Repo').actions).toEqual([]);
    await db.write(sql=>sql.run('UPDATE workspaces SET canonical_root_hash=NULL WHERE id=?',['wsp_test']));
    const legacy = await publish(meta);
    expect((await f.call(select(legacy),200,owner.token)).items.find((r:any)=>r.name==='Repo').actions).toEqual([]);
    const bad = await publish({...meta,codex_release:{...claim,sha256:'c'.repeat(64)}});
    expect((await f.call(select(bad),200,owner.token)).agent_release).toBeNull();
    await f.store.system.write(sql=>sql.run("UPDATE agent_releases SET status='disabled' WHERE id=?",[claim.id]));
    expect(currentTargetRelease(f.store,db,owner.id,dev.device_id,Date.now(),claim)).toBeNull();
  } finally { await f.close(); }
});
