import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { caveFlowFixture } from './cave-flow-fixture';

test('cave delegation is pinned to the accepting member, device and canonical execution root', async () => {
  const f = await caveFlowFixture();
  try {
    const { call, tenantId } = f;
    const owner = await f.member('issuer',tenantId), worker = await f.member('executor',tenantId);
    await f.enable('lntn');
    const db = f.store.tenant(tenantId);
    const device = await call('devices',201,worker.token,{name:'work',os:'linux',arch:'x64'});
    const otherDevice = await call('devices',201,worker.token,{name:'other',os:'linux',arch:'x64'});
    const workspace = 'wsp_' + 'a'.repeat(32), legacy = 'wsp_' + 'b'.repeat(32);
    const root = createHash('sha256').update('/work/review').digest('hex');
    const alias = createHash('sha256').update('/work/alias').digest('hex');
    // Model, lease and pre-existing workspace rows isolate the delegation authorization check.
    await db.write(sql => {
      sql.run(`UPDATE policy_effective SET document_json=json_set(document_json,'$.hot.allowed_models_json','["model"]')
        WHERE scope='member' AND subject_id=?`,[worker.id]);
      sql.run(`INSERT INTO leases(id,device_id,user_id,budget_milli,expires_at,status) VALUES ('lease',?,?,1000,?,'active')`,
        [device.device_id,worker.id,new Date(Date.now()+3600000).toISOString()]);
      sql.run('INSERT INTO workspaces(id,device_id,user_id,canonical_root_hash) VALUES (?,?,?,?),(?,?,?,NULL)',
        [workspace,device.device_id,worker.id,root,legacy,device.device_id,worker.id]);
      sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)',
        [device.device_id,worker.id,alias,workspace]);
    });
    const source = randomUUID(), excerpt = '共享的工作材料', privateText = 'private-'+randomUUID();
    await f.report(owner.token,'darwin',[{id:source,agent:'codex',content:privateText+' '+excerpt}]);
    const cave = await call('caves',201,owner.token,{title:'工作根验证',template:'review',invitee_ids:[worker.id],
      source:{session_id:source,seq:2,excerpt}});
    await call('caves/'+cave.id+'/accept-invite',200,worker.token,{});
    const task = await call('member-tasks',201,owner.token,{title:'评审',assignee_id:worker.id,cave_id:cave.id});
    const path = 'member-tasks/'+task.id;
    const claim = await call(path+'/claim',200,worker.token,{revision:task.revision});
    const grant = await call(path+'/delegations',201,worker.token,{agent:'codex',budget_milli:100,revision:claim.revision});
    const edge = 'edge/task-delegations/'+grant.id, sid = randomUUID();
    const bind = (token: string, status: number, hash?: string) => call(edge+'/bind',status,token,
      {session_id:sid,agent:'codex',root_hash:hash});
    await bind(device.device_token,403,root);
    await call('caves/'+cave.id+'/workspaces',200,worker.token,{workspace_id:legacy});
    await bind(device.device_token,403,alias);
    await call('caves/'+cave.id+'/workspaces',200,worker.token,{workspace_id:workspace});
    for (const digest of [undefined,alias,'bad']) await bind(device.device_token,403,digest);
    await bind(otherDevice.device_token,403,root);
    const bound = await bind(device.device_token,200,root);
    expect(bound.workspace_id).toBe(workspace);
    expect(bound.cave).toEqual({id:cave.id,template:'review',template_version:1,rules:cave.rules,excerpt});
    expect(JSON.stringify(bound)).not.toContain(source);
    expect(JSON.stringify(bound)).not.toContain(privateText);
    await bind(device.device_token,403,alias);
    expect((await bind(device.device_token,200,root)).workspace_id).toBe(workspace);
    expect(db.get(`SELECT count(*) AS n FROM audit WHERE action='cave.excerpt.read' AND actor=? AND target=?
      AND json_extract(detail_json,'$.purpose')='delegation.bind'`,[worker.id,cave.id])).toEqual({n:2});
    expect((await call(path+'/delegations',200,owner.token)).items[0]).not.toHaveProperty('workspace_id');
    const native = randomUUID();
    const reserve = (id: string, status: number, nonce = randomUUID()) => call(edge+'/reserve',status,device.device_token,
      {session_id:sid,native_session_id:native,request_id:id,reservation_nonce:nonce,
        model_id:'model',lease_id:'lease',reserved_milli:20});
    await reserve('first',200);
    const unsent = randomUUID();
    await reserve('unsent',200,unsent);
    const result = {session_id:sid,content:'done'};
    // Withdraw the execution workspace between two authorized operations.
    await db.write(sql => sql.run('DELETE FROM cave_workspace_bindings WHERE cave_id=? AND workspace_id=?',[cave.id,workspace]));
    await reserve('after-withdrawal',403);
    await call(edge+'/result',403,device.device_token,result);
    expect(db.get("SELECT count(*) AS n FROM idempotency WHERE scope LIKE 'task.reserve:%' AND json_extract(payload_json,'$.state')='held'")).toEqual({n:2});
    const cancel = (request_id: string, reservation_nonce: string, status: number) => call(edge+'/cancel-unstarted',status,
      device.device_token,{session_id:sid,request_id,reservation_nonce});
    await cancel('unsent',randomUUID(),409);
    await cancel('never-requested',randomUUID(),403);
    await cancel('unsent',unsent,200);
    expect(db.get("SELECT count(*) AS n FROM idempotency WHERE scope LIKE 'task.reserve:%' AND json_extract(payload_json,'$.state')='cancelled'")).toEqual({n:1});
    await call('caves/'+cave.id+'/workspaces',200,worker.token,{workspace_id:workspace});
    expect((await call(edge+'/result',200,device.device_token,result)).sha256).toHaveLength(64);
    // Losing membership also denies access to an already written result and its retransmission.
    await db.write(sql => sql.run("UPDATE cave_members SET status='invited',joined_at=NULL WHERE cave_id=? AND user_id=?", [cave.id,worker.id]));
    await call(path+'/delegations',404,worker.token);
    await call(path+'/delegations/'+grant.id+'/result',404,worker.token);
    await call(edge+'/result',404,device.device_token,result);
  } finally { await f.close(); }
},20000);

test('publishing an excerpt fixes its current audience when the source owner loses sharing permission', async () => {
  const f = await caveFlowFixture();
  try {
    const { call, tenantId } = f;
    const owner = await f.member('publisher',tenantId), joined = await f.member('joined',tenantId);
    const pending = await f.member('pending',tenantId), later = await f.member('later',tenantId);
    await f.enable();
    const sid = randomUUID();
    await f.report(owner.token,'darwin',[{id:sid,agent:'claude-code',content:'private excerpt'}]);
    const cave = await call('caves',201,owner.token,{title:'分享授权',template:'discussion',
      invitee_ids:[joined.id,pending.id],source:{session_id:sid,seq:2,excerpt:'excerpt'}});
    const path = 'caves/'+cave.id;
    await call(path+'/accept-invite',200,joined.token,{});
    const db = f.store.tenant(tenantId);
    await db.write(sql => sql.run(`UPDATE policy_effective SET document_json=json_set(document_json,
      '$.hot.runtime_rules_json','{"session.share":false}') WHERE scope='member' AND subject_id=?`,[owner.id]));
    expect((await call(path,200,owner.token)).actions).not.toContain('invite');
    expect((await call(path,200,pending.token)).actions).not.toContain('accept_invite');
    await call(path+'/invitations',403,owner.token,{user_id:later.id});
    await call(path+'/accept-invite',403,pending.token,{});
    await call(path+'/invitations',200,owner.token,{user_id:pending.id});
    expect((await call(path+'/accept-invite',200,joined.token,{})).excerpt).toBe('excerpt');
    await db.write(sql => {
      sql.run(`UPDATE policy_effective SET document_json=json_set(document_json,
        '$.hot.runtime_rules_json','{"session.share":true}') WHERE scope='member' AND subject_id=?`,[owner.id]);
      sql.run("UPDATE members SET status='disabled' WHERE user_id=?",[owner.id]);
    });
    await call(path+'/accept-invite',403,pending.token,{});
    expect((await call(path,200,joined.token)).excerpt).toBe('excerpt');
  } finally { await f.close(); }
},20000);
