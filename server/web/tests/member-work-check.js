// Run with bun --no-env-file server/web/tests/member-work-check.js and local Google Chrome.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from '../../src/server.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { seedTenant } from '../../src/seed.ts'
import { seedWorkMember } from '../../test/member-work-fixture.ts'

const dir = await mkdtemp(join(tmpdir(), 'onex-member-work-web-'))
let app, browser
try {
  app = await createServer({ dataDir: dir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2,
    heartbeatMs: 15000, commit: 'member-work-browser', codeSecret: crypto.randomUUID(), presence: new MemoryPresence() })
  const { tenantId } = await seedTenant(app.store, { target: 'owner@work.test' })
  const author = await seedWorkMember(app.store, tenantId, 'author')
  const reviewer = await seedWorkMember(app.store, tenantId, 'reviewer')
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
  const title = '复核总用量'
  await button(issuer, '派发任务').click()
  await issuer.getByLabel('接收人', { exact: true }).selectOption(reviewer.id)
  await issuer.getByLabel('标题', { exact: true }).fill(title)
  await issuer.getByLabel('任务说明', { exact: true }).fill('请核对 12 和 18 的合计')
  await button(issuer.locator('.inline-foot'), '派发任务').click()
  await button(issuer, '刷新详情').waitFor()

  // The assignee was offline when the task was created.
  const worker = await openInbox(reviewer)
  await worker.getByRole('row', { name: new RegExp(title) }).click()
  await button(worker, '接单').click()
  await worker.getByLabel('成果正文').fill('30')
  await button(worker, '交付成果').click()
  await worker.locator('details[data-version="1"]').waitFor()

  await button(issuer, '刷新详情').click()
  await issuer.getByLabel('退回原因').fill('请补充计算过程和单位')
  await button(issuer, '退回修改').click()
  await issuer.getByText('请补充计算过程和单位', { exact: true }).waitFor()
  await button(worker, '刷新详情').click()
  await worker.getByLabel('成果正文').fill('12 + 18 = 30 毫橡皮')
  await button(worker, '交付成果').click()
  await worker.locator('details[data-version="2"]').waitFor()

  await button(issuer, '刷新详情').click()
  await issuer.getByText('12 + 18 = 30 毫橡皮', { exact: true }).waitFor()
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
  assert.deepEqual(errors, [])
  console.log('Two regular members signed in, completed two delivery versions and recovered the same receipt after losing the response.')
} finally {
  await browser?.close()
  await app?.close()
  await rm(dir, { recursive: true, force: true })
}
