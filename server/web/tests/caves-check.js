// bun --no-env-file server/web/tests/caves-check.js
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from '../../src/server.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { seedTenant } from '../../src/seed.ts'
import { seedWorkMember } from '../../test/member-work-fixture.ts'
import { enableCavePackage, enableLntnPackage } from '../../test/cave-package-fixture.ts'
import { connectDeviceSocket } from '../../test/routing-ws-fixture.ts'

const dir = await mkdtemp(join(tmpdir(), 'onex-caves-browser-')), codes = new Map(), errors = []
let service, browser
const button = (area, text) => area.getByRole('button', { name: text, exact: true })
const pane = page => page.locator('.inline-pane').last()
const shared = '十二加十八等于三十', privateText = '个人便笺不共享'
try {
  service = await createServer({ dataDir: dir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 15000,
    commit: 'caves-browser', codeSecret: crypto.randomUUID(), deliverCode: (addr, code) => codes.set(addr, code), presence: new MemoryPresence() })
  const owner = 'cave-admin@example.test'
  const { tenantId } = await seedTenant(service.store, { target: owner, platformAdmin: true })
  const author = await seedWorkMember(service.store, tenantId, 'author'), reader = await seedWorkMember(service.store, tenantId, 'reader')
  async function post(path, body, token) {
    const response = await fetch(new URL('/v1/' + path, service.server.url), { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) }, body: JSON.stringify(body) })
    const data = await response.json()
    assert(response.ok, path + ' ' + JSON.stringify(data))
    return data
  }
  async function seedEdge(who, os, text) {
    const { token } = await post('auth/password-login', { tenant: tenantId, username: who.username, password: who.password, kind: 'desktop' })
    const arch = os === 'darwin' ? 'arm64' : 'x64'
    const device = await post('devices', { name: os, os, arch }, token)
    const edge = connectDeviceSocket(service.server.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', device.device_token)
    try {
      await edge.hello({ os, arch })
      const session_id = crypto.randomUUID(), at = new Date().toISOString()
      edge.send({ type:'events', id: crypto.randomUUID(), batch: [
        { seq:1, session_id, kind:'session_start', at, payload:{ agent:'codex', workspace:{root_hash:'b'.repeat(64), name:'review-' + os} } },
        { seq:2, session_id, kind:'user_message', at, payload:{ content:text } }
      ] })
      assert.equal((await edge.nextOf('events_ack')).ack_seq, 2)
      return { device, session_id }
    } finally { edge.close() }
  }
  await seedEdge(author, 'darwin', privateText + '。' + shared)
  const linux = await seedEdge(reader, 'linux', '执行人私有')
  browser = await chromium.launch({ channel:'chrome', args:['--disable-gpu', '--no-proxy-server'] })
  async function signIn(member, fromDesktop = false) {
    const context = await browser.newContext({ baseURL: service.server.url.href })
    const page = await context.newPage()
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(7000)
    const destination = '/#/tenant/work?view=caves&tenant=' + tenantId
    await page.goto(fromDesktop ? destination : '/')
    if (fromDesktop) assert.equal(await page.getByPlaceholder('单位代码/全称').inputValue(), tenantId)
    else await page.getByPlaceholder('单位代码/全称').fill(tenantId)
    await page.getByPlaceholder('用户名').fill(member.username)
    await page.getByPlaceholder('密码').fill(member.password)
    await button(page, '登录').click()
    if (fromDesktop) await page.waitForURL(service.server.url.origin + destination)
    else {
      await page.getByRole('link', {name:'我的工作',exact:true}).click()
      await page.waitForURL('**/#/tenant/work')
    }
    return page
  }
  const issuer = await signIn(author)
  await issuer.waitForLoadState('networkidle')
  assert.equal(await button(issuer, '派发任务').count(), 0)
  assert.equal(await button(issuer, '洞天').count(), 0)
  await post('auth/code', { target: owner })
  const platform = await post('auth/login', { target: owner, kind:'web', code:codes.get(owner) })
  await enableLntnPackage(service, tenantId, platform.token)
  const desktopMember = await signIn(reader, true)
  await button(desktopMember, '创建洞天').waitFor()
  await desktopMember.goto('/#/tenant/work?view=caves&tenant=ten_other')
  await desktopMember.getByRole('heading',{name:'请登录 Desktop 所在租户'}).waitFor()
  assert.equal(await button(desktopMember, '创建洞天').count(),0)
  await desktopMember.context().close()
  await issuer.reload()
  await button(issuer, '洞天').click()
  await button(issuer, '创建洞天').click()
  await issuer.getByLabel('洞天名称').fill('本周评审')
  await issuer.getByLabel('工作模板').selectOption('review')
  await issuer.getByLabel('分享本人会话摘录').check()
  await issuer.getByLabel('来源会话').locator('option').nth(1).waitFor({state:'attached'})
  await issuer.getByLabel('来源会话').selectOption({index:1})
  await issuer.getByLabel('来源消息').selectOption('2')
  await issuer.getByLabel('向洞天成员分享的摘录').fill(shared)
  await issuer.getByLabel('邀请成员', {exact:true}).check()
  await issuer.getByLabel('受邀成员').selectOption(reader.id)
  await button(issuer, '加入邀请名单').click()
  const attempts = []
  await issuer.route('**/v1/caves', async route => {
    const req = route.request()
    if (req.method() !== 'POST') return route.continue()
    attempts.push([req.headers()['idempotency-key'], req.postDataJSON()])
    if (attempts.length !== 1) return route.continue()
    assert.equal((await route.fetch()).status(), 201)
    await route.abort('failed')
  })
  await button(pane(issuer), '创建洞天').click()
  await pane(issuer).getByRole('status').filter({hasText:'重试将核对同一次创建'}).waitFor()
  const savedRecord = await issuer.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('onex.cave-intent.')))
  assert.equal(savedRecord.length, 1)
  assert(!JSON.stringify(savedRecord).includes(shared))
  assert(!JSON.stringify(savedRecord).includes(privateText))
  await issuer.reload()
  await button(issuer, '继续待确认的创建').click()
  await button(issuer, '确认并重试').click()
  await pane(issuer).getByText(shared, {exact:true}).waitFor()
  assert.deepEqual(attempts[0], attempts[1])
  assert(!JSON.stringify(attempts).includes(privateText))
  assert.equal(await issuer.getByRole('row', {name:/本周评审/}).count(), 1)
  const worker = await signIn(reader)
  await button(worker, '洞天').click()
  await worker.getByRole('row', {name:/本周评审/}).click()
  await button(worker, '接受邀请').waitFor()
  assert.equal(await pane(worker).getByText(shared).count(), 0)
  assert.equal(await button(worker, '读取跨端消息').count(), 0)
  await button(worker, '接受邀请').click()
  await pane(worker).getByText(shared, {exact:true}).waitFor()
  assert.equal(await pane(worker).getByText(privateText).count(), 0)
  await pane(worker).getByText('绑定我的工作空间', {exact:true}).click()
  const workspaces = worker.getByLabel('我的工作空间')
  await workspaces.locator('option').nth(1).waitFor({state:'attached'})
  assert.match(await workspaces.innerText(), /review-linux/)
  assert.doesNotMatch(await workspaces.innerText(), /review-darwin/)
  await workspaces.selectOption({index:1})
  const bindingReply = worker.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/workspaces'))
  await button(worker, '绑定执行位置').click()
  const boundCave = await (await bindingReply).json()
  await pane(worker).locator('li').filter({hasText:'review-linux'}).waitFor()

  const socket = connectDeviceSocket(service.server.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', linux.device.device_token)
  try {
    await socket.hello({os:'linux', arch:'x64'})
    const at = new Date().toISOString(), session_id = linux.session_id
    const messages = Array.from({length:21}, (_, i) => ({
      seq:4+i, session_id, kind:'user_message', at, payload:{content:'设备留言 ' + (i+1)}
    }))
    socket.send({type:'events', id:crypto.randomUUID(), batch:[
      {seq:3, session_id, kind:'session_resume', at, payload:{workspace:{root_hash:'b'.repeat(64), work_id:boundCave.id}}},
      ...messages
    ]})
    assert.equal((await socket.nextOf('events_ack')).ack_seq, 24)
  } finally { socket.close() }
  const reads = () => service.store.tenant(tenantId).get(
    "SELECT count(*) AS n FROM audit WHERE target=? AND action='observe.work.events.read'", [boundCave.id]).n
  assert.equal(reads(), 0)
  await button(worker, '读取跨端消息').click()
  await pane(worker).getByText('设备留言 20', {exact:true}).waitFor()
  assert.equal(await pane(worker).getByText('设备留言 21', {exact:true}).count(), 0)
  assert.equal(reads(), 1)
  await button(worker, '读取下一页消息').click()
  await pane(worker).getByText('设备留言 21', {exact:true}).waitFor()
  assert.equal(reads(), 2)
  await button(issuer, '读取跨端消息').click()
  await pane(issuer).getByText('暂无可读消息', {exact:true}).waitFor()
  assert.equal(await pane(issuer).getByText('设备留言 1', {exact:true}).count(), 0)
  assert.equal(reads(), 3)
  await button(issuer, '任务与交付').click()
  await button(issuer, '派发任务').click()
  await issuer.getByLabel('接收人', {exact:true}).selectOption(reader.id)
  await issuer.getByLabel('标题', {exact:true}).fill('核对陈述')
  await button(pane(issuer), '派发任务').click()
  await button(issuer, '刷新详情').waitFor()
  await button(worker, '任务与交付').click()
  await worker.getByRole('row', {name:/核对陈述/}).click()
  await button(worker, '接单').click()
  await worker.getByLabel('成果正文').fill('已核对')
  await button(worker, '交付成果').click()
  await worker.getByText('已核对', {exact:true}).waitFor()
  await button(issuer, '刷新详情').click()
  await button(issuer, '签收').click()
  await issuer.getByText('签收凭据', {exact:true}).waitFor()
  await issuer.reload()
  await issuer.getByRole('row', {name:/核对陈述.*已签收/}).click()
  await pane(issuer).getByText('已核对', {exact:true}).waitFor()
  await button(pane(issuer), '← 返回').click()
  await button(issuer, '返回洞天').click()
  await pane(issuer).getByText(shared, {exact:true}).waitFor()
  const caveId = new URLSearchParams(new URL(issuer.url()).hash.split('?')[1]).get('open')
  // Another editor changes the template after this browser reads its revision.
  await issuer.evaluate(async id => {
    const {token} = JSON.parse(localStorage.getItem('onex.session'))
    const {createApi} = await import('/api.js')
    const api = createApi({getToken:() => token})
    const path = '/caves/' + encodeURIComponent(id)
    const current = await api.get(path)
    await api.post(path + '/template', {template:'personal', revision:current.revision}, {idempotencyKey:crypto.randomUUID()})
  }, caveId)
  await pane(issuer).getByText('调整工作模板', {exact:true}).click()
  await issuer.getByLabel('新工作模板').selectOption('discussion')
  await button(issuer, '保存工作模板').click()
  await pane(issuer).getByText('模板已变更，请核对当前规则后重新选择。').waitFor()
  await pane(issuer).getByText('调整工作模板', {exact:true}).click()
  await issuer.getByLabel('新工作模板').selectOption('discussion')
  await button(issuer, '保存工作模板').click()
  await pane(issuer).getByText('讨论 · 创建者', {exact:true}).waitFor()
  await button(issuer, '任务与交付').click()
  await issuer.getByRole('row', {name:/核对陈述.*已签收/}).waitFor()
  assert.equal(await button(issuer, '派发任务').count(), 0)
  assert.equal(new URLSearchParams(new URL(issuer.url()).hash.split('?')[1]).get('tasks'), caveId)
  await button(issuer, '返回洞天').click()
  await pane(issuer).getByText(shared, {exact:true}).waitFor()
  await button(pane(issuer), '← 返回').click()
  await button(issuer, '自动创建规则').click()
  await button(issuer, '启用规则').click()
  await button(issuer, '关闭规则').click()
  await pane(issuer).getByText('规则已关闭', {exact:true}).waitFor()
  await button(pane(issuer), '← 返回').click()
  await button(issuer, '创建洞天').click()
  await issuer.getByLabel('洞天名称').fill('纯网页讨论')
  await button(pane(issuer), '创建洞天').click()
  await pane(issuer).getByText('尚未绑定工作空间', {exact:true}).waitFor()
  assert.equal(await pane(issuer).getByText('共享摘录', {exact:true}).count(), 0)
  assert.equal(await pane(issuer).getByRole('list', {name:'洞天成员'}).getByRole('listitem').count(), 1)
  await button(pane(issuer), '← 返回').click()

  async function offlineCreation(title) {
    await button(issuer, '创建洞天').click()
    await issuer.getByLabel('洞天名称').fill(title)
    await issuer.context().setOffline(true)
    await button(pane(issuer), '创建洞天').click()
    await pane(issuer).getByRole('status').filter({hasText:'重试将核对同一次创建'}).waitFor()
    await issuer.context().setOffline(false)
  }
  await offlineCreation('待取消的想法')
  await button(issuer, '放弃本机待办').click()
  await issuer.reload()
  await button(issuer, '创建洞天').waitFor()
  assert.equal(await button(issuer, '继续待确认的创建').count(), 0)
  assert.equal(await issuer.getByRole('row', {name:/待取消的想法/}).count(), 0)
  await offlineCreation('只属于甲的私人计划')
  const otherTab = await issuer.context().newPage()
  await otherTab.goto(service.server.url.href + '#/tenant/work')
  await otherTab.locator('.account-menu > summary').click()
  await button(otherTab, '退出').click()
  await issuer.getByPlaceholder('单位代码/全称').waitFor()
  const leftovers = await issuer.evaluate(() => [localStorage, sessionStorage].flatMap(storage => Object.keys(storage).filter(key => key.startsWith('onex.cave-intent.'))))
  assert.deepEqual(leftovers, [])
  await issuer.getByPlaceholder('单位代码/全称').fill(tenantId)
  await issuer.getByPlaceholder('用户名').fill(reader.username)
  await issuer.getByPlaceholder('密码').fill(reader.password)
  await button(issuer, '登录').click()
  await issuer.getByRole('link', {name:'我的工作',exact:true}).click()
  await button(issuer, '洞天').click()
  await button(issuer, '创建洞天').waitFor()
  assert.equal(await button(issuer, '继续待确认的创建').count(), 0)
  assert.equal(await issuer.getByText('只属于甲的私人计划').count(), 0)
  // Legacy-only recipients retain the original detail view and cannot read this feed.
  await enableCavePackage(service, tenantId, platform.token)
  await issuer.getByRole('row', {name:/本周评审/}).click()
  await pane(issuer).getByText(shared, {exact:true}).waitFor()
  assert.equal(await button(issuer, '读取跨端消息').count(), 0)
  assert.deepEqual(errors, [])
  console.log('Signed Tooth, excerpts, stable retries, invitations, workspace binding, receipts, rules, empty web creation and offline draft privacy passed.')
} finally {
  await browser?.close()
  await service?.close()
  await rm(dir, { recursive: true, force: true })
}
