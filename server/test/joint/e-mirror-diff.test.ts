// P2 mirror gate: every v2 work-item state must have an equivalent legacy row.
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
const statuses = [
  ['draft', 'assigned'],
  ['submitted', 'assigned'],
  ['claimed', 'working'],
  ['running', 'working'],
  ['returned', 'submitted'],
  ['accepted', 'accepted'],
  ['cancelled', 'assigned'],
  ['blocked', 'assigned'],
] as const

test('P2 v2 mirror: work_items and member_tasks have zero mapped-field differences for every status', async () => {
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
    const created = await db.write(sql => createV2MemberWorkItem(store, options, sql, userId, now, {
      executor_kind: 'member', executor_id: assignee, title: 'mirror title', body: 'mirror body',
    }, 'mirror-diff-key'))
    const workItemId = created.id
    const legacyId = 'task_' + workItemId.slice(3)

    for (const [index, [status, legacyStatus]] of statuses.entries()) {
      const revision = index + 1
      const title = `mirror title ${status}`
      const body = `mirror body ${status}`
      const item = await db.write(sql => {
        sql.run('UPDATE work_items SET title=?,body=?,status=?,revision=?,updated_at=? WHERE id=?',
          [title, body, status, revision, new Date(now + 1_000).toISOString(), workItemId])
        const current = sql.get<{
          id: string; owner_id: string; executor_id: string | null; title: string; body: string;
          status: string; revision: number; created_at: string; updated_at: string; cave_id: string | null;
        }>('SELECT id,owner_id,executor_id,title,body,status,revision,created_at,updated_at,cave_id FROM work_items WHERE id=?', [workItemId])!
        mirrorWorkItemToLegacy(sql, current, new Date(now + 1_000).toISOString())
        return current
      })

      const legacy = db.get<{
        id: string; issuer_id: string; assignee_id: string | null; title: string; description: string;
        status: string; revision: number; delivery_version: number; created_at: string; updated_at: string;
        cave_id: string | null;
      }>(`SELECT id,issuer_id,assignee_id,title,description,status,revision,delivery_version,created_at,updated_at,cave_id
        FROM member_tasks WHERE id=?`, [legacyId])

      expect(legacy, `mirror mismatch for work_items.status=${status}`).toEqual({
        id: legacyId,
        issuer_id: item.owner_id,
        assignee_id: item.executor_id,
        title: item.title,
        description: item.body,
        status: legacyStatus,
        revision: item.revision,
        delivery_version: 0,
        created_at: item.created_at,
        updated_at: item.updated_at,
        cave_id: item.cave_id,
      })
      expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM member_tasks WHERE id=? AND
        issuer_id=? AND assignee_id=? AND title=? AND description=? AND status=? AND revision=?
        AND delivery_version=0 AND created_at=? AND updated_at=? AND cave_id IS NULL`,
        [legacyId, item.owner_id, item.executor_id, item.title, item.body, legacyStatus,
          item.revision, item.created_at, item.updated_at])?.n).toBe(1)
    }

    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM work_items')?.n).toBe(1)
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM member_tasks')?.n).toBe(1)
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM work_item_outbox WHERE kind='work_item.compatibility'")?.n)
      .toBe(statuses.length)
  } finally {
    store.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
