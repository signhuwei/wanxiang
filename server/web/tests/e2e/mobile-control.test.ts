import assert from 'node:assert/strict'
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
    await page.getByText('暂无消息可显示。', { exact: true }).waitFor()
    assert.equal(await page.locator('[data-session-detail="ses_h1_claude"]').count(), 1)
    const input = page.getByLabel('消息内容')
    const inputBox = await input.boundingBox()
    assert.ok(inputBox && inputBox.height >= 88)
    const send = page.getByRole('button', { name: '发送', exact: true })
    const sendBox = await send.boundingBox()
    assert.ok(sendBox && sendBox.height >= 44)
    assert.equal(await send.isDisabled(), true)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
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
