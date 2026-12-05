// Run with bun --no-env-file server/web/tests/lntn-draft-review-check.js and local Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { caveFlowFixture } from '../../test/cave-flow-fixture.ts'
import { seedWorkMember } from '../../test/member-work-fixture.ts'

const f = await caveFlowFixture()
let browser
try {
  const owner = await seedWorkMember(f.store, f.tenantId, 'draft-browser')
  const recipient = await f.member('draft-recipient', f.tenantId)
  const { token } = await f.call('auth/password-login', 200, undefined,
    { tenant:f.tenantId, username:owner.username, password:owner.password, kind:'desktop' })
  await f.enable('lntn')
  const device = await f.call('devices', 201, token, {name:'edit-through-cli', os:'darwin', arch:'arm64'})

  browser = await chromium.launch({channel:'chrome', args:['--disable-gpu','--no-proxy-server']})
  const page = await browser.newPage({baseURL:f.url.href})
  page.setDefaultTimeout(8000)
  const errors = [], keys = [], submits = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/submit')) submits.push(req.postDataJSON())
  })
  const button = (host, name) => host.getByRole('button',{name,exact:true})
  const foot = page.locator('.inline-foot')
  const note = page.getByLabel('任务说明',{exact:true})
  await page.goto('/')
  await page.getByPlaceholder('单位代码/全称').fill(f.tenantId)
  await page.getByPlaceholder('用户名').fill(owner.username)
  await page.getByPlaceholder('密码').fill(owner.password)
  await button(page,'登录').click()
  await page.getByRole('link',{name:'我的工作',exact:true}).click()
  await button(page,'派发任务').click()
  await page.getByLabel('接收人',{exact:true}).selectOption(recipient.id)
  await page.getByLabel('标题',{exact:true}).fill('跨端核对')
  await note.fill('浏览器已审阅 v1')

  // Only the first create response is lost. Both POSTs reach the real service.
  let original
  await page.route('**/v1/lntn/drafts', async route => {
    if (route.request().method() !== 'POST') return route.continue()
    keys.push(route.request().headers()['idempotency-key'])
    if (keys.length > 1) return route.continue()
    const response = await route.fetch()
    assert.equal(response.status(),201)
    original = await response.json()
    await route.abort('failed')
  })
  await button(foot,'派发任务').click()
  await page.getByText('网络连接失败，请检查网络后重试',{exact:true}).waitFor()
  const changed = '另一端写入的 v2，浏览器尚未审阅'
  const edit = await fetch(new URL('/v1/edge/lntn/drafts/'+original.id,f.url),{
    method:'PATCH',headers:{Authorization:'Bearer '+device.device_token,'Content-Type':'application/json'},
    body:JSON.stringify({revision:original.revision,description:changed})
  })
  assert.equal(edit.status,200)
  assert.equal((await edit.json()).revision,2)
  await button(foot,'派发任务').click()
  await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('open')===original.id)
  await page.waitForFunction(expected => document.querySelector('textarea[name="description"]')?.value===expected,changed)
  assert(keys[0] && keys.length===2 && keys[0]===keys[1])
  assert.equal(submits.length,0)
  assert.equal((await f.call('member-tasks?box=inbox',200,recipient.token)).total,0)

  // Only this further click, after Chrome rendered the new material, dispatches it.
  await button(foot,'派发任务').click()
  await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).has('task'))
  assert.deepEqual(submits,[{revision:2}])
  const taskId = new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('task')
  assert.equal((await f.call('member-tasks/'+taskId,200,recipient.token)).description,changed)

  // Establish a real device/session binding, then edit its owner's explicit inspection grant.
  const sid = crypto.randomUUID()
  const workspace = await f.report(token,'darwin',[{id:sid,agent:'codex',content:'私人材料'}])
  const cave = await f.call('caves',201,token,{title:'修改材料',template:'review',invitee_ids:[recipient.id]})
  await f.call('caves/'+cave.id+'/accept-invite',200,recipient.token,{})
  await f.call('caves/'+cave.id+'/workspaces',200,token,{workspace_id:workspace})
  const scoped = await f.call('lntn/drafts',201,token,{title:'核对授权',description:'只授权本段',assignee_id:recipient.id,
    cave_id:cave.id,inspect_session_id:sid})
  await page.goto('/#/tenant/work?view=drafts&cave='+cave.id+'&open='+scoped.id)
  const renew = page.getByRole('checkbox',{name:'允许原会话继续查看此次修改的材料'})
  await renew.waitFor()
  assert.equal(await renew.isChecked(),false)
  await note.fill('另外的材料')
  const patch = page.waitForResponse(res => res.url().endsWith('/lntn/drafts/'+scoped.id) && res.request().method()==='PATCH')
  await button(foot,'保存草稿').click()
  const updated = await patch
  assert.equal(updated.status(),200)
  assert.equal(updated.request().postDataJSON().inspect_session_id,null)
  const saved = await f.call('lntn/drafts/'+scoped.id,200,token)
  assert.equal(saved.revision,2)
  assert.equal(saved.description,'另外的材料')
  assert.equal(saved.inspect_session_id,null)
  assert.deepEqual(errors,[])
  console.log('Chrome passed: lost create response + concurrent edit requires another dispatch click; edited material clears session inspection.')
} finally {
  try { await browser?.close() } finally { await f.close() }
}
