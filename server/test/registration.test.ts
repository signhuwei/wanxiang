import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ApiError } from '../src/api';
import { authRoutes } from '../src/auth';
import { hash, iso, randomToken } from '../src/credentials';
import { platformRoutes } from '../src/platform-management';
import { policyRoutes } from '../src/policy-routes';
import { registrationRoutes } from '../src/registration';
import { seedTenant } from '../src/seed';
import { Store } from '../src/store';
import { tenantRoutes } from '../src/tenant-management';

test('registration provisions a reviewed tenant, a seat-limited team and all password login identifiers', async () => {
  const dataDir = mkdtempSync(join(tmpdir(),'onex-registrations-'));
  const store = new Store(dataDir,4);
  try {
    const now=Date.now(), platform=randomToken();
    const {userId:platformId,tenantId:legacyTenant} = await seedTenant(store,{target:'master@example.test',platformAdmin:true,now});
    await store.system.write(sql => {
      sql.run("INSERT INTO sessions(token_hash,user_id,kind,expires_at) VALUES(?,?,'web',?)",
        [hash(platform),platformId,iso(now+3600000)]);
      sql.run("UPDATE tenants SET short_name='Legacy',short_name_key='legacy' WHERE id=?",[legacyTenant]);
    });
    const app=new Hono(), opts={codeSecret:'registration.fixture',now:()=>now,dataDir};
    app.onError((error,c)=>{ if(error instanceof ApiError)return c.json({error:error.body()},error.status); throw error; });
    authRoutes(app,store,opts); registrationRoutes(app,store,opts); tenantRoutes(app,store,opts); policyRoutes(app,store,opts); platformRoutes(app,store,opts);
    async function call(path:string, status:number, body?:unknown, token?:string, key=randomToken(), method=body?'POST':'GET') {
      const headers = {'Idempotency-Key':key,...(body!==undefined&&{'Content-Type':'application/json'}),...(token&&{Authorization:'Bearer '+token})};
      const r=await app.request('/v1'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
      const result=await r.json() as any;
      if(r.status!==status) throw new Error(path+' expected '+status+' got '+r.status+' '+JSON.stringify(result.error??{}));
      return result;
    }
    const address='/tenant-registrations', masterAddress='/platform/tenant-registrations';
    const password='Test only password 012';
    const organization={name:'上海青山科技 2',login_id:'green-mountain',address:'上海浦东',tax_id:'913100010000000000',bank_account:'0123000456'};
    const ownerData={name:'张 三',login_id:'owner_01',email:'owner@example.test',phone:'13812340000',password};
    const application={organization,owner:ownerData};
    await call(address,422,{...application,owner:{...ownerData,login_id:'中 文'}});
    await call(address,422,{...application,owner:{...ownerData,name:'甲'.repeat(33)}});
    await call(address,409,{...application,organization:{...organization,login_id:'LEGACY'}});
    const reg=await call(address,202,application,undefined,'same-registration');
    expect(await call(address,202,application,undefined,'same-registration')).toEqual(reg);
    await call(address,409,{...application,organization:{...organization,login_id:'other-id'}});
    await call('/auth/password-login',401,{tenant:organization.name,username:ownerData.name,password});
    expect(await call(address+'/'+reg.id+'/status',200)).toEqual({id:reg.id,status:'pending'});
    await call(masterAddress+'/'+reg.id,401);
    const view=await call(masterAddress+'/'+reg.id,200,undefined,platform);
    expect(view.organization).toEqual(organization);
    expect(JSON.stringify(view)).not.toContain(password);
    const approve={decision:'approved',revision:view.revision};
    const approved=await call(masterAddress+'/'+reg.id+'/decision',200,approve,platform,'approve-request');
    expect(approved.tenant_id).toMatch(/^ten_/);
    expect(await call(masterAddress+'/'+reg.id+'/decision',200,approve,platform,'approve-request')).toEqual(approved);
    expect(await call(address+'/'+reg.id+'/status',200)).toEqual({id:reg.id,status:'approved',tenant_login_id:organization.login_id});
    expect(store.system.get('SELECT password_hash FROM tenant_registrations WHERE id=?',[reg.id])).toEqual({password_hash:null});
    expect(store.system.get('SELECT password_hash FROM tenant_login_accounts WHERE tenant_id=?',[approved.tenant_id])).toEqual({
      password_hash:expect.stringMatching(/^\$argon2id\$/)
    });

    async function login(tenant:string, username:string, role:string, kind='web') {
      const login=await call('/auth/password-login',200,{tenant,username,password,kind});
      expect(login.tenants).toEqual([expect.objectContaining({ id:approved.tenant_id,role })]);
      return login.token as string;
    }
    const owner=await login(organization.name,'张 三','owner');
    for(const user of ['OWNER_01','OWNER@EXAMPLE.TEST','+8613812340000','13812340000']){
      await login('GREEN-MOUNTAIN',user,'owner');
    }
    await call('/members/registrations',409,ownerData,owner);
    const contract='/platform/policy/contracts/'+approved.tenant_id+'/signatures';
    await call(contract,201,{expected_policy_revision:0,expected_platform_revision:0,base_revision:null,reason:'Registration fixture',
      entries:[{clause_ref:{id:'seats.limit',version:1},template_ref:null,adjustment:3}]},platform);
    const group=await call('/groups',201,{name:'产品'},owner);
    const make=(name:string,login_id:string,n:number)=>({name,login_id,email:login_id+'@example.test',password,phone:'+86138123400'+n,occupation:'产品',age:32,gender:'自述'});
    const adminData={...make('管理员 李','admin-01',10),role:'admin',group_id:group.id};
    const newAdmin=await call('/members/registrations',201,adminData,owner,'new-admin');
    expect(await call('/members/registrations',201,adminData,owner,'new-admin')).toEqual(newAdmin);
    expect(await call('/members/registrations',201,adminData,owner,'new-admin-after-reload')).toEqual(newAdmin);
    const admin=await login(organization.login_id,adminData.email,'admin');
    await call('/members/registrations',403,{...make('越权管理员','blocked',12),role:'admin'},admin);
    const op=await call('/members/registrations',409,{...make('张 三','conflict',13)},admin);
    expect(op.error.detail.reason).toBe('member_login_name_in_use');
    const employee=make('陈 Ai 2','employee_7',20);
    const raced=await Promise.allSettled([
      call('/members/registrations',201,{...employee},admin),
      call('/members/registrations',201,make('另一个员工','employee_8',21),admin)
    ]);
    expect(raced.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect(raced.filter(result=>result.status==='rejected')[0]).toMatchObject({reason:expect.objectContaining({message:expect.stringContaining('got 403')})});
    const selected=await call('/members',200,undefined,admin);
    expect(selected.items).toHaveLength(3);
    const employeeMember=selected.items.find((m:any)=>m.role==='member');
    const applied=await call('/members/'+employeeMember.user_id,200,undefined,admin);
    expect(applied.registration).toMatchObject({occupation:'产品',age:32,gender:'自述'});
    const desktop=await login(organization.name,applied.registration.login_id,'member','desktop');
    const { publicKey }=generateKeyPairSync('x25519');
    const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64');
    expect(await call('/devices',201,{name:'测试 Edge',os:'darwin',arch:'arm64',public_key:key},desktop)).toHaveProperty('device_id');
    await call('/tenant/registration-profile',403,undefined,desktop);
    const metadata=await call('/tenant/registration-profile',200,undefined,admin);
    expect(metadata).toMatchObject({bank_account:organization.bank_account,revision:1});
    expect(await call('/tenant/registration-profile',200,{revision:1,address:'上海自贸区'},admin,undefined,'PATCH'))
      .toMatchObject({revision:2,address:'上海自贸区',bank_account:organization.bank_account});
    await call('/tenant/registration-profile',422,{revision:2,name:'另一个名字'},admin,undefined,'PATCH');
    expect(store.system.get("SELECT count(*) AS n FROM platform_users WHERE name IN ('陈 Ai 2','另一个员工')")).toEqual({n:1});
    const rejectedReg=await call(address,202,{...application,organization:{...organization,name:'另一个单位',login_id:'rejected'}});
    await call(masterAddress+'/'+rejectedReg.id+'/decision',200,{decision:'rejected',revision:1},platform);
    await call(address,202,{...application,organization:{...organization,name:'另一个单位',login_id:'rejected'}});
  } finally {
    store.close();
    rmSync(dataDir,{recursive:true,force:true});
  }
});
