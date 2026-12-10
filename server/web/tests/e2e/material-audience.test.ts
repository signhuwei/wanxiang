import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { ulid } from 'ulid'
import { withSpaceBrowser } from './space-server'

test('material detail UI renders shared content and clears it on private-material 404', async () => {
  await withSpaceBrowser(async ({ app, peer, page, origin, owner, api }) => {
    const caveId = 'cav_' + ulid()
    const stamp = new Date().toISOString()
    await app.store.tenant(peer.tenant).write(sql => {
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES (?,?,?,'discussion',1,?,?)`, [caveId, owner.id, '材料详情 UI 权限', stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'creator',?,?)",
        [caveId, owner.id, stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'member',?,?)",
        [caveId, peer.id, stamp, stamp])
    })
    const shared = await api('/materials', 'POST', {
      kind: 'note', title: '洞天共享材料', content: 'SHARED_MATERIAL_BODY', cave_id: caveId, audience: 'cave_members',
    }, 201, owner)
    const privateMaterial = await api('/materials', 'POST', {
      kind: 'note', title: '私人宝地材料', content: 'PRIVATE_MATERIAL_BODY', cave_id: caveId,
    }, 201, owner)
    assert.deepEqual(privateMaterial.audiences, ['private'])

    const peerLogin = await fetch(new URL('/v1/auth/password-login', app.server.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: peer.tenant, username: peer.username, password: peer.password, kind: 'web' }),
    })
    assert.equal(peerLogin.status, 200)
    const { token } = await peerLogin.json() as { token: string }
    const meResponse = await fetch(new URL('/v1/me', app.server.url), { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(meResponse.status, 200)
    const peerSession = { ...(await meResponse.json()), token }
    await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), peerSession)
    const sharedResponse = page.waitForResponse(response =>
      response.request().method() === 'GET' && response.url().includes('/v1/materials/' + shared.id))
    await page.goto(origin + '/index.html#/materials/' + encodeURIComponent(shared.id))
    const sharedResult = await sharedResponse
    assert.equal(sharedResult.status(), 200)
    const sharedPayload = await sharedResult.json()
    assert.deepEqual(sharedPayload.audiences, ['cave_members'])
    await page.getByRole('heading', { name: '洞天共享材料' }).waitFor()
    await page.getByText('可见范围：洞天成员', { exact: true }).waitFor()
    await page.getByText('SHARED_MATERIAL_BODY', { exact: true }).waitFor()

    const deniedResponse = page.waitForResponse(response =>
      response.request().method() === 'GET' && response.url().includes('/v1/materials/' + privateMaterial.id))
    await page.evaluate(id => { location.hash = '#/materials/' + encodeURIComponent(id) }, privateMaterial.id)
    assert.equal((await deniedResponse).status(), 404)
    await page.getByText('材料不存在或无权访问。').waitFor()
    assert.equal(await page.locator('[data-material-content]').count(), 0)
    assert.equal(await page.getByText('SHARED_MATERIAL_BODY', { exact: true }).count(), 0)
    assert.equal(await page.getByText('PRIVATE_MATERIAL_BODY', { exact: true }).count(), 0)
    assert.equal(await page.locator('[data-material-detail]').count(), 0)
    assert.equal(await page.locator('[data-material-error="not-found"]').count(), 1)
  })
}, 45_000)

test('material management page filters audiences, stash and project memory views', async () => {
  await withSpaceBrowser(async ({ app, member, page, origin, owner, api }) => {
    const caveId = 'cav_' + ulid()
    const stamp = new Date().toISOString()
    await app.store.tenant(member.tenant).write(sql => {
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES (?,?,?,'discussion',1,?,?)`, [caveId, owner.id, '材料列表洞天', stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'creator',?,?)",
        [caveId, owner.id, stamp, stamp])
    })
    const privateMaterial = await api('/materials', 'POST', {
      kind: 'note', title: '列表私人宝地', content: 'PRIVATE_LIST_BODY',
    }, 201, owner)
    const caveMaterial = await api('/materials', 'POST', {
      kind: 'note', title: '列表公共材料', content: 'SHARED_LIST_BODY', cave_id: caveId, audience: 'cave_members',
    }, 201, owner)
    const memoryMaterial = await api('/materials', 'POST', {
      kind: 'note', role: 'memory', title: '列表项目记忆', content: 'MEMORY_LIST_BODY', cave_id: caveId,
    }, 201, owner)
    const explicitMaterial = await api('/materials', 'POST', {
      kind: 'note', title: '列表指定材料', content: 'EXPLICIT_LIST_BODY', audience: 'explicit', readers: [member.id],
    }, 201, owner)
    const explicitMemory = await api('/materials', 'POST', {
      kind: 'note', role: 'memory', title: '列表指定记忆', content: 'EXPLICIT_MEMORY_LIST_BODY',
      cave_id: caveId, audience: 'explicit', readers: [member.id],
    }, 201, owner)
    assert.deepEqual(privateMaterial.audiences, ['private'])
    assert.deepEqual(caveMaterial.audiences, ['cave_members'])
    assert.deepEqual(memoryMaterial.audiences, ['cave_members'])
    assert.deepEqual(explicitMaterial.audiences, ['explicit'])
    assert.deepEqual(explicitMemory.audiences, ['explicit'])

    const login = await fetch(new URL('/v1/auth/password-login', app.server.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: owner.tenant, username: owner.username, password: owner.password, kind: 'web' }),
    })
    assert.equal(login.status, 200)
    const { token } = await login.json() as { token: string }
    const me = await fetch(new URL('/v1/me', app.server.url), { headers: { Authorization: 'Bearer ' + token } }).then(response => response.json())
    await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), { ...me, token })
    await page.goto(origin + '/index.html#/tenant/materials')
    await page.getByRole('heading', { name: '材料' }).waitFor()
    await page.getByText('列表私人宝地', { exact: true }).waitFor()
    await page.getByText('列表公共材料', { exact: true }).waitFor()
    await page.getByText('列表项目记忆', { exact: true }).waitFor()
    await page.getByText('列表指定材料', { exact: true }).waitFor()
    await page.getByText('列表指定记忆', { exact: true }).waitFor()
    assert.ok(await page.getByText('仅本人', { exact: true }).count() >= 1)
    assert.ok(await page.getByText('洞天成员', { exact: true }).count() >= 2)
    assert.ok(await page.getByText('指定接收人', { exact: true }).count() >= 2)

    const view = page.getByLabel('视图')
    const audience = page.getByLabel('受众')
    await view.selectOption('stash')
    await page.getByText('列表私人宝地', { exact: true }).waitFor()
    assert.equal(await page.getByText('列表公共材料', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表项目记忆', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表指定材料', { exact: true }).count(), 0)

    await view.selectOption('memory')
    await page.getByText('列表项目记忆', { exact: true }).waitFor()
    assert.equal(await page.getByText('列表私人宝地', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表公共材料', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表指定记忆', { exact: true }).count(), 0)

    await view.selectOption('all')
    await audience.selectOption('private')
    await page.getByText('列表私人宝地', { exact: true }).waitFor()
    assert.equal(await page.getByText('列表公共材料', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表项目记忆', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表指定材料', { exact: true }).count(), 0)

    await audience.selectOption('cave_members')
    await page.getByText('列表公共材料', { exact: true }).waitFor()
    await page.getByText('列表项目记忆', { exact: true }).waitFor()
    assert.equal(await page.getByText('列表私人宝地', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表指定材料', { exact: true }).count(), 0)

    await audience.selectOption('explicit')
    await page.getByText('列表指定材料', { exact: true }).waitFor()
    await page.getByText('列表指定记忆', { exact: true }).waitFor()
    assert.equal(await page.getByText('列表私人宝地', { exact: true }).count(), 0)
    assert.equal(await page.getByText('列表公共材料', { exact: true }).count(), 0)
  })
}, 45_000)

test('material audiences deny unauthorized detail reads without audit or mutation', async () => {
  await withSpaceBrowser(async ({ app, member, peer, tenantId, tenantOwner, owner, api }) => {
    const [{ tenantId: _tenant, ...explicit }, { tenantId: _other, ...outside }] = await Promise.all(['material-explicit', 'material-outsider'].map(username =>
      import('../../../test/member-work-fixture').then(module => module.seedWorkMember(app.store, member.tenant, username))))
    const caveId = 'cav_' + ulid()
    const stamp = new Date().toISOString()
    await app.store.tenant(member.tenant).write(sql => {
      sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at)
        VALUES (?,?,?,'discussion',1,?,?)`, [caveId, owner.id, '材料受众边界', stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'creator',?,?)",
        [caveId, owner.id, stamp, stamp])
      sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'member',?,?)",
        [caveId, peer.id, stamp, stamp])
    })
    const create = (data: object) => api('/materials', 'POST', {
      kind: 'note', title: '越权读验收', content: '不应向未授权用户返回', ...data,
    }, 201, owner)
    const privateMaterial = await create({})
    const caveMaterial = await create({ cave_id: caveId, audience: 'cave_members' })
    const explicitMaterial = await create({ audience: 'explicit', readers: [explicit.id] })
    assert.deepEqual(privateMaterial.audiences, ['private'])
    assert.deepEqual(caveMaterial.audiences, ['cave_members'])
    assert.deepEqual(explicitMaterial.audiences, ['explicit'])
    const ownerRead = await api(`/materials/${privateMaterial.id}`, 'GET', undefined, 200, owner)
    assert.equal(ownerRead.content, '不应向未授权用户返回')
    assert.deepEqual(ownerRead.audiences, ['private'])
    const memberRead = await api(`/materials/${caveMaterial.id}`, 'GET', undefined, 200, peer)
    assert.equal(memberRead.content, '不应向未授权用户返回')
    assert.deepEqual(memberRead.audiences, ['cave_members'])
    const explicitRead = await api(`/materials/${explicitMaterial.id}`, 'GET', undefined, 200, explicit)
    assert.equal(explicitRead.content, '不应向未授权用户返回')
    assert.deepEqual(explicitRead.audiences, ['explicit'])

    const db = app.store.tenant(member.tenant)
    const materials = [privateMaterial, caveMaterial, explicitMaterial]
    const auditCount = () => db.get(`SELECT count(*) AS n FROM audit WHERE action='material.read' AND target IN (?,?,?)`,
      materials.map(item => item.id))?.n
    for (const [reader, material] of [
      [peer, privateMaterial], [outside, privateMaterial], [outside, caveMaterial],
      [member, explicitMaterial], [outside, explicitMaterial],
    ] as const) {
      const before = auditCount()
      const result = await api(`/materials/${material.id}`, 'GET', undefined, 404, reader)
      assert.equal(result.error?.code, 'not_found', JSON.stringify(result))
      assert.equal(auditCount(), before, 'unauthorized reads must not create audit rows')
      assert.deepEqual(db.get('SELECT revision,content FROM materials WHERE id=?', [material.id]),
        { revision: 1, content: '不应向未授权用户返回' })
    }
    const beforeAuthorized = auditCount()
    assert.equal((await api(`/materials/${explicitMaterial.id}`, 'GET', undefined, 200, explicit)).content,
      '不应向未授权用户返回')
    assert.equal(auditCount(), beforeAuthorized + 1, 'authorized material reads must be audited')
  })
})
