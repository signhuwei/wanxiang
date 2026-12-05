import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';

test('a private draft crosses human interfaces, keeps review revisions and submits exactly one task', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('draft-author',f.tenantId);
    const recipient = await f.member('draft-target',f.tenantId);
    const {platformToken} = await f.enable('lntn');
    const device = await f.call('devices',201,owner.token,{name:'draft-cli',os:'darwin',arch:'arm64'});
    const otherDevice = await f.call('devices',201,recipient.token,{name:'recipient',os:'linux',arch:'x64'});
    const memberPath = 'lntn/drafts', edgePath = 'edge/'+memberPath;
    const key = randomUUID();
    const initial = {assignee_id:recipient.id,title:'复核设计',description:'只分享这段说明'};
    const draft = await f.call(memberPath,201,owner.token,initial,key);
    expect(draft).toMatchObject({...initial,status:'draft',revision:1,task_id:null,actions:['read','edit','submit']});
    expect((await f.call(edgePath,201,device.device_token,initial,key)).id).toBe(draft.id);
    await f.call(edgePath,409,device.device_token,{...initial,title:'其他内容'},key);
    const member = memberPath+'/'+draft.id, edge = edgePath+'/'+draft.id;
    await f.call(member,404,recipient.token);
    await f.call(edge,404,otherDevice.device_token);
    expect((await f.call(memberPath,200,recipient.token)).total).toBe(0);
    expect((await f.call('member-tasks?box=inbox',200,recipient.token)).total).toBe(0);
    const summaries = await f.call(edgePath,200,device.device_token);
    expect(summaries.items).toHaveLength(1);
    expect(summaries.items[0]).not.toHaveProperty('description');
    expect((await f.call(edge,200,device.device_token)).description).toBe(initial.description);
    const inspectHeaders = {Authorization:'Bearer '+device.device_token,'OneX-Session-Id':'host'};
    expect((await fetch(new URL('/v1/'+edge,f.url),{headers:inspectHeaders})).status).toBe(403);
    expect((await fetch(new URL('/v1/'+edge,f.url),{headers:{Authorization:'Bearer '+device.device_token,
      'X-OneX-Device-Id':otherDevice.device_id}})).status).toBe(403);
    async function patch(body: object, expected: number) {
      const response = await fetch(new URL('/v1/'+edge,f.url),{method:'PATCH',body:JSON.stringify(body),
        headers:{Authorization:'Bearer '+device.device_token,'Content-Type':'application/json'}});
      expect(response.status).toBe(expected);
      return await response.json() as any;
    }
    expect((await patch({revision:1,description:'选定的最新内容'},200)).revision).toBe(2);
    expect((await patch({revision:1,description:'选定的最新内容'},200)).revision).toBe(2);
    await patch({revision:1,description:'过期修改'},409);
    await patch({revision:2,source_session_id:'private'},422);
    await f.call(member+'/submit',409,owner.token,{revision:1});
    const originalDb = f.store.tenant(f.tenantId);
    await originalDb.write(sql => sql.run("CREATE TRIGGER fail_draft BEFORE UPDATE OF task_id ON lntn_drafts BEGIN SELECT RAISE(ABORT,'fixture'); END"));
    await f.call(member+'/submit',500,owner.token,{revision:2});
    expect(originalDb.get('SELECT count(*) AS n FROM member_tasks')).toEqual({n:0});
    expect(originalDb.get("SELECT task_id,revision FROM lntn_drafts WHERE id=?",[draft.id])).toEqual({task_id:null,revision:2});
    await originalDb.write(sql => sql.run('DROP TRIGGER fail_draft'));
    const results = await Promise.all([
      f.call(member+'/submit',200,owner.token,{revision:2}),
      f.call(edge+'/submit',200,device.device_token,{revision:2}),
    ]);
    const task = results[0].task_id as string;
    expect(results[1]).toMatchObject({status:'submitted',task_id:task,revision:3,actions:['read']});
    expect((await f.call('member-tasks?box=inbox',200,recipient.token)).total).toBe(1);
    expect(await f.call('member-tasks/'+task,200,recipient.token)).toMatchObject({description:'选定的最新内容'});
    await f.restart();
    expect((await f.call(edge+'/submit',200,device.device_token,{revision:2})).task_id).toBe(task);
    const db = f.store.tenant(f.tenantId);
    expect(db.get("SELECT count(*) AS n FROM audit WHERE action='member_task.create' AND target=?",[task])).toEqual({n:1});
    expect(db.get("SELECT count(*) AS n FROM audit WHERE action='lntn.draft.submit' AND target=?",[draft.id])).toEqual({n:1});
    expect(db.get("SELECT count(*) AS n FROM audit WHERE action='lntn.draft.read' AND target=?",[draft.id])).toEqual({n:8});

    const another = await f.call(memberPath,201,owner.token,initial);
    await cavePublisher(f.url,f.tenantId,platformToken).sign([],['codex']);
    await f.call(memberPath,403,owner.token);
    await f.call(edge+'/submit',403,device.device_token,{revision:2});
    await f.call(memberPath+'/'+another.id+'/submit',403,owner.token,{revision:1});
    expect(db.get('SELECT count(*) AS n FROM member_tasks')).toEqual({n:1});
  } finally { await f.close(); }
});

test('draft content changes revoke explicit session inspection and submission checks the current cave template', async () => {
  const f = await caveFlowFixture();
  try {
    const owner = await f.member('draft-inspector',f.tenantId);
    const recipient = await f.member('draft-member',f.tenantId);
    await f.enable('lntn');
    const sid = randomUUID();
    const workspace = await f.report(owner.token,'darwin',[{id:sid,agent:'codex',content:'仅本人可见'}]);
    const cave = await f.call('caves',201,owner.token,{title:'review',template:'review',invitee_ids:[recipient.id]});
    const path = 'caves/'+cave.id;
    await f.call(path+'/accept-invite',200,recipient.token,{});
    await f.call(path+'/workspaces',200,owner.token,{workspace_id:workspace});
    const body = {assignee_id:recipient.id,title:'材料',description:'显式选择的段落',cave_id:cave.id,inspect_session_id:sid};
    const created = await f.call('lntn/drafts',201,owner.token,body);
    expect(created.inspect_session_id).toBe(sid);
    const only = await f.call('lntn/drafts?cave_id='+cave.id,200,owner.token);
    expect(only.total).toBe(1);
    const updated = await fetch(new URL('/v1/lntn/drafts/'+created.id,f.url),{method:'PATCH',
      headers:{Authorization:'Bearer '+owner.token,'Content-Type':'application/json'},body:JSON.stringify({revision:1,description:'新说明'})});
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({revision:2,inspect_session_id:null});
    const current = await f.call(path,200,owner.token);
    await f.call(path+'/template',200,owner.token,{template:'discussion',revision:current.revision});
    const blocked = await f.call('lntn/drafts?cave_id='+cave.id,200,owner.token);
    expect(blocked.actions).toEqual([]);
    expect(blocked.items[0].actions).toEqual(['read','edit']);
    expect((await f.call('member-tasks?cave_id='+cave.id,200,owner.token)).actions).toContain('list_member_task_drafts');
    await f.call('lntn/drafts/'+created.id+'/submit',403,owner.token,{revision:2});
    expect((await f.call('member-tasks?box=inbox',200,recipient.token)).total).toBe(0);
  } finally { await f.close(); }
});
