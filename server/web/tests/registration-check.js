import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { hash, iso, randomToken } from '../../src/credentials.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { seedTenant } from '../../src/seed.ts'
import { createServer } from '../../src/server.ts'

const dataDir = await mkdtemp(join(tmpdir(),'onex-registration-browser-'))
const password = 'Browser fixture password 123'
let app, browser
try {
  app=await createServer({dataDir,hostname:'127.0.0.1',port:0,tenantCacheSize:3,heartbeatMs:15000,commit:'test',
    codeSecret:'registration-browser',presence:new MemoryPresence()})
  const at = Date.now(), adminToken = randomToken()
  const {userId} = await seedTenant(app.store,{target:'master@browser.test',platformAdmin:true,now:at})
  await app.store.system.write(sql => sql.run("INSERT INTO sessions(token_hash,user_id,kind,expires_at) VALUES(?,?,'web',?)",
    [hash(adminToken),userId,iso(at+3600000)]))
  browser=await chromium.launch({channel:'chrome',args:['--disable-gpu','--no-proxy-server']})
  const browserErrors=[]
  async function openPage() {
    const page=await browser.newPage({baseURL:app.server.url.href})
    page.on('pageerror',error=>browserErrors.push(error.message))
    page.setDefaultTimeout(6000)
    return page
  }
  const applicant=await openPage()
  await applicant.goto('/#/login')
  await applicant.getByRole('link',{name:'申请开通租户'}).click()
  await applicant.getByLabel('单位中文名称',{exact:true}).fill('浏览器测试单位')
  await applicant.getByLabel('租户 ID 简记',{exact:true}).fill('browser-unit')
  await applicant.getByLabel('户主姓名',{exact:true}).fill('林 立')
  await applicant.getByLabel('户主用户 ID',{exact:true}).fill('owner-1')
  await applicant.getByLabel('户主邮箱',{exact:true}).fill('owner@browser.test')
  await applicant.getByLabel('户主手机号',{exact:true}).fill('13812345678')
  await applicant.getByLabel('户主初始密码',{exact:true}).fill(password)
  await applicant.getByRole('button',{name:'提交申请',exact:true}).click()
  await applicant.waitForURL(/#\/register\/reg_/)
  await applicant.getByText('待审核',{exact:true}).waitFor()
  assert(!(await applicant.locator('body').innerText()).includes(password))

  const admin=await openPage()
  const adminUser=app.store.system.get('SELECT id,name FROM platform_users WHERE id=?',[userId])
  await admin.addInitScript(session=>{
    localStorage.setItem('onex.session',JSON.stringify(session))
  },{token:adminToken,globalToken:adminToken,is_platform_admin:true,user:adminUser,tenant:null,role:null})
  await admin.goto('/#/platform/registrations')
  const row=admin.locator('tbody tr').filter({hasText:'浏览器测试单位'})
  await row.getByRole('button',{name:'查看'}).click()
  await admin.locator('.inline-head').getByRole('button',{name:'批准开通',exact:true}).click()
  await admin.locator('.inline-foot').getByRole('button',{name:'批准开通',exact:true}).click()
  await admin.getByRole('link',{name:'转到平台合约'}).waitFor()
  await applicant.getByRole('button',{name:'查询审核状态'}).click()
  await applicant.getByText('已通过 · 租户 ID browser-unit').waitFor()
  const tenant=app.store.system.get("SELECT id FROM tenants WHERE short_name='browser-unit'")
  const sign=await fetch(new URL('/v1/platform/policy/contracts/'+tenant.id+'/signatures',app.server.url),{
    method:'POST',headers:{Authorization:'Bearer '+adminToken,'Content-Type':'application/json','Idempotency-Key':randomToken()},
    body:JSON.stringify({expected_platform_revision:0,expected_policy_revision:0,base_revision:null,reason:'Browser fixture',
      entries:[{clause_ref:{id:'seats.limit',version:1},template_ref:null,adjustment:2}]})
  })
  assert.equal(sign.status,201)
  await applicant.getByRole('link',{name:'← 返回登录'}).click()
  await applicant.getByPlaceholder('租户中文名称或 ID').fill('浏览器测试单位')
  await applicant.getByPlaceholder('用户名').fill('owner@browser.test')
  await applicant.getByPlaceholder('密码').fill(password)
  await applicant.getByRole('button',{name:'登录',exact:true}).click()
  await applicant.waitForURL(/#\/tenant\/members$/)
  await applicant.getByRole('button',{name:'开通成员',exact:true}).click()
  const form=applicant.locator('.inline-body')
  await form.getByLabel('姓名',{exact:true}).fill('何 建')
  await form.getByLabel('用户 ID',{exact:true}).fill('employee')
  await form.getByLabel('邮箱',{exact:true}).fill('employee@browser.test')
  await form.getByLabel('手机号',{exact:true}).fill('13912345678')
  await form.getByLabel('岗位',{exact:true}).fill('工程师')
  await form.getByLabel('初始密码',{exact:true}).fill(password)
  const opened = applicant.waitForResponse(response =>
    response.request().method()==='POST' && new URL(response.url()).pathname==='/v1/members/registrations')
  await applicant.locator('.inline-foot').getByRole('button',{name:'开通成员',exact:true}).click()
  const memberResponse = await opened
  assert.equal(memberResponse.status(),201,await memberResponse.text())
  await applicant.getByText('何 建',{exact:true}).waitFor()
  await applicant.getByRole('link',{name:'租户档案',exact:true}).click()
  await applicant.getByRole('button',{name:'编辑档案',exact:true}).click()
  await applicant.getByLabel('地址',{exact:true}).fill('朝阳区')
  await applicant.getByRole('button',{name:'保存',exact:true}).click()
  await applicant.locator('output[data-field=address]').getByText('朝阳区',{exact:true}).waitFor()
  assert.deepEqual(browserErrors,[])
  console.log('租户申请、Master 审核、合约下成员开户及档案编辑通过')
} finally {
  await browser?.close()
  await app?.close()
  await rm(dataDir,{recursive:true,force:true})
}
