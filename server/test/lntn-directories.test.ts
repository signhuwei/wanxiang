import { expect, test } from 'bun:test';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';

test('directory snapshots are restricted to the current member, device, grant, version and lifetime', async () => {
  const f = await caveFlowFixture();
  try {
    const alice = await f.member('alice',f.tenantId), bob = await f.member('bob',f.tenantId);
    const {platformToken,release} = await f.enable('lntn');
    const dev = await f.call('devices',201,alice.token,{name:'laptop',os:'linux',arch:'x64'});
    const endpoint = 'lntn/directories', read = (snapshot:string) => endpoint+'/'+dev.device_id+'?snapshot_id='+snapshot;
    const publish = async (body: object|null, status:number, id=dev.device_id) => {
      const res = await fetch(new URL('/v1/edge/lntn/directories',f.url), {method:body?'POST':'DELETE',
        headers:{'Authorization':'Bearer '+dev.device_token,'Content-Type':'application/json','X-OneX-Device-Id':id},
        body:body ? JSON.stringify(body):undefined});
      expect(res.status).toBe(status);
      return await res.json() as any;
    };
    const body = {root_name:'项目',names:['仓库','Design'],captured_at_ms:Date.now()-100};
    await publish(body,409,'dev_wrong');
    await publish({...body,names:['../secret']},422);
    await publish({...body,root_name:'C:\\Users'},422);
    const first = await publish(body,201);
    const aliceList = await f.call(endpoint,200,alice.token);
    expect(aliceList.items[0]).toMatchObject({device_id:dev.device_id,online:false,root_name:'项目',actions:['browse']});
    expect((await f.call(endpoint,200,bob.token)).items).toHaveLength(0);
    await f.call(read(first.snapshot_id),404,bob.token);
    await f.call(read(first.snapshot_id)+'&path=../',422,alice.token);
    const page = await f.call(read(first.snapshot_id)+'&limit=1',200,alice.token);
    expect(page.items).toEqual([{name:'Design',relative_path:'Design'}]);
    expect((await f.call(read(first.snapshot_id)+'&limit=1&cursor='+page.next_cursor,200,alice.token)).items)
      .toEqual([{name:'仓库',relative_path:'仓库'}]);
    const second = await publish({...body,captured_at_ms:Date.now(),names:[]},201);
    await f.call(read(first.snapshot_id),409,alice.token);
    await f.store.tenant(f.tenantId).write(sql=>sql.run("UPDATE lntn_directory_snapshots SET expires_at='2020-01-01T00:00:00.000Z'"));
    await f.call(read(second.snapshot_id),409,alice.token);
    expect((await f.call(endpoint,200,alice.token)).items[0].actions).toEqual([]);
    const pub = cavePublisher(f.url,f.tenantId,platformToken);
    const third = await publish({...body,captured_at_ms:Date.now()},201);
    await pub.sign([],['codex']);
    await f.call(read(third.snapshot_id),403,alice.token);
    await publish({...body,captured_at_ms:Date.now()},403);
    await pub.sign([release.id],['codex']);
    await f.call(read(third.snapshot_id),409,alice.token);
    await publish(null,200);
    await publish(body,409);
    expect((await f.call(endpoint,200,alice.token)).items[0]).toMatchObject({root_name:null,actions:[]});
  } finally { await f.close() }
});
