import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { ulid } from 'ulid'
import { withSpaceBrowser } from './space-server'

test('P4-C mobile materials lists audiences and opens a read-only detail at 402×874', async () => {
  await withSpaceBrowser(async ({ app, member, page, origin, owner, api }) => {
    const caveId = 'cav_' + ulid()
    const stamp = new Date().toISOString()
    await app.store.tenant(member.tenant).write(sql => {
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES (?,?,?,'discussion',1,?,?)`, [caveId, owner.id, '移动材料洞天', stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'creator',?,?)",
        [caveId, owner.id, stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'member',?,?)",
        [caveId, member.id, stamp, stamp])
    })
    const privateMaterial = await api('/materials', 'POST', {
      kind: 'note', title: '移动私人材料', content: 'PRIVATE_MOBILE_BODY',
    }, 201, owner)
    const shared = await api('/materials', 'POST', {
      kind: 'note', title: '移动洞天材料', content: 'SHARED_MOBILE_BODY', cave_id: caveId, audience: 'cave_members',
    }, 201, owner)
    const explicit = await api('/materials', 'POST', {
      kind: 'note', title: '移动指定材料', content: 'EXPLICIT_MOBILE_BODY', audience: 'explicit', readers: [member.id],
    }, 201, owner)
    await app.store.tenant(member.tenant).write(sql => {
      for (let index = 0; index < 23; index += 1) {
        const id = `mat_mobile_padding_${String(index).padStart(2, '0')}`
        sql.run(`INSERT INTO materials(id,cave_id,owner_id,kind,role,title,revision,sha256,content,created_at)
          VALUES (?,NULL,?,'note','material',?,1,NULL,?,?)`,
          [id, owner.id, '移动分页材料 ' + String(index).padStart(2, '0'), 'PADDING_BODY', '2000-01-01T00:00:00.000Z'])
        sql.run("INSERT INTO material_audiences(material_id,audience) VALUES (?,'private')", [id])
      }
    })

    const ownerLogin = await fetch(new URL('/v1/auth/password-login', app.server.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: owner.tenant, username: owner.username, password: owner.password, kind: 'web' }),
    })
    assert.equal(ownerLogin.status, 200)
    const ownerToken = (await ownerLogin.json() as { token: string }).token
    const ownerMe = await fetch(new URL('/v1/me', app.server.url), {
      headers: { Authorization: 'Bearer ' + ownerToken },
    }).then(response => response.json())
    await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), {
      ...ownerMe, token: ownerToken,
    })
    await page.setViewportSize({ width: 402, height: 874 })
    const requests: URL[] = []
    page.on('request', request => {
      if (request.url().includes('/v1/materials')) requests.push(new URL(request.url()))
    })
    await page.goto(origin + '/m#/materials')
    await page.getByRole('heading', { name: '材料', exact: true }).waitFor()
    for (const title of ['移动私人材料', '移动洞天材料', '移动指定材料']) {
      await page.getByRole('link', { name: title, exact: true }).waitFor()
    }
    assert.ok(requests.some(url => url.pathname === '/v1/materials' && url.searchParams.get('limit') === '25'))
    assert.equal(await page.locator('[data-material-id]').count(), 25)
    for (const [audience, label] of [['private', '仅本人'], ['cave_members', '洞天成员'], ['explicit', '指定接收人']] as const) {
      const chip = page.locator(`[data-material-audience="${audience}"]`).first()
      await chip.waitFor()
      assert.match(await chip.innerText(), new RegExp(`${audience}.*${label}`))
    }
    assert.ok(await page.getByRole('button', { name: '下一页', exact: true }).count() === 1)
    await page.getByRole('button', { name: '下一页', exact: true }).click()
    await page.getByText('移动私人材料', { exact: true }).waitFor({ state: 'detached' })
    assert.equal(await page.getByText(/^移动分页材料 \d{2}$/, { exact: true }).count(), 1)
    assert.ok(requests.some(url => url.pathname === '/v1/materials' && url.searchParams.get('cursor')))
    for (const button of await page.locator('button:not(:disabled)').all()) {
      const box = await button.boundingBox()
      if (box) assert.ok(box.height >= 44, `touch target <44px: ${await button.innerText()}`)
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    const detailResponse = page.waitForResponse(response =>
      response.request().method() === 'GET' && response.url().includes('/v1/materials/' + shared.id))
    await page.goto(origin + '/m#/materials/' + encodeURIComponent(shared.id))
    assert.equal((await detailResponse).status(), 200)
    await page.getByRole('heading', { name: '移动洞天材料', exact: true }).waitFor()
    await page.getByText('cave_members · 洞天成员', { exact: true }).waitFor()
    await page.getByText('SHARED_MOBILE_BODY', { exact: true }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    const memberLogin = await fetch(new URL('/v1/auth/password-login', app.server.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: member.tenant, username: member.username, password: member.password, kind: 'web' }),
    })
    assert.equal(memberLogin.status, 200)
    const memberToken = (await memberLogin.json() as { token: string }).token
    const memberMe = await fetch(new URL('/v1/me', app.server.url), {
      headers: { Authorization: 'Bearer ' + memberToken },
    }).then(response => response.json())
    const db = app.store.tenant(member.tenant)
    const beforeAudit = db.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE action='material.read' AND target=?", [privateMaterial.id])?.n
    const browser = page.context().browser()
    assert.ok(browser)
    const deniedContext = await browser.newContext({ viewport: { width: 402, height: 874 } })
    const deniedPage = await deniedContext.newPage()
    await deniedPage.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), {
      ...memberMe, token: memberToken,
    })
    const deniedResponse = deniedPage.waitForResponse(response =>
      response.request().method() === 'GET' && response.url().includes('/v1/materials/' + privateMaterial.id))
    await deniedPage.goto(origin + '/m#/materials/' + encodeURIComponent(privateMaterial.id))
    assert.equal((await deniedResponse).status(), 404)
    await deniedPage.getByText('材料不存在或无权访问', { exact: true }).waitFor()
    assert.equal(await deniedPage.locator('[data-material-content]').count(), 0)
    assert.equal(await deniedPage.locator('[data-material-error="not-found"]').count(), 1)
    assert.ok(await deniedPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM audit WHERE action='material.read' AND target=?", [privateMaterial.id])?.n,
      beforeAudit)
    assert.deepEqual(db.get('SELECT revision,content FROM materials WHERE id=?', [privateMaterial.id]),
      { revision: 1, content: 'PRIVATE_MOBILE_BODY' })
    await deniedContext.close()
    assert.ok(explicit.id)
  })
}, 45_000)
