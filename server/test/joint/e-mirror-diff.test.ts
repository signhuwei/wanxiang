// P2 mirror diff: compare a v2 work-item batch with its legacy member_tasks rows.
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedTenant } from '../../src/seed'
import { Store } from '../../src/store'
import {
  createV2MemberWorkItem,
  mirrorWorkItemToLegacy,
  setWorkItemWriteMode,
  workItemWriteMode,
} from '../../src/work-item-write'

const now = Date.parse('2026-12-10T00:00:00.000Z')
const stamp = new Date(now + 1_000).toISOString()
const statusMap = {
  draft: 'assigned', submitted: 'assigned', claimed: 'working', running: 'working',
  returned: 'submitted', accepted: 'accepted', cancelled: 'assigned', blocked: 'assigned',
} as const
const states = Object.keys(statusMap) as (keyof typeof statusMap)[]

type Diff = { work_item_id: string; member_task_id: string; field: string; expected: unknown; actual: unknown }
type WorkItemRow = {
  id: string
  owner_id: string
  executor_id: string | null
  title: string
  body: string
  status: keyof typeof statusMap
  revision: number
  created_at: string
  updated_at: string
  cave_id: string | null
}
type LegacyFields = {
  issuer_id: string
  assignee_id: string | null
  title: string
  description: string
  status: string
  revision: number
  delivery_version: number
  created_at: string
  updated_at: string
  cave_id: string | null
}

const workItemQuery = `SELECT id,owner_id,executor_id,title,body,status,revision,created_at,updated_at,cave_id
  FROM work_items WHERE id=?`

function memberTaskId(workItemId: string) {
  return 'task_' + workItemId.slice('wi_'.length)
}

function mirrorDiffs(db: ReturnType<Store['tenant']>, workItemIds: string[]): Diff[] {
  const differences: Diff[] = []
  for (const workItemId of workItemIds) {
    const item = db.get<WorkItemRow>(workItemQuery, [workItemId])
    const legacyId = memberTaskId(workItemId)
    const legacy = db.get<LegacyFields>(`SELECT issuer_id,assignee_id,title,description,status,revision,
      delivery_version,created_at,updated_at,cave_id FROM member_tasks WHERE id=?`, [legacyId])
    const ids = { work_item_id: workItemId, member_task_id: legacyId }
    if (!item || !legacy) {
      differences.push({ ...ids, field: 'row', expected: 'both rows present',
        actual: { work_item_present: item !== null, member_task_present: legacy !== null } })
      continue
    }
    const delivery = db.get<{ version: number }>(
      'SELECT coalesce(max(version),0) AS version FROM work_item_deliveries WHERE work_item_id=?', [workItemId])!
    const expected: LegacyFields = {
      issuer_id: item.owner_id, assignee_id: item.executor_id, title: item.title, description: item.body,
      status: statusMap[item.status], revision: item.revision, delivery_version: delivery.version,
      created_at: item.created_at, updated_at: item.updated_at, cave_id: item.cave_id,
    }
    for (const field of Object.keys(expected) as (keyof LegacyFields)[]) {
      if (expected[field] !== legacy[field]) {
        differences.push({ ...ids, field, expected: expected[field], actual: legacy[field] })
      }
    }
  }
  return differences
}

test('P2 work_item_mirror_diff: all v2 states match their legacy rows and drift reports the exact fields', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'onex-p2-mirror-diff-'))
  const store = new Store(dataDir, 2)
  try {
    const { tenantId, userId } = await seedTenant(store, { target: 'p2-mirror@example.test', now })
    const db = store.tenant(tenantId)
    const assignee = 'usr_mirror_assignee'
    await db.write(sql => {
      sql.run("INSERT INTO members(user_id,role,status) VALUES (?,'member','active')", [assignee])
      setWorkItemWriteMode(sql, 'v2', userId, now)
    })
    expect(workItemWriteMode(db)).toBe('v2')

    const options = { dataDir, codeSecret: 'mirror-test', now: () => now }
    const workItems = new Map<WorkItemRow['status'], { id: string; revision: number }>()
    for (const [index, state] of states.entries()) {
      const revision = index + 2
      const title = `mirror ${state}`
      const created = await db.write(sql => createV2MemberWorkItem(store, options, sql, userId, now, {
        executor_kind: 'member', executor_id: assignee, title, body: `${title} body`,
      }, `mirror-diff-${state}`))
      expect(created.status).toBe(201)
      workItems.set(state, { id: created.id, revision })

      const deliveryVersions = state === 'accepted' ? [1, 2] : state === 'returned' ? [1] : []
      await db.write(sql => {
        sql.run('UPDATE work_items SET title=?,body=?,status=?,revision=?,updated_at=? WHERE id=?',
          [`${title} updated`, `${title} revised body`, state, revision, stamp, created.id])
        for (const version of deliveryVersions) {
          sql.run(`INSERT INTO work_item_deliveries(work_item_id,version,content,sha256,created_at,return_reason)
            VALUES(?,?,?,?,?,NULL)`, [created.id, version, `${title} result ${version}`, 'a'.repeat(64), stamp])
        }
        const item = sql.get<WorkItemRow>(workItemQuery, [created.id])!
        mirrorWorkItemToLegacy(sql, item, stamp)
      })
    }

    const workItemIds = [...workItems.values()].map(item => item.id)
    const differences = mirrorDiffs(db, workItemIds)
    console.info(JSON.stringify({
      compared_pairs: workItemIds.length,
      mirror_difference_count: differences.length,
      differences,
    }, null, 2))
    expect(differences, JSON.stringify(differences, null, 2)).toEqual([])
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM work_items')?.n).toBe(states.length)
    expect(db.all<{ status: string; n: number }>(
      'SELECT status,count(*) AS n FROM member_tasks GROUP BY status ORDER BY status'))
      .toEqual([
        { status: 'accepted', n: 1 }, { status: 'assigned', n: 4 },
        { status: 'submitted', n: 1 }, { status: 'working', n: 2 },
      ])
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM work_item_outbox WHERE kind='work_item.compatibility'")?.n)
      .toBe(states.length)

    // Inject drift into one fixture row to verify that the report identifies each field and both values.
    const accepted = workItems.get('accepted')!
    const legacyId = memberTaskId(accepted.id)
    await db.write(sql => {
      sql.run("UPDATE member_tasks SET status='working',revision=?,delivery_version=1 WHERE id=?",
        [accepted.revision + 1, legacyId])
    })
    const ids = { work_item_id: accepted.id, member_task_id: legacyId }
    expect(mirrorDiffs(db, workItemIds)).toEqual([
      { ...ids, field: 'status', expected: 'accepted', actual: 'working' },
      { ...ids, field: 'revision', expected: accepted.revision, actual: accepted.revision + 1 },
      { ...ids, field: 'delivery_version', expected: 2, actual: 1 },
    ])
  } finally {
    store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
