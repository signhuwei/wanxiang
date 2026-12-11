import { enableLntnPackage } from './cave-package-fixture';
import { expect, test } from 'bun:test';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server';
import { seedTenant } from '../src/seed';
import { MemoryPresence } from '../src/presence';
import { seedWorkMember, seedWorkModel } from './member-work-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

test('one device binds an authorized task, concurrent requests reserve once, durable WS usage settles after stop', async () => {
  const dir = await mkdtemp(join(tmpdir(),'onex-paid-work-'));
  let loginCode = '';
  const app = await createServer({deliverCode:(_target,code)=>{loginCode=code;}, dataDir:dir,hostname:'127.0.0.1',port:0,tenantCacheSize:2,heartbeatMs:15000,
    commit:'test',codeSecret:crypto.randomUUID(),presence:new MemoryPresence()});
  let ws: ReturnType<typeof connectDeviceSocket> | undefined;
  const request = async (path: string, token?: string, body?: object) => {
    const response = await fetch(new URL('/v1'+path,app.server.url),{method:body?'POST':'GET',headers:{
      'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},body:body && JSON.stringify(body)});
    return {status:response.status,data:await response.json() as any};
  };
  try {
    const {tenantId} = await seedTenant(app.store,{target:'owner@example.test',platformAdmin:true});
    const db = app.store.tenant(tenantId);
    await db.write(sql => {
      sql.run(`UPDATE contract SET allowed_agents_json='["codex"]', allowed_models_json='["mod_a"]'`);
      sql.run("INSERT INTO ledger(id,kind,amount_milli,at) VALUES('led_seed','topup',50000,?)",[new Date().toISOString()]);
    });
    async function member(name: string) {
      const account = await seedWorkMember(app.store,tenantId,name);
      const login = await request('/auth/password-login',undefined,{tenant:tenantId,username:name,password:account.password,kind:'desktop'});
      expect(login.status).toBe(200);
      return {...account,token:login.data.token};
    }
    const issuer = await member('issuer'), worker = await member('executor'), other = await member('observer');
    const target='owner@example.test';
    await request('/auth/code',undefined,{target});
    const platform=await request('/auth/login',undefined,{target,code:loginCode,kind:'web'});
    await seedWorkModel(app.store,'mod_a');
    await enableLntnPackage(app,tenantId,platform.data.token,{'access.models':['mod_a'],'lease.budget':1000});
    const caveId = 'cav_usage_attribution'
    await db.write(sql => {
      const stamp = new Date().toISOString()
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES(?,?,?,'review',1,?,?)`, [caveId, issuer.id, 'Usage attribution', stamp, stamp])
      sql.run(`INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES
        (?,?, 'creator',?,?),(?,?, 'member',?,?)`,
        [caveId, issuer.id, stamp, stamp, caveId, worker.id, stamp, stamp])
    });
    const assigned = await request('/member-tasks',issuer.token,
      {title:'检查三份凭据',assignee_id:worker.id,description:'返回合计',cave_id:caveId});
    expect(assigned.status).toBe(201);
    // The work item shares the migrated task id; the delegation carries it from
    // the launch receipt so usage is attributed to both the work item and its cave.
    await db.write(sql => {
      const stamp = new Date().toISOString()
      sql.run(`INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,title,body,status,created_at,updated_at)
        VALUES(?,?,'member',?,?,?,'返回合计','running',?,?)`,
        [assigned.data.id, issuer.id, worker.id, caveId, '检查三份凭据', stamp, stamp])
    });
    const task = '/member-tasks/'+assigned.data.id;
    const claimed = await request(task+'/claim',worker.token,{revision:1});
    const grants = task+'/delegations';
    const params={revision:claimed.data.revision,agent:'codex',budget_milli:100};
    expect((await request(grants,other.token)).status).toBe(404);
    expect((await request(grants,issuer.token,params)).status).toBe(403);
    const created = await request(grants,worker.token,params);
    expect(created.status).toBe(201);
    expect(created.data.work_item_id).toBe(assigned.data.id);
    expect(db.get('SELECT work_item_id FROM task_delegations WHERE id=?',[created.data.id]))
      .toEqual({work_item_id:assigned.data.id});
    const id = created.data.id;
    const device = (await request('/devices',worker.token,{name:'worker',os:'darwin',arch:'arm64'})).data;
    const wrong = (await request('/devices',worker.token,{name:'other-device',os:'darwin',arch:'arm64'})).data;
    const edge = '/edge/task-delegations/'+id;
    const session_id=crypto.randomUUID(), native_session_id=crypto.randomUUID();
    const root_hash=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
    const workspaceId = 'wsp_usage_attribution';
    await db.write(sql => {
      sql.run('INSERT INTO workspaces(id,device_id,user_id,canonical_root_hash) VALUES(?,?,?,?)',
        [workspaceId, device.device_id, worker.id, root_hash]);
      sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',
        [device.device_id, worker.id, root_hash, workspaceId]);
      sql.run('INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at) VALUES(?,?,?,?,?)',
        [caveId, worker.id, workspaceId, device.device_id, new Date().toISOString()]);
    });
    // A cave-less delegation still runs in a workspace; the root hash is what
    // makes its usage attributable (contracts/work-item.md §2.6).
    expect((await request(edge+'/bind',device.device_token,{session_id,agent:'codex'})).status).toBe(403);
    expect((await request(edge+'/bind',device.device_token,{session_id,agent:'codex',root_hash,work_item_id:'wi_missing'})).status).toBe(404);
    const bound = await request(edge+'/bind',device.device_token,
      {session_id,agent:'codex',root_hash});
    expect(bound.data).toMatchObject({id,device_id:device.device_id,title:assigned.data.title,description:'返回合计',session_id,
      work_item_id:assigned.data.id, workspace_id:workspaceId, cave: { id: caveId }});
    expect(db.get(`SELECT d.work_item_id,i.cave_id FROM task_delegations d
      JOIN work_items i ON i.id=d.work_item_id WHERE d.id=?`,[id]))
      .toEqual({work_item_id:assigned.data.id,cave_id:caveId});
    expect((await request(edge+'/bind',wrong.device_token,{session_id,agent:'codex',root_hash})).status).toBe(403);
    ws=connectDeviceSocket(app.server.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',device.device_token);
    await ws.hello({capabilities:[]});
    const lease=await ws.nextOf('lease');
    const reservation_nonce = crypto.randomUUID();
    const reserve=(request_id:string,size:number,sid=native_session_id)=>request(edge+'/reserve',device.device_token,
      {session_id,native_session_id:sid,request_id,reservation_nonce,reserved_milli:size,model_id:'mod_a',lease_id:lease.lease_id});
    const cancel=(request_id:string,nonce:string=reservation_nonce)=>request(edge+'/cancel-unstarted',device.device_token,
      {session_id,request_id,reservation_nonce:nonce});
    const current=()=>request(grants,worker.token).then(r=>r.data);
    expect((await cancel('late_reserve')).status).toBe(200);
    expect((await reserve('late_reserve',100)).status).toBe(409);
    expect((await reserve('lost_response',100)).status).toBe(200);
    expect((await cancel('lost_response',crypto.randomUUID())).status).toBe(409);
    expect((await current()).items[0].reserved_milli).toBe(100);
    expect((await cancel('lost_response')).status).toBe(200);
    expect((await cancel('lost_response')).status).toBe(200);
    expect((await current()).items[0].reserved_milli).toBe(0);
    expect((await reserve('lost_response',100)).status).toBe(409);
    const pairs = await Promise.all([reserve('req_left',80),reserve('req_right',80)]);
    expect(pairs.map(r=>r.status).sort()).toEqual([200,403]);
    const first = pairs.find(r=>r.status===200)!.data.request_id;
    expect((await reserve(first,80)).status).toBe(409);
    expect((await reserve('req_mismatch',10,crypto.randomUUID())).status).toBe(403);
    expect((await reserve('req_unknown',20)).status).toBe(200);
    expect((await current()).items[0]).toMatchObject({reserved_milli:100,used_milli:0});
    const stop=await request(grants+'/'+id+'/stop',issuer.token,{revision:(await current()).revision});
    expect(stop.status).toBe(200);
    expect((await reserve('req_after',1)).status).toBe(403);
    const usage={seq:1,request_id:first,lease_id:lease.lease_id,session_id:native_session_id,provider_id:'prv_test',
      model_id:'mod_a',model:'fixture',complete:true,status:'ok',at:new Date().toISOString(),
      input_tokens:22,output_tokens:3,cache_read_tokens:0,cache_write_tokens:0,cost_milli:25};
    ws.send({type:'usage',id:'complete',batch:[usage]});
    expect(await ws.nextOf('events_ack')).toMatchObject({ack_seq:1});
    expect(db.get('SELECT work_item_id,cave_id FROM usage WHERE request_id=?',[first]))
      .toEqual({work_item_id:assigned.data.id,cave_id:caveId});
    ws.send({type:'usage',id:'unknown',batch:[{...usage,seq:2,request_id:'req_unknown',complete:false,cost_milli:3,status:'client_cancelled'}]});
    expect(await ws.nextOf('events_ack')).toMatchObject({ack_seq:2});
    ws.send({type:'usage',id:'replay',batch:[usage]});
    expect(await ws.nextOf('events_ack')).toMatchObject({ack_seq:2});
    expect((await current()).items[0]).toMatchObject({used_milli:25,reserved_milli:20,overage_milli:0,actions:[]});
    expect((await cancel(first)).status).toBe(409);
    expect((await cancel('req_unknown')).status).toBe(409);
    expect(db.get("SELECT count(*) n FROM idempotency WHERE scope LIKE 'task.reserve:%'")).toEqual({n:4});
    // A receipt arriving after an erroneous cancellation still counts against this grant.
    ws.send({type:'usage',id:'late-usage',batch:[{...usage,seq:3,request_id:'lost_response',cost_milli:4}]});
    expect(await ws.nextOf('events_ack')).toMatchObject({ack_seq:3});
    expect((await current()).items[0]).toMatchObject({used_milli:29,reserved_milli:20});
    expect((await cancel('lost_response')).status).toBe(409);
    const second=(await request(grants,worker.token,{...params,revision:(await current()).revision})).data;
    const secondEdge = '/edge/task-delegations/'+second.id;
    const sid2 = crypto.randomUUID();
    const bind2 = await request(secondEdge+'/bind',device.device_token,{session_id:sid2,agent:'codex',root_hash});
    expect(bind2.status).toBe(200);
    const resultBody = {session_id:sid2,content:'最终合计 25'};
    expect((await request(secondEdge+'/result',device.device_token,resultBody)).status).toBe(403);
    const next = await request(secondEdge+'/reserve',device.device_token,{session_id:sid2,native_session_id:crypto.randomUUID(),
      request_id:'req_completed',reservation_nonce:crypto.randomUUID(),model_id:'mod_a',lease_id:lease.lease_id,reserved_milli:30});
    expect(next.status).toBe(200);
    const saved = await request(secondEdge+'/result',device.device_token,resultBody);
    expect(saved.status).toBe(200);
    expect((await request(secondEdge+'/result',wrong.device_token,resultBody)).status).toBe(403);
    expect(await request(secondEdge+'/result',device.device_token,resultBody)).toEqual(saved);
    expect((await request(secondEdge+'/result',device.device_token,{...resultBody,content:'另一份答复'})).status).toBe(409);
    const resultPath=grants+'/'+second.id+'/result';
    expect((await request(resultPath,other.token)).status).toBe(404);
    expect((await request(resultPath,worker.token)).data).toMatchObject({sha256:saved.data.sha256,content:resultBody.content});
    expect(db.get("SELECT count(*) AS n FROM audit WHERE action='member_task.delegation.read_result'")).toEqual({n:1});
    expect((await current()).items[0]).toMatchObject({actions:['read_result'],result:{sha256:saved.data.sha256}});
    const third=(await request(grants,worker.token,{...params,revision:(await current()).revision})).data;
    await request(task+'/deliver',worker.token,{revision:(await current()).revision,content:resultBody.content});
    const after=await current();
    expect(after.items.find((g:{id:string})=>g.id===third.id).stopped_at).toBeString();
    expect(after.actions).toEqual([]);
  } finally { ws?.close(); await app.close(); await rm(dir,{recursive:true,force:true}); }
},20000);
