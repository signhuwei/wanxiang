import { enableLntnPackage } from '../../test/cave-package-fixture.ts';
// Run with bun --no-env-file server/web/tests/member-work-check.js and local Google Chrome.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from '../../src/server.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { seedTenant } from '../../src/seed.ts'
import { reviewBundles, checkDownloadedBundle } from '../../test/member-bundle-fixture.ts'
import { connectDeviceSocket } from '../../test/routing-ws-fixture.ts'
import { seedWorkMember, seedWorkModel } from '../../test/member-work-fixture.ts'

export async function checkMemberWork({ afterDispatch, afterSignoff } = {}) {
const dir = await mkdtemp(join(tmpdir(), 'onex-member-work-web-'))
let app, browser, loginCode
try {
  app = await createServer({ deliverCode:(_target,code)=>{loginCode=code}, dataDir: dir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2,
    heartbeatMs: 15000, commit: 'member-work-browser', codeSecret: crypto.randomUUID(), presence: new MemoryPresence() })
  const bundles = process.argv.includes('--bundle') ? reviewBundles(dir) : []
  const { tenantId } = await seedTenant(app.store, { target: 'owner@work.test', platformAdmin:true })
  const withDelegation = process.argv.includes('--delegation')
  if (withDelegation) await app.store.tenant(tenantId).write(sql => {
    sql.run(`UPDATE contract SET allowed_agents_json='["codex"]',allowed_models_json='["mod_web"]'`)
    sql.run("INSERT INTO ledger(id,kind,amount_milli,at) VALUES('led_web','topup',10000,?)",[new Date().toISOString()])
  })
  const author = await seedWorkMember(app.store, tenantId, 'author')
  const reviewer = await seedWorkMember(app.store, tenantId, 'reviewer')
  const auth = async (action, body) => {
    const res = await fetch(new URL('/v1/auth/'+action,app.server.url),{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    assert(res.ok)
    return res.json()
  }
  const target='owner@work.test'
  await auth('code',{target})
  const platform=await auth('login',{target,code:loginCode,kind:'web'})
  if (withDelegation) await seedWorkModel(app.store,'mod_web')
  await enableLntnPackage(app,tenantId,platform.token,withDelegation ? {'access.models':['mod_web'],'lease.budget':1000} : {})
  browser = await chromium.launch({ channel: 'chrome', args: ['--disable-gpu','--no-proxy-server'] })
  const errors = []
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  async function openInbox(member) {
    const page = await browser.newPage({ baseURL: app.server.url.href })
    page.setDefaultTimeout(6000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/')
    await page.getByPlaceholder('单位代码/全称').fill(member.tenant)
    await page.getByPlaceholder('用户名').fill(member.username)
    await page.getByPlaceholder('密码').fill(member.password)
    await button(page, '登录').click()
    // Follow the actual link offered to a regular member, even when it is also their landing page.
    await page.getByRole('link', { name: '我的工作', exact: true }).click()
    await page.waitForURL('**/#/tenant/work')
    return page
  }
  const issuer = await openInbox(author)
  if (process.argv.includes('--draft-cli')) {
    const { checkNativeDraft } = await import('./lntn-native-draft-check.js')
    await checkNativeDraft({page:issuer,app,dir,author,reviewer,auth})
  }
  async function downloadVersion(version) {
    const downloaded = issuer.waitForEvent('download')
    await button(issuer.locator('details[data-version="' + version + '"]'), '下载 Git bundle').click()
    const path = join(dir, 'download-' + version + '.bundle')
    await (await downloaded).saveAs(path)
    checkDownloadedBundle(join(dir, 'restored-' + version), path, bundles[version - 1])
    assert.equal(await issuer.getByLabel('已核验的附件 SHA-256').inputValue(), bundles[version - 1].sha256)
  }
  const title = '复核总用量'
  await button(issuer, '派发任务').click()
  await issuer.getByLabel('接收人', { exact: true }).selectOption(reviewer.id)
  await issuer.getByLabel('标题', { exact: true }).fill(title)
  await issuer.getByLabel('任务说明', { exact: true }).fill('请核对 12 和 18 的合计')
  await button(issuer.locator('.inline-foot'), '派发任务').click()
  await button(issuer, '刷新详情').waitFor()
  const task = app.store.tenant(tenantId).get('SELECT id FROM member_tasks WHERE issuer_id=? AND assignee_id=? AND title=?',
    [author.id, reviewer.id, title])
  assert.ok(task)
  const fixture = { db: app.store.tenant(tenantId), tenantId, author, reviewer, taskId: task.id }
  await afterDispatch?.(fixture)

  // The assignee was offline when the task was created.
  const worker = await openInbox(reviewer)
  await worker.getByRole('row', { name: new RegExp(title) }).click()
  await button(worker, '接单').click()
  if (withDelegation) {
    await worker.getByLabel('本次委派预算（粒橡皮）').fill('0.5')
    await button(worker,'授权 Codex').click()
    const command = worker.locator('code').filter({hasText:'onex run codex --delegation '})
    await command.waitFor()
    const id = (await command.innerText()).split(' ').at(-1)
    assert.match(id,/^dlg_[0-9A-Z]{26}$/)
    async function post(path,body,token) {
      const res = await fetch(new URL('/v1'+path,app.server.url),{method:'POST',headers:{
        'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},body:JSON.stringify(body)})
      assert(res.ok, path+' '+res.status)
      return res.json()
    }
    // Supply a device result to exercise the browser review. The native CLI run lives in tests/e2e/member-delegation.ts.
    const user = await post('/auth/password-login',{tenant:tenantId,username:reviewer.username,password:reviewer.password,kind:'desktop'})
    const device = await post('/devices',{name:'Edge Web fixture',os:'darwin',arch:'arm64'},user.token)
    const token = device.device_token
    const ws = connectDeviceSocket(app.server.url.href.replace(/^http:/,'ws:')+'v1/edge/ws',token)
    try {
      await ws.hello({capabilities:[]})
      const lease = await ws.nextOf('lease')
      const session_id = crypto.randomUUID()
      const edge = '/edge/task-delegations/'+id
      await post(edge+'/bind',{session_id,agent:'codex'},token)
      await post(edge+'/reserve',{session_id,native_session_id:crypto.randomUUID(),request_id:'req_browser',
        model_id:'mod_web',lease_id:lease.lease_id,reserved_milli:25,reservation_nonce:crypto.randomUUID()},token)
      await post(edge+'/result',{session_id,content:'30'},token)
    } finally { ws.close() }
    await button(worker,'刷新详情').click()
    await button(worker,'查看最终答复').click()
    await button(worker,'填入交付草稿').click()
    assert.equal(await worker.getByLabel('成果正文').inputValue(),'30')
  } else {
    await worker.getByLabel('成果正文').fill('30')
  }
  if (bundles.length) await worker.getByLabel(/Git bundle/).setInputFiles(bundles[0].path)
  await button(worker, '交付成果').click()
  await worker.locator('details[data-version="1"]').waitFor()

  await button(issuer, '刷新详情').click()
  if (bundles.length) await downloadVersion(1)
  await issuer.getByLabel('退回原因').fill('请补充计算过程和单位')
  await button(issuer, '退回修改').click()
  await issuer.getByText('请补充计算过程和单位', { exact: true }).waitFor()
  await button(worker, '刷新详情').click()
  await worker.getByLabel('成果正文').fill('12 + 18 = 30 毫橡皮')
  if (bundles.length) await worker.getByLabel(/Git bundle/).setInputFiles(bundles[1].path)
  await button(worker, '交付成果').click()
  await worker.locator('details[data-version="2"]').waitFor()

  await button(issuer, '刷新详情').click()
  await issuer.getByText('12 + 18 = 30 毫橡皮', { exact: true }).waitFor()
  if (bundles.length) await downloadVersion(2)
  // Drop only the response after the real server commits, then retry via the same visible form.
  const keys = []
  await issuer.route('**/v1/member-tasks/*/accept', async route => {
    keys.push(route.request().headers()['idempotency-key'])
    if (keys.length > 1) return route.continue()
    const saved = await route.fetch()
    assert.equal(saved.status(), 200)
    await route.abort('failed')
  })
  await button(issuer, '签收').click()
  await issuer.locator('.inline-pane [role=alert]').filter({ hasText: /.+/ }).waitFor()
  await button(issuer, '签收').click()
  await issuer.getByText('签收凭据', { exact: true }).waitFor()
  assert.equal(keys.length, 2)
  assert(keys[0] && keys[0] === keys[1], 'lost-response retry must retain the key')
  await issuer.reload()
  await issuer.getByRole('row', { name: new RegExp(title + '.*已签收') }).click()
  await issuer.getByText(/已签收 v2/).waitFor()
  assert.equal(await button(issuer, '签收').count(), 0)
  if (bundles.length) await issuer.getByText('附件 SHA-256 ' + bundles[1].sha256, { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  await afterSignoff?.({ ...fixture, issuer, worker })
  console.log('Two regular members signed in, completed two delivery versions and recovered the same receipt after losing the response.')
} finally {
  await browser?.close()
  await app?.close()
  await rm(dir, { recursive: true, force: true })
}
}

if (import.meta.main) await checkMemberWork()
