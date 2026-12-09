import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../../src/store'
import { installP1Schema } from './p1-schema'
import { withSpaceBrowser } from './space-server'

const tenantId = 'ten_00000000000000000000000000'
const at = '2026-12-09T10:00:00Z'
const movedAt = '2026-12-09T11:00:00Z'

test('G1 SQLite: same names stay separate and a workspace can bind to only one space', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'onex-space-web-'))
  const store = new Store(dir, 1)
  try {
    const db = store.tenant(tenantId, true)
    await installP1Schema(db, ['049_spaces', '050_bus_streams', '051_bus_commands'])
    await db.write(sql => {
      sql.run("INSERT INTO members(user_id,role,status) VALUES ('usr_space','member','active')")
      for (const device of ['dev_first', 'dev_second']) {
        sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
          VALUES (?,'usr_space',?,'darwin','arm64','pk',?,?,'active')`, [device, device, device, movedAt])
      }
      for (const spaceId of ['spc_original', 'spc_other']) {
        sql.run("INSERT INTO spaces(id,name,owner_id,created_at) VALUES (?,'同名项目','usr_space',?)", [spaceId, at])
      }
      for (const [workspaceId, deviceId, root] of [
        ['wsp_original', 'dev_first', 'a'.repeat(64)], ['wsp_other', 'dev_first', 'b'.repeat(64)], ['wsp_second', 'dev_second', 'c'.repeat(64)],
      ]) {
        sql.run(`INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES (?,?,'usr_space','同名目录',?)`, [workspaceId, deviceId, root])
        sql.run("INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,'usr_space',?,?)", [deviceId, root, workspaceId])
      }
      for (const [spaceId, workspaceId] of [['spc_original', 'wsp_original'], ['spc_other', 'wsp_other']]) {
        sql.run('INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES (?,?,?)', [spaceId, workspaceId, at])
      }
      sql.run(`INSERT INTO bus_commands(id,tenant_id,sender_id,op_key,content_hash,action,target_kind,target_json,space_id,workspace_id,input_json,expires_at,created_at)
        VALUES ('cmd_history',?,'usr_space','op_history','fixture','run.request','edge_launch',?,'spc_original','wsp_original','{}',?,?)`, [tenantId, JSON.stringify({ kind: 'edge_launch', edge_id: 'dev_first' }), movedAt, at])
    })
    await assert.rejects(db.write(sql => sql.run('INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES (?,?,?)', ['spc_other', 'wsp_original', movedAt])), /UNIQUE constraint failed: space_workspaces\.workspace_id/)
    const newRoot = 'd'.repeat(64)
    await db.write(sql => {
      assert.equal(sql.run("UPDATE workspaces SET canonical_root_hash=? WHERE id='wsp_original'", [newRoot]).changes, 1)
      assert.equal(sql.run("UPDATE workspace_locations SET root_hash=? WHERE workspace_id='wsp_original'", [newRoot]).changes, 1)
      sql.run("INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES ('spc_original','wsp_second',?)", [movedAt])
    })
    const locations = (spaceId: string) => db.all(`SELECT w.id,w.device_id,l.root_hash FROM space_workspaces b JOIN workspaces w ON w.id=b.workspace_id JOIN workspace_locations l ON l.workspace_id=w.id WHERE b.space_id=? ORDER BY w.id`, [spaceId])
    assert.deepEqual(locations('spc_original'), [{ id: 'wsp_original', device_id: 'dev_first', root_hash: newRoot }, { id: 'wsp_second', device_id: 'dev_second', root_hash: 'c'.repeat(64) }])
    assert.deepEqual(locations('spc_other'), [{ id: 'wsp_other', device_id: 'dev_first', root_hash: 'b'.repeat(64) }])
    assert.equal(db.get('SELECT workspace_id FROM workspace_locations WHERE root_hash=?', ['a'.repeat(64)]), null)
    await db.write(sql => { assert.equal(sql.run("UPDATE space_workspaces SET space_id='spc_other',bound_at=? WHERE workspace_id='wsp_original'", [movedAt]).changes, 1) })
    assert.deepEqual(db.get("SELECT space_id,bound_at FROM space_workspaces WHERE workspace_id='wsp_original'"), { space_id: 'spc_other', bound_at: movedAt })
    assert.deepEqual(db.all("SELECT id,workspace_id FROM bus_commands WHERE space_id='spc_original'"), [{ id: 'cmd_history', workspace_id: 'wsp_original' }])
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
})

type BrowserFixture = Parameters<Parameters<typeof withSpaceBrowser>[0]>[0]
const firstDevice = 'dev_first', secondDevice = 'dev_second'
const originalDir = 'wsp_' + 'a'.repeat(32)
const sameNameDir = 'wsp_' + 'b'.repeat(32)
const movedDir = 'wsp_' + 'c'.repeat(32)
const secondDir = 'wsp_' + 'd'.repeat(32)

async function seedDirectory({ app, member }: BrowserFixture, id: string, device: string) {
  const root = id.slice(4).repeat(2)
  await app.store.tenant(member.tenant).write(sql => {
    sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
      VALUES (?,?,?,'darwin','arm64','pk',?,'2099-01-01T00:00:00Z','active') ON CONFLICT(id) DO NOTHING`,
    [device, member.id, device, device])
    sql.run(`INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash)
      VALUES (?,?,?,'同名普通目录',?)`, [id, device, member.id, root])
    sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,?,?,?)', [device, member.id, root, id])
  })
}

async function seedSession({ app, member }: BrowserFixture, id: string, workspace: string, agent: string, ended: boolean) {
  await app.store.tenant(member.tenant).write(sql => sql.run(`INSERT INTO agent_sessions
    (id,device_id,user_id,agent,agent_version,model,started_at,ended_at,last_event_at,workspace_id)
    VALUES (?,?,?,?,'test',?,?,?,?,?)`, [id, firstDevice, member.id, agent, id, at, ended ? movedAt : null, ended ? null : movedAt, workspace]))
}

const bindSpace = ({ api }: BrowserFixture, dir: string, input: { name: string } | { space_id: string }) =>
  api(`/workspaces/${dir}/space`, 'PUT', input)
const spacePath = (space: string) => `/index.html#/tenant/work?view=space&space_id=${space}`

async function readBrowserList({ page }: BrowserFixture, path: string, space: string, action: () => Promise<unknown>) {
  const [response] = await Promise.all([page.waitForResponse(res => {
    const url = new URL(res.url())
    return res.request().method() === 'GET' && url.pathname === '/v1' + path && url.searchParams.get('space_id') === space
  }), action()])
  const payload = await response.json()
  assert.equal(response.status(), 200, JSON.stringify(payload))
  assert.ok(Array.isArray(payload.items), JSON.stringify(payload))
  return payload.items
}

test('G1 browser: moved and cross-device work appears under the correct space_id', async () => {
  await withSpaceBrowser(async fixture => {
    const { page, api, origin } = fixture
    await seedDirectory(fixture, originalDir, firstDevice)
    await seedDirectory(fixture, sameNameDir, firstDevice)
    const create = (title: string, workspace_id: string) =>
      api('/work-items', 'POST', { executor_kind: 'open', title, workspace_id }, 201)
    const history = await create('历史工作项', originalDir)
    assert.equal(history.space_id, null, JSON.stringify(history))
    const original = await bindSpace(fixture, originalDir, { name: '同名空间' })
    const other = await bindSpace(fixture, sameNameDir, { name: '同名空间' })
    assert.notEqual(original.space_id, other.space_id)
    assert.deepEqual(await bindSpace(fixture, originalDir, { name: '同名空间' }), original)
    const conflict = await api(`/workspaces/${originalDir}/space`, 'PUT', { name: '另一个名字' }, 409)
    assert.equal(conflict.error?.detail?.reason, 'workspace_already_bound', JSON.stringify(conflict))
    const unrelated = await create('同名目录的独立工作项', sameNameDir)

    // The moved folder is discovered as a new physical workspace, then explicitly joined to the original space.
    await seedDirectory(fixture, movedDir, firstDevice)
    await seedDirectory(fixture, secondDir, secondDevice)
    await bindSpace(fixture, movedDir, { space_id: original.space_id })
    const joined = await bindSpace(fixture, secondDir, { space_id: original.space_id })
    assert.deepEqual(await bindSpace(fixture, secondDir, { space_id: original.space_id }), joined)
    const moved = await api(`/work-items/${history.id}`, 'PATCH', { workspace_id: movedDir, revision: history.revision })
    assert.equal(moved.space_id, original.space_id, JSON.stringify(moved))
    const remote = await create('第二台设备的工作项', secondDir)

    // Rebinding the physical workspace affects new work, not prior attribution.
    const rebound = await bindSpace(fixture, movedDir, { space_id: other.space_id })
    assert.equal(rebound.space_id, other.space_id)
    const fresh = await create('改绑后新工作项', movedDir)
    async function checkSpace(space: string, expected: { id: string; title: string; workspace: string; device: string }[]) {
      const items = await readBrowserList(fixture, '/work-items', space, () => page.goto(origin + spacePath(space)))
      assert.equal(items.length, expected.length, JSON.stringify(items))
      for (const { id, title, workspace, device } of expected) {
        const wire = items.find(row => row.id === id)
        assert.deepEqual([wire?.space_id, wire?.title, wire?.location?.workspace_id, wire?.location?.device_id, wire?.status],
          [space, title, workspace, device, 'draft'], JSON.stringify(items))
        const row = page.getByRole('row').filter({ hasText: title })
        for (const text of [wire.title, wire.location.workspace_id, wire.location.device_id, '草稿']) {
          await row.getByRole('cell', { name: text, exact: true }).waitFor()
        }
      }
      assert.equal(await page.locator('tbody tr').count(), expected.length)
    }
    await checkSpace(original.space_id, [
      { id: history.id, title: history.title, workspace: movedDir, device: firstDevice },
      { id: remote.id, title: remote.title, workspace: secondDir, device: secondDevice },
    ])
    await checkSpace(other.space_id, [
      { id: unrelated.id, title: unrelated.title, workspace: sameNameDir, device: firstDevice },
      { id: fresh.id, title: fresh.title, workspace: movedDir, device: firstDevice },
    ])
  })
}, 45_000)

test('H1 browser: a normal directory shows multiple Agent sessions and their status under space_id', async () => {
  await withSpaceBrowser(async fixture => {
    const { app, member, page, origin } = fixture
    await seedDirectory(fixture, originalDir, firstDevice)
    await seedDirectory(fixture, sameNameDir, firstDevice)
    await seedSession(fixture, 'ses-claude', originalDir, 'claude-code', false)
    await seedSession(fixture, 'ses-other', sameNameDir, 'codex', false)
    const { space_id: space } = await bindSpace(fixture, originalDir, { name: 'H1 普通目录' })
    await bindSpace(fixture, sameNameDir, { name: 'H1 另一个普通目录' })
    await seedSession(fixture, 'ses-codex', originalDir, 'codex', true)
    assert.equal(app.store.tenant(member.tenant).get('SELECT 1 FROM cave_workspace_bindings LIMIT 1'), null)

    await page.goto(origin + spacePath(space))
    const sessions = await readBrowserList(fixture, '/observe/sessions', space,
      () => page.getByRole('button', { name: '会话', exact: true }).click())
    assert.equal(sessions.length, 2, JSON.stringify(sessions))
    for (const [id, agent, agentName, state, label, lastActive] of [
      ['ses-claude', 'claude-code', 'Claude Code', 'active', '进行中', movedAt],
      ['ses-codex', 'codex', 'Codex', 'ended', '已结束', at],
    ]) {
      const wire = sessions.find(row => row.id === id)
      assert.deepEqual([wire?.space_id, wire?.agent, wire?.workspace_id, wire?.status, wire?.last_active_at],
        [space, agent, originalDir, state, lastActive], JSON.stringify(sessions))
      const formatted = await page.evaluate(async stamp => {
        const path = '/format.js'
        return (await import(path)).formatDateTime(stamp)
      }, wire.last_active_at)
      const row = page.getByRole('row').filter({ hasText: id })
      for (const text of [agentName, originalDir, firstDevice, label, formatted]) {
        await row.getByRole('cell', { name: text, exact: true }).waitFor()
      }
    }
    assert.equal(await page.locator('tbody tr').count(), 2)
  })
}, 45_000)
