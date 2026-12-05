import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { caveFlowFixture } from './cave-flow-fixture';

test('a selected private excerpt starts a cave once; two workspaces and a reviewed task keep their own identities after restart', async () => {
  const f = await caveFlowFixture();
  try {
    const {call,tenantId}=f;
    const issuer=await f.member('issuer',tenantId), worker=await f.member('worker',tenantId), bystander=await f.member('reader',tenantId);
    const src=randomUUID(), other=randomUUID(), workerSid=randomUUID();
    const excerpt='请审核十二和十八的合计。', privateMarker='private-'+randomUUID();
    const source={session_id:src,seq:2,excerpt};
    const mac=await f.report(issuer.token,'darwin',[{id:src,agent:'codex',content:privateMarker+' '+excerpt},
      {id:other,agent:'claude-code',content:'另一个私有会话 '+privateMarker}]);
    const linux=await f.report(worker.token,'linux',[{id:workerSid,agent:'codex',content:'执行人的私有上下文'}]);
    expect(mac).not.toBe(linux);
    expect(await call('caves',200,issuer.token)).toMatchObject({items:[],total:0,actions:[]});
    await call('caves',403,issuer.token,{title:'尚未启用',template:'review'});
    const {release,platformToken}=await f.enable('lntn');
    for (const who of [issuer,worker,bystander]) expect(await call('caves',200,who.token)).toMatchObject({total:0,actions:['create']});
    const events='observe/sessions/'+src+'/events';
    const original=await call(events,200,issuer.token);
    expect(original.items.some((row:any)=>row.kind==='user_message' && row.payload.content.includes(privateMarker))).toBe(true);
    await call(events,404,worker.token);

    const occurred='2026-01-04T03:02:01.000Z';
    const intent={title:'跨机评审',template:'review',occurred_at:occurred,source,invitee_ids:[worker.id]};
    await call('caves',422,issuer.token,intent,null);
    await call('caves',422,issuer.token,{...intent,source:{...source,excerpt:'不是来自选中原文'}});
    await call('caves',404,worker.token,{...intent,source,invitee_ids:[]});
    const key=randomUUID();
    const create=()=>call('caves',201,issuer.token,intent,key);
    const [created,replayed]=await Promise.all([create(),create()]);
    expect(replayed.id).toBe(created.id);
    expect(created).toMatchObject({title:intent.title,template:'review',template_version:1,creator_id:issuer.id,
      membership:'creator',excerpt,source:{session_id:src,seq:2},occurred_at:occurred});
    expect(created.members).toHaveLength(2);
    expect(created.workspaces).toHaveLength(0);
    expect(Date.parse(created.created_at)).toBeGreaterThan(Date.parse(occurred));
    await call('caves',409,issuer.token,{...intent,title:'另一项意图'},key);
    const path='caves/'+created.id;
    const invited=await call(path,200,worker.token);
    expect(invited).toMatchObject({membership:'invited',actions:['read','accept_invite']});
    for(const field of ['excerpt','source','members','workspaces']) expect(invited).not.toHaveProperty(field);
    expect((await call('caves',200,bystander.token)).items).toHaveLength(0);
    await call(path,404,bystander.token);

    await call(path+'/workspaces',403,worker.token,{workspace_id:linux});
    const accepted=await call(path+'/accept-invite',200,worker.token,{});
    expect(accepted).toMatchObject({membership:'member',excerpt,source:null});
    expect(JSON.stringify(accepted)).not.toContain(privateMarker);
    expect(JSON.stringify(accepted)).not.toContain(src);
    await call(events,404,worker.token);
    await call('observe/sessions/'+other+'/events',404,worker.token);
    await call('observe/sessions/'+workerSid+'/events',404,issuer.token);
    const bind=(who:string,workspace_id:string)=>call(path+'/workspaces',200,who,{workspace_id});
    await call(path+'/workspaces',404,worker.token,{workspace_id:mac});
    await bind(issuer.token,mac);
    const bound=await bind(worker.token,linux);
    expect(bound.workspaces.map((item:any)=>item.id)).toEqual([linux]);
    expect((await bind(worker.token,linux)).workspaces).toHaveLength(1);

    const otherCave=await call('caves',201,issuer.token,{title:'同一目录的另一项评审',template:'review'});
    expect(otherCave.source).toBeNull();
    expect(otherCave.workspaces).toHaveLength(0);
    await call('caves/'+otherCave.id+'/workspaces',200,issuer.token,{workspace_id:mac});
    expect(otherCave.id).not.toBe(created.id);
    await call('caves/'+otherCave.id,404,worker.token);

    const task=await call('member-tasks',201,issuer.token,{assignee_id:worker.id,title:'核实金额',cave_id:created.id});
    const bare=await call('member-tasks',201,issuer.token,{assignee_id:worker.id,title:'普通网页任务'});
    expect(bare.cave_id??null).toBeNull();
    const taskPath='member-tasks/'+task.id;
    const claim=await call(taskPath+'/claim',200,worker.token,{revision:task.revision});
    const submitted=await call(taskPath+'/deliver',200,worker.token,{revision:claim.revision,content:'12 + 18 = 30'});
    const signed=await call(taskPath+'/accept',200,issuer.token,{revision:submitted.revision,delivery_version:submitted.delivery_version});
    expect(signed.cave_id).toBe(created.id);
    expect(signed.receipt).toBeTruthy();
    await call(taskPath,404,bystander.token);
    await f.restart();
    const restored=await create();
    expect([restored.id,restored.occurred_at,restored.created_at]).toEqual([created.id,occurred,created.created_at]);
    const detail=await call(path,200,issuer.token);
    expect(detail.members).toHaveLength(2);
    expect(detail.workspaces.map((item:any)=>item.id)).toEqual([mac]);
    expect((await call(path,200,worker.token)).workspaces.map((item:any)=>item.id)).toEqual([linux]);
    expect((await call('caves',200,issuer.token)).total).toBe(2);
    expect((await call('member-tasks?cave_id='+created.id,200,worker.token)).items.map((t:any)=>t.id)).toEqual([task.id]);
    expect((await call('member-tasks?cave_id='+otherCave.id,200,issuer.token)).total).toBe(0);
    expect((await call(taskPath,200,issuer.token)).receipt).toEqual(signed.receipt);
    expect((await call(events,200,issuer.token)).items).toEqual(original.items);
    await call(events,404,worker.token);
    const db=f.store.tenant(tenantId);
    expect(db.get<{n:number}>("SELECT count(*) n FROM audit WHERE action='cave.excerpt.read'")!.n).toBeGreaterThan(0);
    await call(path+'/template',403,worker.token,{template:'discussion',revision:detail.revision});
    const changed=await call(path+'/template',200,issuer.token,{template:'discussion',revision:detail.revision});
    expect(changed).toMatchObject({id:created.id,excerpt,template:'discussion'});
    expect(changed.actions).not.toContain('create_task');
    expect(changed.rules.instructions.length).toBeGreaterThan(0);
    await call('member-tasks',403,issuer.token,{title:'讨论阶段的新派工',assignee_id:worker.id,cave_id:created.id});
    expect((await call('member-tasks?cave_id='+created.id,200,worker.token)).actions).not.toContain('create_member_task');
    expect((await call(taskPath,200,issuer.token)).receipt).toEqual(signed.receipt);
    await call(path+'/template',409,issuer.token,{template:'review',revision:detail.revision});
    const back=await call(path+'/template',200,issuer.token,{template:'review',revision:changed.revision});
    expect(back.actions).toContain('create_task');
    const rulePath='cave-creation-rule';
    const rule=await call(rulePath,200,issuer.token);
    expect(rule.enabled).toBe(false);
    const enabled=await call(rulePath,200,issuer.token,{enabled:true,revision:rule.revision});
    await call(rulePath,409,issuer.token,{enabled:false,revision:rule.revision});
    const barePath='member-tasks/'+bare.id;
    const begun=await call(barePath+'/claim',200,worker.token,{revision:bare.revision});
    const delivered=await call(barePath+'/deliver',200,worker.token,{revision:begun.revision,content:'人工复核'});
    const reviewKey=randomUUID();
    const accept=()=>call(barePath+'/accept',200,issuer.token,{
      revision:delivered.revision,delivery_version:delivered.delivery_version},reviewKey);
    await Promise.all([accept(),accept()]);
    const automatic=(await call('caves',200,issuer.token)).items.find((item:{title:string})=>item.title===bare.title);
    const autoDetail=await call('caves/'+automatic.id,200,issuer.token);
    expect(autoDetail.origin).toEqual({kind:'task_accepted',task_id:bare.id,rule_revision:enabled.revision});
    expect(autoDetail.members).toHaveLength(1);
    await call('caves/'+automatic.id,404,worker.token);
    expect((await call('caves',200,issuer.token)).total).toBe(3);
    await call(rulePath,200,issuer.token,{enabled:false,revision:enabled.revision});
    const policyPath='platform/policy/contracts/'+tenantId;
    const head=await call(policyPath,200,platformToken);
    await call(policyPath+'/signatures',201,platformToken,{expected_platform_revision:head.platform_revision,
      expected_policy_revision:head.policy_revision,base_revision:head.platform_revision,reason:'Human-only workspace',
      entries:Object.entries({'access.agents':[],'access.tools':[release.id],'session.share':false,'seats.limit':10})
        .map(([id,adjustment])=>({clause_ref:{id,version:1},template_ref:null,adjustment}))});
    const discussion=await call('caves',201,bystander.token,{title:'纯网页讨论',template:'discussion'});
    expect(discussion.workspaces).toEqual([]);
    await call('caves',403,issuer.token,{...intent,title:'撤销分享后发布另一条摘录'});
    await call('platform/tool-releases/'+release.id+'/disable',200,platformToken,{revision:release.revision});
    expect((await call('caves',200,issuer.token)).actions).toEqual([]);
    await call(path,403,issuer.token);
    await call(taskPath,403,worker.token);
    await call('caves',403,issuer.token,intent,key);
    expect((await call('member-tasks',200,issuer.token)).items.map((item:{id:string})=>item.id)).toContain(bare.id);
    expect((await call('member-tasks',200,issuer.token)).items.map((item:{id:string})=>item.id)).not.toContain(task.id);
    expect((await call(barePath,200,issuer.token)).status).toBe('accepted');
    expect((await call(events,200,issuer.token)).items).toEqual(original.items);
  } finally {await f.close();}
},30_000);
