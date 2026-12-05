import {expect,test} from 'bun:test';
import { randomUUID } from 'node:crypto';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';
import { seedQualifiedCodex } from './lntn-target-fixture';

test('self execution pins one material revision, device, directory, release and budget through result recovery',async()=>{
  const f=await caveFlowFixture();
  try {
    const {call,tenantId}=f;
    const owner=await f.member('self-owner',tenantId), other=await f.member('self-observer',tenantId);
    const {platformToken,release}=await f.enable('lntn');
    const host=await seedQualifiedCodex(f.store);
    await cavePublisher(f.url,tenantId,platformToken).sign([release.id],['codex'],{'lease.budget':1000});
    const dev=await call('devices',201,owner.token,{name:'Mac',os:'darwin',arch:'arm64'});
    const wrong=await call('devices',201,owner.token,{name:'Mac 2',os:'darwin',arch:'arm64'});
    const cave=await call('caves',201,owner.token,{title:'work',template:'personal'});
    const identity = {root_hash:'a'.repeat(64),directory_id:'b'.repeat(64)};
    const upload=await fetch(new URL('/v1/edge/lntn/directories',f.url),{method:'POST',headers:{
      Authorization:'Bearer '+dev.device_token,'Content-Type':'application/json','X-OneX-Device-Id':dev.device_id},
      body:JSON.stringify({root_name:'Projects',names:['review'],captured_at_ms:Date.now(),codex_release:host,root_hashes:{review:identity}})});
    expect(upload.status).toBe(201);
    const {snapshot_id}=await upload.json() as {snapshot_id:string};
    const body={agent:'codex',device_id:dev.device_id,cave_id:cave.id,snapshot_id,relative_path:'review',
      title:'Review materials',description:'材料'.repeat(2048),release_id:host.id,...identity,budget_milli:101,bind_if_missing:false};
    const base='lntn/self-requests';
    expect((await call('member-tasks',200,owner.token)).actions).toContain('list_self_requests');
    const key=randomUUID(),draft=await call(base,201,owner.token,body,key), path=base+'/'+draft.id;
    expect(draft.actions).not.toContain('confirm');
    expect((await call(base,201,owner.token,body,key)).id).toBe(draft.id);
    await call(base,409,owner.token,{...body,title:'Other'},key);
    await call(path,404,other.token);
    expect((await call(base,200,other.token)).total).toBe(0);
    expect((await call(path,200,owner.token)).description).toBe(body.description);
    await call(path+'/confirm',409,owner.token,{revision:1});
    const patch=async (changes:object,status:number)=>{
      const res=await fetch(new URL('/v1/'+path,f.url),{method:'PATCH',headers:{
        Authorization:'Bearer '+owner.token,'Content-Type':'application/json'},body:JSON.stringify(changes)});
      expect(res.status).toBe(status);
      return await res.json() as any;
    };
    const approved=await patch({bind_if_missing:true,revision:1},200);
    expect(approved.actions).toContain('confirm');
    await call(path+'/confirm',409,owner.token,{revision:1});
    const pair=await Promise.all([1,2].map(()=>call(path+'/confirm',200,owner.token,{revision:2})));
    const id=pair[0].delegation_id;
    expect(id).toMatch(/^sdg_/);
    expect(pair[1].delegation_id).toBe(id);
    await patch({title:'replacement',revision:3},409);
    expect((await call('member-tasks',200,owner.token)).total).toBe(0);
    const db=f.store.tenant(tenantId), edge='edge/task-delegations/'+id;
    const params={...identity,agent:'codex',release_id:host.id,session_id:randomUUID(),attempt_id:'launch_first'};
    await call(edge+'/prepare',404,wrong.device_token,params);
    await call(edge+'/prepare',403,dev.device_token,{...params,directory_id:'e'.repeat(64)});
    await call(edge+'/prepare',403,dev.device_token,{...params,release_id:'changed'});
    await call(edge+'/bind',409,dev.device_token,{...params,cave_id:cave.id});
    expect(await call(edge+'/prepare',200,dev.device_token,params)).toEqual({cave_id:cave.id,bind_if_missing:true});
    expect(db.get('SELECT count(*) n FROM cave_workspace_bindings WHERE cave_id=?',[cave.id])).toEqual({n:0});
    const run={...params,cave_id:cave.id};
    const bind=await call(edge+'/bind',200,dev.device_token,run);
    expect(bind).toMatchObject({id,agent:'codex',self_request_id:draft.id,title:body.title,description:body.description});
    expect(bind.workspace_id).toMatch(/^wsp_/);
    expect((await call(path,200,owner.token)).status).toBe('bound');
    await call(edge+'/bind',200,dev.device_token,run);
    await call(edge+'/bind',409,dev.device_token,{...run,attempt_id:'another_attempt'});
    await call(edge+'/prepare',409,dev.device_token,{...params,attempt_id:'another_attempt'});
    expect(db.get('SELECT count(*) n FROM cave_workspace_bindings WHERE cave_id=?',[cave.id])).toEqual({n:1});
    // A second grant targets the same device but a different task. A stop from
    // the confirmed page remains valid after a bind advances the request revision.
    const next=await call(base,201,owner.token,{...body,bind_if_missing:true});
    const second=base+'/'+next.id;
    const sent=await call(second+'/confirm',200,owner.token,{revision:next.revision});
    const target='edge/task-delegations/'+sent.delegation_id;
    const attempt={...params,session_id:randomUUID(),attempt_id:'stop-race'};
    await call(target+'/prepare',200,dev.device_token,attempt);
    await call(target+'/bind',200,dev.device_token,{...attempt,cave_id:cave.id});
    await call(second+'/stop',409,owner.token,{revision:next.revision});
    await call(second+'/stop',409,owner.token,{revision:sent.revision+100});
    await call(second+'/stop',404,other.token,{revision:sent.revision});
    const undoKey=randomUUID();
    const stopped=await call(second+'/stop',200,owner.token,{revision:sent.revision},undoKey);
    expect(stopped.status).toBe('stopped');
    expect((await call(second+'/stop',200,owner.token,{revision:sent.revision},undoKey)).revision).toBe(stopped.revision);
    await call(target+'/reserve',403,dev.device_token,{session_id:attempt.session_id});
    expect(db.get("SELECT count(*) n FROM audit WHERE target=? AND action='lntn.self.stop'",[next.id])).toEqual({n:1});
    await db.write(sql=>{
      sql.run(`UPDATE policy_effective SET document_json=json_set(document_json,'$.hot.allowed_models_json','["model"]')
        WHERE scope='member' AND subject_id=?`,[owner.id]);
      sql.run('INSERT INTO leases(id,device_id,user_id,budget_milli,expires_at,status) VALUES(?,?,?,?,?,?)',
        ['lease',dev.device_id,owner.id,1000,new Date(Date.now()+3600000).toISOString(),'active']);
      sql.run('UPDATE lntn_directory_snapshots SET expires_at=? WHERE device_id=?',['2020',dev.device_id]);
    });
    const session_id=params.session_id, native_session_id=randomUUID();
    const hold={request_id:'req_1',session_id,native_session_id,lease_id:'lease',model_id:'model',reservation_nonce:randomUUID(),reserved_milli:100};
    await call(edge+'/reserve',404,wrong.device_token,hold);
    await call(edge+'/reserve',200,dev.device_token,hold);
    expect((await call(path,200,owner.token)).reserved_milli).toBe(100);
    await call(edge+'/reserve',403,dev.device_token,{...hold,request_id:'req_2',reserved_milli:2});
    // A change after confirmation must block new requests and the final answer.
    await db.write(sql=>sql.run("UPDATE caves SET template='review' WHERE id=?",[cave.id]));
    await call(edge+'/result',409,dev.device_token,{session_id,content:'private answer'});
    await call(edge+'/reserve',409,dev.device_token,{...hold,request_id:'another'});
    await db.write(sql=>sql.run("UPDATE caves SET template='personal' WHERE id=?",[cave.id]));
    await call(edge+'/result',200,dev.device_token,{session_id,content:'private answer'});
    await call(edge+'/result',200,dev.device_token,{session_id,content:'private answer'});
    const complete=await call(path,200,owner.token);
    expect(complete.status).toBe('completed');
    const stoppedAfter=await call(path+'/stop',200,owner.token,{revision:pair[0].revision});
    expect(stoppedAfter).toMatchObject({status:'completed',revision:complete.revision,result:complete.result});
    await call(path+'/result',404,other.token);
    expect((await call(path+'/result',200,owner.token)).content).toBe('private answer');
    await f.restart();
    const replay=await call(path+'/confirm',200,owner.token,{revision:2});
    expect(replay.delegation_id).toBe(id);
    expect(replay.actions).not.toContain('launch');
    expect(f.store.tenant(tenantId).get("SELECT count(*) n FROM audit WHERE action='lntn.self.confirm' AND target=?",[draft.id])).toEqual({n:1});
  } finally {await f.close();}
},20000);
