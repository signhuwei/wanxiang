// P2/061 migration rehearsal: backfill cave_workspace_bindings into work_item_locations.
// The source binding table remains available as the read-only historical record.
// The test is skipped until Server lands server/migrations/tenant/061_*.sql.
import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const migrationDir = join(import.meta.dir, '../../migrations/tenant')
const migration061 = readdirSync(migrationDir).find(file => /^061_.+\.sql$/.test(file))
const stamp = '2026-12-10T12:00:00.000Z'
const owner = 'usr_binding_owner'
const device = 'dev_binding_fixture'
const caves = ['cav_binding_root', 'cav_binding_child', 'cav_binding_grandchild'] as const
const workspaces = ['wsp_binding_root', 'wsp_binding_child', 'wsp_binding_grandchild'] as const
const workItems = ['wi_binding_root', 'wi_binding_child', 'wi_binding_grandchild'] as const
const hashes = ['1', '2', '3'].map(value => value.repeat(64))

function runMigrationsThrough(db: Database, version: number) {
  const files = readdirSync(migrationDir)
    .filter(file => /^\d+_.+\.sql$/.test(file))
    .filter(file => Number(file.split('_', 1)[0]) <= version)
    .sort()
  for (const file of files) {
    const next = Number(file.split('_', 1)[0])
    db.transaction(() => {
      db.exec(readFileSync(join(migrationDir, file), 'utf8'))
      db.exec(`PRAGMA user_version = ${next}`)
    })()
  }
}

function seedTenantWithBindings(db: Database) {
  db.exec('PRAGMA foreign_keys=ON')
  runMigrationsThrough(db, 60)
  db.exec(`
    INSERT INTO members(user_id,role,status) VALUES ('${owner}','owner','active');
    INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
      VALUES ('${device}','${owner}','binding fixture','darwin','arm64','pk-binding','tok-binding','2099-01-01T00:00:00.000Z','active');
    INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES
      ('${workspaces[0]}','${device}','${owner}','root','${hashes[0]}'),
      ('${workspaces[1]}','${device}','${owner}','child','${hashes[1]}'),
      ('${workspaces[2]}','${device}','${owner}','grandchild','${hashes[2]}');
    INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES
      ('${device}','${owner}','${hashes[0]}','${workspaces[0]}'),
      ('${device}','${owner}','${hashes[1]}','${workspaces[1]}'),
      ('${device}','${owner}','${hashes[2]}','${workspaces[2]}');
    INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at) VALUES
      ('${caves[0]}','${owner}','root','review',1,'${stamp}','${stamp}'),
      ('${caves[1]}','${owner}','child','review',1,'${stamp}','${stamp}'),
      ('${caves[2]}','${owner}','grandchild','review',1,'${stamp}','${stamp}');
    INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES
      ('${caves[0]}','${owner}','creator','${stamp}','${stamp}'),
      ('${caves[1]}','${owner}','creator','${stamp}','${stamp}'),
      ('${caves[2]}','${owner}','creator','${stamp}','${stamp}');
    INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at) VALUES
      ('${caves[0]}','${owner}','${workspaces[0]}','${device}','${stamp}'),
      ('${caves[1]}','${owner}','${workspaces[1]}','${device}','${stamp}'),
      ('${caves[2]}','${owner}','${workspaces[2]}','${device}','${stamp}');
    INSERT INTO work_items(id,owner_id,executor_kind,executor_id,cave_id,workspace_id,title,body,status,revision,created_at,updated_at) VALUES
      ('${workItems[0]}','${owner}','member','${owner}','${caves[0]}','${workspaces[0]}','root item','root body','draft',1,'${stamp}','${stamp}'),
      ('${workItems[1]}','${owner}','member','${owner}','${caves[1]}','${workspaces[1]}','child item','child body','draft',1,'${stamp}','${stamp}'),
      ('${workItems[2]}','${owner}','member','${owner}','${caves[2]}','${workspaces[2]}','grandchild item','grandchild body','draft',1,'${stamp}','${stamp}');
    DELETE FROM work_item_locations;
  `)
}

function run061(db: Database) {
  if (!migration061) throw new Error('061 migration is not present')
  db.transaction(() => {
    db.exec(readFileSync(join(migrationDir, migration061), 'utf8'))
    db.exec('PRAGMA user_version = 61')
  })()
}

test.skipIf(!migration061)(
  'P2 061 migration backfills cave_workspace_bindings into work_item_locations without deleting legacy bindings',
  () => {
    const db = new Database(':memory:')
    try {
      seedTenantWithBindings(db)
      const bindingsBefore = db.query(`SELECT cave_id,user_id,workspace_id,device_id,created_at
        FROM cave_workspace_bindings ORDER BY cave_id`).all()

      run061(db)

      expect(db.query(`SELECT work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence
        FROM work_item_locations ORDER BY work_item_id`).all()).toEqual([
        { work_item_id: workItems[1], workspace_id: workspaces[1], device_id: device, user_id: owner,
          root_hash: hashes[1], claimed_at: stamp, released_at: stamp, evidence: 'manual' },
        { work_item_id: workItems[2], workspace_id: workspaces[2], device_id: device, user_id: owner,
          root_hash: hashes[2], claimed_at: stamp, released_at: stamp, evidence: 'manual' },
        { work_item_id: workItems[0], workspace_id: workspaces[0], device_id: device, user_id: owner,
          root_hash: hashes[0], claimed_at: stamp, released_at: stamp, evidence: 'manual' },
      ])

      expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM cave_workspace_bindings b
        JOIN work_items i ON i.cave_id=b.cave_id AND i.workspace_id=b.workspace_id
        JOIN work_item_locations l ON l.work_item_id=i.id AND l.workspace_id=b.workspace_id
        WHERE l.device_id=b.device_id AND l.user_id=b.user_id`).get()).toEqual({ n: 3 })
      expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM work_item_locations l
        LEFT JOIN work_items i ON i.id=l.work_item_id
        LEFT JOIN workspaces w ON w.id=l.workspace_id AND w.device_id=l.device_id AND w.user_id=l.user_id
        WHERE i.id IS NULL OR w.id IS NULL`).get()).toEqual({ n: 0 })
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])

      // Migration is copy-only: old cave/workspace bindings remain unchanged.
      expect(db.query(`SELECT cave_id,user_id,workspace_id,device_id,created_at
        FROM cave_workspace_bindings ORDER BY cave_id`).all()).toEqual(bindingsBefore)
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='cave_workspace_bindings'").get())
        .toEqual({ n: 1 })
    } finally { db.close() }
  },
)
