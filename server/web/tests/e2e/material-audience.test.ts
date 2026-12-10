import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { ulid } from 'ulid'
import { withSpaceBrowser } from './space-server'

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
    assert.equal((await api(`/materials/${privateMaterial.id}`, 'GET', undefined, 200, owner)).content, '不应向未授权用户返回')
    assert.equal((await api(`/materials/${caveMaterial.id}`, 'GET', undefined, 200, peer)).content, '不应向未授权用户返回')
    assert.equal((await api(`/materials/${explicitMaterial.id}`, 'GET', undefined, 200, explicit)).content, '不应向未授权用户返回')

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
