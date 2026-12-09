import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../../src/store'
import { installP1Schema } from './p1-schema'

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
        ['wsp_original', 'dev_first', 'a'.repeat(64)],
        ['wsp_other', 'dev_first', 'b'.repeat(64)],
        ['wsp_second', 'dev_second', 'c'.repeat(64)],
      ]) {
        sql.run(`INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash)
          VALUES (?,?,'usr_space','同名目录',?)`, [workspaceId, deviceId, root])
        sql.run("INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES (?,'usr_space',?,?)",
          [deviceId, root, workspaceId])
      }
      for (const [spaceId, workspaceId] of [['spc_original', 'wsp_original'], ['spc_other', 'wsp_other']]) {
        sql.run('INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES (?,?,?)', [spaceId, workspaceId, at])
      }
      sql.run(`INSERT INTO bus_commands(id,tenant_id,sender_id,op_key,content_hash,action,target_kind,target_json,
        space_id,workspace_id,input_json,expires_at,created_at)
        VALUES ('cmd_history',?,'usr_space','op_history','fixture','run.request','edge_launch',?,
          'spc_original','wsp_original','{}',?,?)`, [tenantId, JSON.stringify({ kind: 'edge_launch', edge_id: 'dev_first' }), movedAt, at])
    })

    await assert.rejects(db.write(sql => sql.run('INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES (?,?,?)',
      ['spc_other', 'wsp_original', movedAt])), /UNIQUE constraint failed: space_workspaces\.workspace_id/)

    const newRoot = 'd'.repeat(64)
    await db.write(sql => {
      assert.equal(sql.run("UPDATE workspaces SET canonical_root_hash=? WHERE id='wsp_original'", [newRoot]).changes, 1)
      assert.equal(sql.run("UPDATE workspace_locations SET root_hash=? WHERE workspace_id='wsp_original'", [newRoot]).changes, 1)
      sql.run("INSERT INTO space_workspaces(space_id,workspace_id,bound_at) VALUES ('spc_original','wsp_second',?)", [movedAt])
    })
    const locations = (spaceId: string) => db.all(`SELECT w.id,w.device_id,l.root_hash FROM space_workspaces b
      JOIN workspaces w ON w.id=b.workspace_id JOIN workspace_locations l ON l.workspace_id=w.id
      WHERE b.space_id=? ORDER BY w.id`, [spaceId])
    assert.deepEqual(locations('spc_original'), [
      { id: 'wsp_original', device_id: 'dev_first', root_hash: newRoot },
      { id: 'wsp_second', device_id: 'dev_second', root_hash: 'c'.repeat(64) },
    ])
    assert.deepEqual(locations('spc_other'), [{ id: 'wsp_other', device_id: 'dev_first', root_hash: 'b'.repeat(64) }])
    assert.equal(db.get('SELECT workspace_id FROM workspace_locations WHERE root_hash=?', ['a'.repeat(64)]), null)

    // Model an explicit rebind of the moved location. Command history retains the space recorded at issue time.
    await db.write(sql => {
      assert.equal(sql.run("UPDATE space_workspaces SET space_id='spc_other',bound_at=? WHERE workspace_id='wsp_original'", [movedAt]).changes, 1)
    })
    assert.deepEqual(db.get("SELECT space_id,bound_at FROM space_workspaces WHERE workspace_id='wsp_original'"),
      { space_id: 'spc_other', bound_at: movedAt })
    assert.deepEqual(db.all("SELECT id,workspace_id FROM bus_commands WHERE space_id='spc_original'"),
      [{ id: 'cmd_history', workspace_id: 'wsp_original' }])
    assert.deepEqual(db.all("SELECT id FROM bus_commands WHERE space_id='spc_other'"), [])
  } finally {
    await store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// CONTRACT-PENDING: Server must register busV1Routes and confirm authenticated space reads and response fields.
test.skip('G1 browser: moved and cross-device work appears under the correct space_id')
test.skip('H1 browser: a normal directory shows multiple Agent sessions and their status under space_id')
