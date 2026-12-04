import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ApiError } from '../src/api';
import { agentReleasePushRoutes } from '../src/agent-release-push';
import { agentArtifactRoutes } from '../src/agent-artifacts';
import { allowedAgentReleases, memberReleaseOffers } from '../src/agent-catalog';
import { readContract } from '../src/capability-data';
import desktopBuilds from '../src/desktop-qualifications.json';
import { hash, iso, randomToken } from '../src/credentials';
import { calculatePolicy, publishProjection, readPolicyHot, readProfile, saveProfile, type Signature } from '../src/policy-data';
import { type Definition } from '../src/policy-types';
import { seedTenant } from '../src/seed';
import { Store } from '../src/store';
import { readSalesRateSnapshots } from '../src/sales-rate-snapshots';
import { readSignedPools, writeSignedPools } from '../src/signed-routing-pools';

test.each([
  { name: 'upgrades a disabled predecessor and preserves signed terms', pilot: false },
  { name: 'keeps an active release exclusive to its pilot until the bulk push', pilot: true },
])('bulk update $name', async ({pilot})=>{
  const root=mkdtempSync(join(tmpdir(),'onex-release-push-')),store=new Store(root,1),at=Date.now();
  try {
    const {userId,tenantId}=await seedTenant(store,{target:'admin@example.test',platformAdmin:true,now:at});
    const db=store.tenant(tenantId);
    const path='/v1/platform/agent-releases/new/push',session=randomToken(), digest=hash('new-image');
    const pilotToken=randomToken(), controlToken=randomToken();
    mkdirSync(join(root,'agent-artifacts'));writeFileSync(join(root,'agent-artifacts',digest),'new-image');
    await store.system.write(sql=>{
      sql.run("INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES(?,?,NULL,'web',?)",[hash(session),userId,iso(at+3600000)]);
      for(const [id,version,os,status] of [['old','5.3.8','darwin','disabled'],['new','5.11.3','darwin','active'],
        ['windows','5.3.8','win32','active'],['future','10.0.0','darwin','active']]) {
        sql.run("INSERT INTO agent_releases(id,agent,version,os,arch,url,sha256,size,status) VALUES(?,'codex',?,?,'arm64','https://example.test',?,9,?)",
          [id!,version!,os!,id==='new'?digest:hash(id!),status!]);
      }
      sql.run("INSERT INTO manual_agent_releases VALUES('new')");
    });
    function entry(id:string, value:string[]|number):Signature['entries'][number] {
      const ref={id,version:1}, definition:Definition={...ref,title:id,description:'',category:'access',scopes:['tenant','group','member'],
        merge:Array.isArray(value)?'intersection':'min',default_value:value,
        schema:Array.isArray(value)?{kind:'resource_set',catalog:id==='access.agents'?'agents':'releases'}:{kind:'integer'},
        binding:{adapter:id,abi:1}};
      return {clause_ref:ref,template_ref:null,base_value:value,signed_value:value,definition};
    }
    const signature:Signature={revision:1,reason:'initial',issued_by:userId,issued_at:iso(at),entries:[
      entry('access.agents',['codex']),entry('access.releases',pilot?['old','windows','future','new']:['old','windows','future']),entry('lease.budget',200)]};
    await db.write(sql=>{
      sql.run('INSERT INTO policy_signatures(revision,reason,issued_by,issued_at,entries_json) VALUES(1,?,?,?,?)',
        [signature.reason,userId,iso(at),JSON.stringify(signature.entries)]);
      for(const [user,value] of [[userId,['old']],['none',[]],['higher',['future']],['another-platform',['windows']],['revoked',['old']]] as [string,string[]][]) {
        if(user!==userId) sql.run("INSERT INTO members(user_id,role,status) VALUES(?,'member','active')",[user]);
        const profile=readProfile(sql,'member',user);
        profile.revision=1;profile.selections=[{clause_ref:{id:'access.releases',version:1},value}];
        if(user==='revoked')profile.selections.push({clause_ref:{id:'access.agents',version:1},value:[]});
        saveProfile(sql,profile,1,userId,at);
      }
      if (pilot) {
        sql.run("INSERT INTO members(user_id,role,status) VALUES('pilot','member','active')");
        const profile = readProfile(sql,'member','pilot');
        profile.revision = 1;
        profile.selections = [{clause_ref:{id:'access.releases',version:1},value:['new']}];
        saveProfile(sql,profile,1,userId,at);
        for (const [member, token] of [['pilot', pilotToken], [userId, controlToken]] as const) {
          sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
            VALUES(?,?,'test','darwin','arm64','test',?,?,'active')`, ['device_'+member,member,hash(token),iso(at+3600000)]);
        }
      }
      sql.run(`INSERT INTO sales_rate_snapshots VALUES ('r1',1,'model','plan','source',?, ?,?,
        'cny_1_per_mtok_input',1000,1,2,0,0)`,['f'.repeat(64),iso(at-3600000),iso(at+3600000)]);
      writeSignedPools(sql,1,[{model_id:'model',pool_revision:5,mode:'pinned',member_count:1,source_rate_key:'source'}]);
      publishProjection(sql,calculatePolicy(sql,tenantId,signature),{platform_revision:1,policy_revision:1},userId,at);
    });
    const app=new Hono(),notice:string[]=[];
    app.onError((e,c)=>{if(e instanceof ApiError)return c.json(e.body(),e.status); throw e;});
    agentReleasePushRoutes(app,store,{dataDir:root,now:()=>at,codeSecret:'fixture',onConfigChange:t=>notice.push(t!)});
    agentArtifactRoutes(app,store,{dataDir:root,now:()=>at,codeSecret:'fixture'});
    const download=(token:string)=>app.request('/v1/edge/agent-artifacts/new',{headers:{authorization:'Bearer '+token}});
    const req=(key?:string,revision=1)=>app.request(path+(key?'':'-preview'),{method:key?'POST':'GET',
      headers:{authorization:'Bearer '+session,'content-type':'application/json',...(key?{'Idempotency-Key':key}:{})},
      ...(key?{body:JSON.stringify({revision})}:{})});
    expect(await (await req()).json()).toMatchObject({eligible_members:1,eligible_tenants:1});
    if (pilot) {
      expect(await (await download(pilotToken)).text()).toBe('new-image');
      expect((await download(controlToken)).status).toBe(404);
    }
    expect((await req('stale',2)).status).toBe(409);
    const receipts=await Promise.all([req('bulk'),req('bulk')]);
    for(const r of receipts){expect(r.status).toBe(200);expect(await r.json()).toMatchObject({affected_members:1,affected_tenants:1});}
    const releases=(user:string)=>JSON.parse(readPolicyHot(db,user)!.release_ids_json!);
    expect(releases(userId)).toEqual(['new','old']);
    if (pilot) {
      expect(await (await download(controlToken)).text()).toBe('new-image');
      expect(releases('pilot')).toEqual(['new']);
    }
    expect(releases('none')).toEqual([]);
    expect(releases('higher')).toEqual(['future']);
    expect(releases('another-platform')).toEqual(['windows']);
    expect(releases('revoked')).toEqual(['old']);
    expect(JSON.parse(readPolicyHot(db,'revoked')!.allowed_agents_json)).toEqual([]);
    expect(await (await req('repeat')).json()).toMatchObject({affected_members:0,affected_tenants:0});
    const latest=pilot?1:2;
    expect(db.get('SELECT count(*) n FROM policy_signatures')).toEqual({n:latest});
    expect(db.get("SELECT count(*) n FROM audit WHERE action='agent_release.push'")).toEqual({n:1});
    expect(readSignedPools(db,latest)).toEqual(readSignedPools(db,1));
    expect(readSalesRateSnapshots(db,latest)[0]).toMatchObject({input_milli_per_mtok:1,output_milli_per_mtok:2,source_rate_key:'source',
      valid_from:iso(at-3600000),valid_until:iso(at+3600000)});
    expect(db.get("SELECT user_ids_json FROM policy_notices WHERE title LIKE 'Agent 更新可用%'")).toEqual({user_ids_json:JSON.stringify([userId])});
    expect(notice).toContain(tenantId);
  } finally {store.close();rmSync(root,{recursive:true,force:true});}
});

test('WorkBuddy 5.11.3 upgrades an explicit retired 5.3.8 pin only for capable Mac Edges', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onex-workbuddy-update-'));
  const store = new Store(root, 1);
  try {
    const at = Date.now(), token = randomToken();
    const { userId, tenantId } = await seedTenant(store, { target: 'owner@example.test', platformAdmin: true, now: at });
    const family = desktopBuilds.filter(row => row.agent === 'workbuddy' && row.os === 'darwin' && row.arch === 'arm64');
    const old = { ...family.find(row => row.version === '5.3.8')!, id: 'old' };
    const next = { ...family.find(row => row.version === '5.11.3')!, id: 'new' };
    mkdirSync(join(root, 'agent-artifacts'));
    // This fixture exercises distribution metadata. Asset bytes and signatures are validated at upload.
    const cached = join(root, 'agent-artifacts', next.sha256);
    writeFileSync(cached, '');
    truncateSync(cached, next.size);
    await store.system.write(sql => {
      sql.run("INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES(?,?,NULL,'web',?)", [hash(token), userId, iso(at + 3600000)]);
      for (const row of [old, next]) {
        sql.run('INSERT INTO agent_releases(id,agent,version,os,arch,url,sha256,size,status) VALUES(?,?,?,?,?,?,?,?,?)',
          [row.id, row.agent, row.version, row.os, row.arch, 'https://download.codebuddy.cn/workbuddy/saas/fixture.dmg',
            row.sha256, row.size, row.id === old.id ? 'disabled' : 'active']);
        sql.run('INSERT INTO manual_agent_releases VALUES(?)', [row.id]);
      }
    });
    const db = store.tenant(tenantId);
    await db.write(sql => sql.run(`UPDATE contract SET allowed_agents_json='["workbuddy"]', agent_release_pins_json=? WHERE revision=1`, [JSON.stringify([old])]));
    const available = (os: string, capabilities: string[]) => allowedAgentReleases(store, root, readContract(db),
      os, 'arm64', true, { macDesktop: true, desktopReleaseSha256: capabilities }, memberReleaseOffers(db, userId)).map(row => row.id);
    expect(available('darwin', [old.sha256, next.sha256])).toEqual([]);
    const app = new Hono();
    agentReleasePushRoutes(app, store, { dataDir: root, now: () => at, codeSecret: 'test' });
    const receipt = await app.request('/v1/platform/agent-releases/new/push', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'Idempotency-Key': 'workbuddy' },
      body: JSON.stringify({ revision: 1 }),
    });
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toMatchObject({ affected_members: 1, affected_tenants: 1 });
    expect(available('darwin', [old.sha256, next.sha256])).toEqual(['new']);
    expect(available('darwin', [old.sha256])).toEqual([]);
    expect(available('win32', [next.sha256])).toEqual([]);
    // Re-enable the older known-good release: the old host can keep running it and the upgraded host sees both.
    const priorCache = join(root, 'agent-artifacts', old.sha256);
    writeFileSync(priorCache, '');
    truncateSync(priorCache, old.size);
    await store.system.write(sql => sql.run("UPDATE agent_releases SET status='active' WHERE id='old'"));
    expect(available('darwin', [old.sha256])).toEqual(['old']);
    expect(available('darwin', [old.sha256, next.sha256])).toEqual(['new', 'old']);
    await db.write(sql => sql.run(`UPDATE contract SET allowed_agents_json='[]' WHERE revision=1`));
    expect(available('darwin', [old.sha256, next.sha256])).toEqual([]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
