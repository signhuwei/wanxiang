import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from '../../src/server.ts'
import { seedTenant } from '../../src/seed.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { openCodeLogin } from './login-flow.js'

const deliveryPath = '/v1/platform/artifact-delivery'
const kinds = {
  agent: 'Agent 安装包', agent_runtime: 'Agent 配套引擎', tool: 'Tools',
  desktop: 'OneX 安装包', desktop_update: 'OneX 自动更新包',
}
const expectedModes = kind => kind === 'desktop' ? ['local', 'cloud', 'redirect'] : ['local', 'cloud']
const button = (page, name) => page.getByRole('button', { name, exact: true })
const select = (page, name) => page.getByRole('combobox', { name, exact: true })
const categorySave = (page, kind) => select(page, kinds[kind]).locator('xpath=../following-sibling::*[1]')
  .getByRole('button', { name: '保存', exact: true })
const mode = page => select(page, '下载方式')
const overrideSave = page => button(page, '保存单个制品设置')
const message = (page, text) => page.getByRole('status').getByText(text, { exact: true }).waitFor()
const options = field => field.locator('option').evaluateAll(rows => rows.map(row => row.value))
const waitForRequest = (page, method, path) => page.waitForResponse(response =>
  response.request().method() === method && new URL(response.url()).pathname === path)

async function save(page, control, path, status = 200) {
  const result = waitForRequest(page, 'PUT', deliveryPath + path)
  await control.click()
  const response = await result
  assert.equal(response.status(), status)
  assert.ok((await response.request().allHeaders())['idempotency-key'])
  return response.json()
}

const digest = createHash('sha256').update('OneX artifact delivery browser fixture').digest('hex')
const overridePath = '/agent/' + digest
async function lookup(page, expectedMode, revision) {
  const response = waitForRequest(page, 'GET', deliveryPath + overridePath)
  await button(page, '读取设置').click()
  const result = await response
  assert.equal(result.status(), 200)
  assert.deepEqual(await result.json(), { kind: 'agent', sha256: digest, mode: expectedMode, revision })
  await message(page, '已读取单个制品设置。')
  assert.equal(await mode(page).inputValue(), expectedMode ?? '')
  assert.equal(await overrideSave(page).isDisabled(), true)
}

const dir = await mkdtemp(join(tmpdir(), 'onex-web-artifact-delivery-'))
const target = 'delivery-admin@example.test'
let code
let app
let browser
try {
  app = await createServer({
    dataDir: dir, hostname: '127.0.0.1', port: 0, heartbeatMs: 15000, tenantCacheSize: 2,
    presence: new MemoryPresence(), commit: 'test', codeSecret: crypto.randomUUID(),
    deliverCode: (_, value) => { code = value },
  })
  await seedTenant(app.store, { target, name: '制品交付联调', platformAdmin: true })
  const browserUrl = new URL(app.server.url)
  browserUrl.hostname = 'onex-delivery.test'
  browser = await chromium.launch({ channel: 'chrome',
    args: ['--disable-gpu', '--no-proxy-server', '--host-resolver-rules=MAP onex-delivery.test 127.0.0.1'] })
  const context = await browser.newContext({ baseURL: browserUrl.href, viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('/')
  assert.equal(await page.evaluate(() => window.isSecureContext), false)
  await openCodeLogin(page)
  await page.getByPlaceholder('邮箱或手机号').fill(target)
  await button(page, '发送验证码').click()
  await page.getByText('验证码已发送，请查收').waitFor()
  await page.getByPlaceholder('6 位验证码').fill(code)
  await button(page, '登录').click()
  await page.waitForURL(/#\/platform$/)
  await page.getByRole('link', { name: '运维管理', exact: true }).click()
  await page.getByRole('navigation', { name: '运维管理' })
    .getByRole('link', { name: '制品下载', exact: true }).click()
  await page.getByRole('heading', { name: '单个制品设置', exact: true }).waitFor()

  for (const [kind, label] of Object.entries(kinds)) {
    assert.equal(await select(page, label).inputValue(), 'local')
    assert.deepEqual(await options(select(page, label)), expectedModes(kind))
    assert.equal(await categorySave(page, kind).isDisabled(), true)
    await select(page, '制品类型').selectOption(kind)
    assert.deepEqual(await options(mode(page)), ['', ...expectedModes(kind)])
  }
  await select(page, kinds.agent).selectOption('cloud')
  assert.deepEqual(await save(page, categorySave(page, 'agent'), '/agent'), { kind: 'agent', mode: 'cloud', revision: 2 })
  await message(page, 'Agent 安装包已设为云端同域下载')
  await select(page, kinds.desktop).selectOption('redirect')
  assert.deepEqual(await save(page, categorySave(page, 'desktop'), '/desktop'), { kind: 'desktop', mode: 'redirect', revision: 2 })
  await message(page, 'OneX 安装包已设为云端重定向')

  const other = await context.newPage()
  other.setDefaultTimeout(5000)
  other.on('pageerror', error => errors.push(error.message))
  await other.goto(page.url())
  assert.equal(await select(other, kinds.agent).inputValue(), 'cloud')
  assert.equal(await select(other, kinds.desktop).inputValue(), 'redirect')
  await select(other, kinds.agent).selectOption('local')
  await save(other, categorySave(other, 'agent'), '/agent')
  await select(page, kinds.agent).selectOption('local')
  assert.equal((await save(page, categorySave(page, 'agent'), '/agent', 409)).error.code, 'conflict')
  await message(page, '设置已更新，请重新选择下载方式。')
  assert.equal(await select(page, kinds.agent).inputValue(), 'local')
  assert.equal(await categorySave(page, 'agent').isDisabled(), true)
  assert.equal(await select(page, kinds.desktop).inputValue(), 'redirect')

  await page.getByLabel('SHA-256', { exact: true }).fill('123')
  await button(page, '读取设置').click()
  await message(page, '请输入完整 SHA-256。')
  assert.equal(await mode(page).isDisabled(), true)
  await page.getByLabel('SHA-256', { exact: true }).fill(digest.toUpperCase())
  await lookup(page, null, 0)
  await mode(page).selectOption('cloud')
  assert.deepEqual(await save(page, overrideSave(page), overridePath), { kind: 'agent', sha256: digest, mode: 'cloud', revision: 1 })
  await message(page, '已保存单个制品设置。')
  await lookup(page, 'cloud', 1)

  await other.getByLabel('SHA-256', { exact: true }).fill(digest)
  await lookup(other, 'cloud', 1)
  await mode(other).selectOption('local')
  await save(other, overrideSave(other), overridePath)
  await mode(page).selectOption('')
  assert.equal((await save(page, overrideSave(page), overridePath, 409)).error.code, 'conflict')
  await message(page, '设置已更新，请重新读取。')
  assert.equal(await mode(page).isDisabled(), true)
  assert.equal(await overrideSave(page).isDisabled(), true)
  await lookup(page, 'local', 2)
  await mode(page).selectOption('')
  assert.deepEqual(await save(page, overrideSave(page), overridePath), { kind: 'agent', sha256: digest, mode: null, revision: 3 })
  await message(page, '已保存单个制品设置。')
  await lookup(page, null, 3)
  assert.deepEqual(errors, [])
  console.log('真实 Server 与 Chrome：五类制品、OneX 安装包独有重定向、按类型保存、摘要覆盖及恢复继承、两种 409 恢复均通过')
} finally {
  await browser?.close()
  await app?.close()
  await rm(dir, { recursive: true, force: true })
}
