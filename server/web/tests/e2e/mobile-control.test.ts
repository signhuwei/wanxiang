import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'bun:test'
import { withSpaceBrowser } from './space-server'

test('H1 mobile sessions view groups active Agents by space_id at 402×874', async () => {
  await withSpaceBrowser(async ({ app, member, page, origin }) => {
    const db = app.store.tenant(member.tenant)
    const device = 'dev_mobile_sessions'
    const space = 'spc_mobile_h1'
    const now = new Date().toISOString()
    await db.write(sql => {
      sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES (?,?,'Phone sessions fixture','darwin','arm64','test','hash','2099-01-01T00:00:00.000Z','active')`, [device, member.id])
      sql.run(`INSERT INTO spaces(id,name,owner_id,created_at) VALUES (?,?,?,?)`, [space, 'H1 mobile space', member.id, now])
      sql.run(`INSERT INTO agent_sessions
        (id,device_id,user_id,agent,agent_version,model,started_at,last_event_at,workspace_id,space_id)
        VALUES ('ses_h1_claude',?,?, 'claude-code','test','sonnet','2026-12-10T00:00:00.000Z','2026-12-10T00:04:00.000Z',NULL,? ),
               ('ses_h1_codex',?,?, 'codex','test','o4','2026-12-10T00:01:00.000Z','2026-12-10T00:03:00.000Z',NULL,? )`,
        [device, member.id, space, device, member.id, space])
    })
    const requests: URL[] = []
    page.on('request', request => {
      if (request.url().includes('/observe/sessions')) requests.push(new URL(request.url()))
    })
    await page.setViewportSize({ width: 402, height: 874 })
    await page.goto(origin + '/m#/sessions?space_id=' + space)
    await page.getByRole('heading', { name: '会话' }).waitFor()
    assert.ok(requests.some(url => url.pathname === '/v1/observe/sessions'
      && url.searchParams.get('space_id') === space
      && url.searchParams.get('status') === 'active'
      && url.searchParams.get('limit') === '25'))
    assert.equal(await page.locator('[data-session-id]').count(), 2)
    for (const id of ['ses_h1_claude', 'ses_h1_codex']) {
      const card = page.locator(`[data-session-id="${id}"]`)
      await card.getByText('active', { exact: true }).waitFor()
      assert.match(await card.innerText(), new RegExp(space))
      const box = await card.boundingBox()
      assert.ok(box && box.width <= 402)
    }
    for (const action of await page.locator('button:not(:disabled)').all()) {
      const box = await action.boundingBox()
      if (box) assert.ok(box.height >= 44, `touch target <44px: ${await action.innerText()}`)
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    const sessionLink = page.locator('[data-session-id="ses_h1_claude"] a').filter({ hasText: 'Claude Code' })
    await sessionLink.click()
    await page.getByRole('heading', { name: '会话消息' }).waitFor()
    await page.getByText('暂无消息。', { exact: true }).waitFor()
    assert.equal(await page.locator('[data-session-detail="ses_h1_claude"]').count(), 1)
  })
}, 45_000)

test('F4 mobile session messages show the Server receipt and deduplicate retry at 402×874', async () => {
  await withSpaceBrowser(async ({ app, member, page, origin, api }) => {
    const sessionId = 'ses_mobile_f4'
    const device = 'dev_mobile_f4'
    const db = app.store.tenant(member.tenant)
    await db.write(sql => {
      sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES (?,?,'Phone message fixture','darwin','arm64','test','hash','2099-01-01T00:00:00.000Z','active')`, [device, member.id])
      sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at)
        VALUES (?,?,?,'codex','test',?)`, [sessionId, device, member.id, new Date().toISOString()])
    })
    const messagesPath = `/sessions/${sessionId}/messages`
    const existing = await api(messagesPath, 'POST', { content: '服务端已有消息' }, 201)
    const content = '移动端 F4 消息\n' + 'long-unbroken-line'.repeat(40)
    const attempts: string[] = []
    let firstReceipt = ''
    await page.route('**/v1' + messagesPath, async route => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      attempts.push(request.headers()['idempotency-key'])
      if (attempts.length > 1) return route.continue()
      const saved = await route.fetch()
      assert.equal(saved.status(), 201)
      firstReceipt = (await saved.json()).message.id
      await route.abort('failed')
    })

    await page.setViewportSize({ width: 402, height: 874 })
    await page.goto(`${origin}/m#/sessions/${sessionId}`)
    const detail = page.locator(`[data-session-detail="${sessionId}"]`)
    await detail.getByText('服务端已有消息', { exact: true }).waitFor()
    assert.equal(await detail.locator(`[data-message-id="${existing.message.id}"]`).count(), 1)
    const input = detail.getByLabel('消息内容')
    const send = detail.getByRole('button', { name: '发送', exact: true })
    assert.equal(await send.isDisabled(), true)
    await input.fill(content)
    for (const control of [input, send, page.getByRole('link', { name: '返回会话列表' })]) {
      const box = await control.boundingBox()
      assert.ok(box && box.width >= 44 && box.height >= 44)
    }
    await send.click()
    await detail.getByText('网络连接失败，请检查网络后重试', { exact: true }).waitFor()
    assert.ok(firstReceipt)
    assert.equal(await input.inputValue(), content)
    assert.deepEqual(db.get('SELECT id FROM session_messages WHERE to_session=? AND content=?', [sessionId, content]),
      { id: firstReceipt })
    await page.evaluate(() => { location.hash = '#/sessions' })
    await page.getByRole('heading', { name: '会话', exact: true }).waitFor()
    await page.locator(`[data-session-id="${sessionId}"]`).getByRole('link', { name: 'Codex', exact: true }).click()
    await detail.locator(`[data-message-id="${firstReceipt}"]`).waitFor()
    assert.equal(await input.inputValue(), content)
    await send.click()
    await detail.getByText(`已发送，回执 ${firstReceipt}`, { exact: true }).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.equal(attempts.length, 2)
    assert.equal(attempts[0], attempts[1])
    const contentHash = createHash('sha256').update(content).digest('hex')
    assert.match(attempts[0], new RegExp(`^sm:${sessionId}:\\d+:${contentHash}$`))
    assert.deepEqual(db.all('SELECT id FROM session_messages WHERE to_session=? AND content=?', [sessionId, content]),
      [{ id: firstReceipt }])
    assert.equal(await detail.locator(`[data-message-id="${firstReceipt}"]`).count(), 1)
    assert.ok(await page.evaluate(() => innerWidth === 402 && innerHeight === 874 && document.documentElement.scrollWidth <= innerWidth))

    // Force the real Server to receive different content under the previous key.
    await page.unroute('**/v1' + messagesPath)
    await page.route('**/v1' + messagesPath, route => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      return route.continue({ headers: { ...request.headers(), 'idempotency-key': attempts[0] } })
    })
    const conflicting = '冲突后保留的草稿'
    await input.fill(conflicting)
    const conflict = page.waitForResponse(response => new URL(response.url()).pathname === '/v1' + messagesPath
      && response.request().method() === 'POST')
    await send.click()
    assert.equal((await conflict).status(), 409)
    await detail.getByText('消息发送冲突，请编辑内容后重试。', { exact: true }).waitFor()
    assert.equal(await input.inputValue(), conflicting)
    assert.deepEqual(db.get('SELECT count(*) AS total FROM session_messages WHERE to_session=?', [sessionId]), { total: 2 })

    await page.unroute('**/v1' + messagesPath)
    const revised = '编辑后重新发送'
    await input.fill(revised)
    const submitted = page.waitForResponse(response => new URL(response.url()).pathname === '/v1' + messagesPath
      && response.request().method() === 'POST')
    await send.click()
    const response = await submitted
    assert.equal(response.status(), 201)
    const { message } = await response.json()
    await detail.getByText(`已发送，回执 ${message.id}`, { exact: true }).waitFor()
    await detail.getByText(revised, { exact: true }).waitFor()
    assert.equal(await input.inputValue(), '')
  })
}, 45_000)

test('P4 mobile approvals list is read-only, paged and touch-accessible at 402×874', async () => {
  await withSpaceBrowser(async ({ app, member, page, origin, staticBase }) => {
    const db = app.store.tenant(member.tenant)
    const device = 'dev_mobile_approval'
    const token = 'mobile-fixture-token'
    const tokenHash = await import('../../../src/credentials').then(module => module.hash(token))
    await db.write(sql => sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
      VALUES (?,?,'Phone approval fixture','darwin','arm64','test',?,?,'active')`, [device, member.id, tokenHash, '2099-01-01T00:00:00.000Z']))
    await app.store.system.write(sql => sql.run('INSERT INTO device_directory(device_id,token_hash,tenant_id) VALUES (?,?,?)',
      [device, tokenHash, member.tenant]))
    await Promise.all(Array.from({ length: 27 }, (_, index) => db.write(sql => sql.run(`INSERT INTO approvals
      (id,install_id,instance_id,native_request_id,generation,request_revision,created_at)
      VALUES (?,?,?,?,1,1,?)`, [`apr_mobile_${String(index).padStart(2, '0')}`, device, `ins_mobile_${index}`,
      `req_mobile_${index}`, new Date(Date.now() + index).toISOString()]))))
    await db.write(sql => sql.run(`INSERT INTO agent_sessions
      (id,device_id,user_id,agent,agent_version,started_at,revision)
      VALUES ('ses_mobile_active',?,?,'codex','test',?,1)`, [device, member.id, new Date().toISOString()]))
    const login = await fetch(new URL('/v1/auth/password-login', app.server.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: member.tenant, username: member.username, password: member.password, kind: 'web' }),
    })
    assert.equal(login.status, 200)
    const sessionToken = (await login.json() as { token: string }).token
    await page.setViewportSize({ width: 402, height: 874 })
    await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), {
      token: sessionToken, user: { name: member.username }, tenant: { id: member.tenant, name: 'P4 验收租户' },
    })
    const requests: URL[] = []
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') pageErrors.push(message.text()) })
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname.includes('/approvals')) requests.push(url)
    })
    await page.goto(origin + '/m')
    try {
      await page.getByRole('heading', { name: '待处理批准' }).waitFor()
    } catch (error) {
      throw new Error(`mobile render failed: ${pageErrors.join(' | ')} body=${await page.locator('body').innerText()} requests=${requests.map(String).join(',')} cause=${error}`)
    }
    await page.getByText('apr_mobile_26').waitFor()
    assert.ok(requests.some(url => url.pathname === '/v1/approvals' && url.searchParams.get('limit') === '25'))
    assert.equal(await page.locator('[data-approval-id]').count(), 25)
    const firstPageIds = await page.locator('[data-approval-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-approval-id')))
    assert.equal(firstPageIds.length, 25)
    const activeButtons = page.locator('button:not(:disabled)')
    for (const button of await activeButtons.all()) {
      const box = await button.boundingBox()
      if (box) assert.ok(box.height >= 44, `touch target <44px: ${await button.innerText()} ${JSON.stringify(box)}`)
    }
    const target = page.locator('[data-approval-id="apr_mobile_26"]')
    for (const label of ['批准', '拒绝']) {
      const action = target.getByRole('button', { name: label, exact: true })
      const box = await action.boundingBox()
      assert.ok(box && box.height >= 44, `${label} touch target <44px`)
    }
    const decisionRequests: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().includes('/approvals/apr_mobile_26/decision')) decisionRequests.push(request.url())
    })
    await target.getByRole('button', { name: '拒绝', exact: true }).click()
    await target.waitFor({ state: 'detached' })
    assert.deepEqual(await db.get('SELECT decision FROM approvals WHERE id=?', ['apr_mobile_26']), { decision: 'rejected' })
    assert.equal(decisionRequests.length, 1)

    await page.getByRole('button', { name: '停止会话' }).click()
    await page.getByRole('button', { name: '停止会话' }).waitFor({ state: 'detached' })
    assert.ok((await db.get('SELECT ended_at FROM agent_sessions WHERE id=?', ['ses_mobile_active']) as { ended_at: string | null })?.ended_at)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  })
}, 45_000)
