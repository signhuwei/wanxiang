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
const changedPassword = 'Browser fixture changed password 456'
const resetPassword = 'Browser fixture reset password 789'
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
  async function login(page, username, credential, tenantName) {
    if (tenantName) await page.getByPlaceholder('单位代码/全称').fill(tenantName)
    await page.getByPlaceholder('用户名').fill(username)
    await page.getByPlaceholder('密码').fill(credential)
    await page.getByRole('button',{name:'登录',exact:true}).click()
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
  await admin.getByRole('button',{name:'← 返回',exact:true}).click()
  await admin.getByRole('button',{name:'生成租户邀请',exact:true}).click()
  await admin.getByLabel('租户 ID 简记',{exact:true}).fill('invited-unit')
  await admin.getByRole('button',{name:'生成一次性链接',exact:true}).click()
  const inviteLink=await admin.getByLabel('租户邀请链接',{exact:true}).inputValue()
  const inviteURL=new URL(inviteLink)
  assert.equal(inviteURL.origin,app.server.url.origin)
  assert.equal(inviteURL.search,'')
  assert.match(inviteURL.hash,/^#\/register-tenant\?invite=/)
  await admin.getByRole('button',{name:'复制邀请链接',exact:true}).click()
  await admin.getByRole('status').filter({hasText:/邀请链接已复制|已选中邀请链接/}).waitFor()
  const invited=await openPage()
  await invited.addInitScript(() => localStorage.setItem('onex.recent-units', JSON.stringify(['previous-unit'])))
  await invited.goto(inviteLink)
  await invited.getByLabel('租户 ID 简记',{exact:true}).fill('incorrect-unit')
  await invited.getByRole('button',{name:'验证邀请',exact:true}).click()
  await invited.getByText('邀请已失效或租户 ID 简记不匹配，请核对后重试。').waitFor()
  assert.equal(await invited.getByLabel('单位中文名称',{exact:true}).count(),0)
  await invited.getByLabel('租户 ID 简记',{exact:true}).fill('invited-unit')
  await invited.getByRole('button',{name:'验证邀请',exact:true}).click()
  await invited.locator('output[data-field=org_login_id]').getByText('invited-unit',{exact:true}).waitFor()
  await invited.getByLabel('单位中文名称',{exact:true}).fill('受邀测试单位')
  await invited.getByLabel('户主姓名',{exact:true}).fill('许 力')
  await invited.getByLabel('户主用户 ID',{exact:true}).fill('invited-owner')
  await invited.getByLabel('户主邮箱',{exact:true}).fill('invited-owner@browser.test')
  await invited.getByLabel('户主手机号',{exact:true}).fill('13612345678')
  await invited.getByLabel('户主初始密码',{exact:true}).fill(password)
  await invited.getByRole('button',{name:'开通并前往户主登录',exact:true}).click()
  await invited.waitForURL(/#\/login\?tenant=invited-unit$/)
  assert.equal(await invited.getByPlaceholder('单位代码/全称').inputValue(),'invited-unit')
  assert.equal(await invited.getByRole('combobox',{name:'最近登录的单位',exact:true}).locator('option[value="previous-unit"]').count(),1)
  await login(invited,'invited-owner',password)
  await invited.waitForURL(/#\/tenant\/members$/)
  await invited.goto(inviteLink)
  await invited.getByLabel('租户 ID 简记',{exact:true}).fill('invited-unit')
  await invited.getByRole('button',{name:'验证邀请',exact:true}).click()
  await invited.getByText('邀请已失效或租户 ID 简记不匹配，请核对后重试。').waitFor()
  await applicant.getByRole('button',{name:'查询审核状态'}).click()
  await applicant.getByText('已通过 · 租户 ID browser-unit').waitFor()
  const tenant=app.store.system.get("SELECT id FROM tenants WHERE short_name='browser-unit'")
  const sign=await fetch(new URL('/v1/platform/policy/contracts/'+tenant.id+'/signatures',app.server.url),{
    method:'POST',headers:{Authorization:'Bearer '+adminToken,'Content-Type':'application/json','Idempotency-Key':randomToken()},
    body:JSON.stringify({expected_platform_revision:0,expected_policy_revision:0,base_revision:null,reason:'Browser fixture',
      entries:[{clause_ref:{id:'seats.limit',version:1},template_ref:null,adjustment:3}]})
  })
  assert.equal(sign.status,201)
  await applicant.getByRole('link',{name:'← 返回登录'}).click()
  await login(applicant,'owner@browser.test',password,'浏览器测试单位')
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

  await applicant.locator('.account-menu summary').click()
  await applicant.getByRole('link',{name:'修改密码',exact:true}).click()
  await applicant.getByLabel('当前密码',{exact:true}).fill('incorrect password')
  await applicant.getByLabel('新密码',{exact:true}).fill(changedPassword)
  await applicant.getByLabel('确认新密码',{exact:true}).fill(changedPassword)
  await applicant.getByRole('button',{name:'保存密码',exact:true}).click()
  await applicant.getByRole('status').getByText('当前密码有误，请重新输入',{exact:true}).waitFor()
  assert.match(applicant.url(),/#\/account\/password$/)
  await applicant.getByLabel('当前密码',{exact:true}).fill(password)
  await applicant.getByRole('button',{name:'保存密码',exact:true}).click()
  await applicant.getByRole('status').getByText('密码已修改。',{exact:true}).waitFor()
  assert.equal(await applicant.getByLabel('新密码',{exact:true}).inputValue(),'')

  const owner=await openPage()
  await owner.goto('/#/login')
  await login(owner,'owner-1',changedPassword,'browser-unit')
  await owner.waitForURL(/#\/tenant\/members$/)
  await owner.locator('tbody tr').filter({hasText:'何 建'}).getByRole('button',{name:'查看'}).click()
  await owner.getByRole('button',{name:'重置密码',exact:true}).click()
  await owner.getByLabel('新密码',{exact:true}).fill(resetPassword)
  await owner.getByLabel('确认新密码',{exact:true}).fill(resetPassword)
  await owner.getByRole('button',{name:'确认重置',exact:true}).click()
  await owner.getByText('成员密码已重置').waitFor()
  await owner.getByRole('button',{name:'← 返回',exact:true}).click()
  await owner.getByRole('button',{name:'开通成员',exact:true}).click()
  await owner.locator('.inline-body').getByLabel('姓名',{exact:true}).fill('柏 然')
  await owner.locator('.inline-body').getByLabel('用户 ID',{exact:true}).fill('tenant-admin')
  await owner.locator('.inline-body').getByLabel('邮箱',{exact:true}).fill('tenant-admin@browser.test')
  await owner.locator('.inline-body').getByLabel('手机号',{exact:true}).fill('13712345678')
  await owner.locator('.inline-body').getByLabel('初始密码',{exact:true}).fill(password)
  await owner.locator('.inline-body').getByLabel('角色',{exact:true}).selectOption('admin')
  await owner.locator('.inline-foot').getByRole('button',{name:'开通成员',exact:true}).click()
  await owner.getByText('柏 然',{exact:true}).waitFor()

  const employee=await openPage()
  await employee.goto('/#/login')
  await login(employee,'employee',resetPassword,'browser-unit')
  await employee.waitForURL(/#\/tenant\/contract$/)
  await employee.locator('.account-menu summary').click()
  await employee.getByRole('link',{name:'修改密码',exact:true}).waitFor()

  const tenantAdmin=await openPage()
  await tenantAdmin.goto('/#/login')
  await login(tenantAdmin,'tenant-admin',password,'browser-unit')
  await tenantAdmin.waitForURL(/#\/tenant\/members$/)
  const ownerRow=tenantAdmin.locator('tbody tr').filter({hasText:'林 立'})
  await ownerRow.waitFor()
  for(const action of ['开通成员','加入已有用户','生成邀请码']) {
    assert.equal(await tenantAdmin.getByRole('button',{name:action,exact:true}).count(),0)
  }
  await ownerRow.getByRole('button',{name:'查看'}).click()
  await tenantAdmin.locator('.inline-body').getByText('户主',{exact:true}).waitFor()
  assert.equal(await tenantAdmin.getByRole('button',{name:'重置密码',exact:true}).count(),0)
  await tenantAdmin.getByRole('button',{name:'← 返回',exact:true}).click()
  await tenantAdmin.locator('tbody tr').filter({hasText:'何 建'}).getByRole('button',{name:'查看'}).click()
  await tenantAdmin.getByRole('button',{name:'重置密码',exact:true}).waitFor()
  assert.deepEqual(browserErrors,[])
  console.log('浏览器通过公开租户申请与 Master 审核、一次性受邀租户开通、户主开户、密码修改与重置权限、档案编辑')
} finally {
  await browser?.close()
  await app?.close()
  await rm(dataDir,{recursive:true,force:true})
}
