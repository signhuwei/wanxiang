// P2 双写一致性：work_item_write_mode=v2 的事务、幂等与 outbox 重放。
// 这些用例依赖 Server bff965e 提供的 work-item-write.ts；实现线合入后在本分支运行。
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { iso } from '../../src/credentials'
import { seedTenant } from '../../src/seed'
import { Store } from '../../src/store'
import {
  createV2MemberWorkItem,
  replayWorkItemOutbox,
  setWorkItemWriteMode,
  workItemWriteMode,
} from '../../src/work-item-write'

const now = Date.parse('2026-12-10T00:00:00.000Z')
const input = (assignee_id: string, title = 'dual-write') => ({
  executor_kind: 'member', executor_id: assignee_id, title, body: 'body',
})

type Fixture = Awaited<ReturnType<typeof fixture>>

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'onex-p2-dual-write-joint-'))
  const store = new Store(dataDir, 2)
  const options = { dataDir } as never
  const { tenantId, userId } = await seedTenant(store, { target: 'p2-joint@example.test', now })
  const db = store.tenant(tenantId)
  const assignee = 'usr_p2_assignee'
  await db.write(sql => {
    sql.run("INSERT INTO members(user_id,role,status) VALUES (?,'member','active')", [assignee])
    setWorkItemWriteMode(sql, 'v2', userId, now)
  })
  expect(db.get('SELECT mode FROM work_item_write_mode WHERE id=1')).toEqual({ mode: 'v2' })
  expect(workItemWriteMode(db)).toBe('v2')

  async function create(key: string, body = input(assignee), afterWrite?: () => void) {
    return db.write(sql => {
      const result = createV2MemberWorkItem(store, options, sql, userId, now, body, key)
      afterWrite?.()
      return result
    })
  }

  async function close() {
    store.close()
    await rm(dataDir, { recursive: true, force: true })
  }

  return { db, create, close, assignee, userId, dataDir }
}

function assertPair(f: Fixture, workItemId: string) {
  const taskId = 'task_' + workItemId.slice(3)
  const workItem = f.db.get<Record<string, unknown>>(
    'SELECT id,owner_id,executor_kind,executor_id,title,body,status,revision,cave_id FROM work_items WHERE id=?',
    [workItemId])
  const task = f.db.get<Record<string, unknown>>(
    'SELECT id,issuer_id,assignee_id,title,description,status,revision,delivery_version,cave_id FROM member_tasks WHERE id=?',
    [taskId])
  expect(workItem).toMatchObject({ id: workItemId, owner_id: f.userId, executor_kind: 'member', executor_id: f.assignee,
    title: 'dual-write', body: 'body', status: 'draft', revision: 1, cave_id: null })
  expect(task).toEqual({ id: taskId, issuer_id: f.userId, assignee_id: f.assignee,
    title: 'dual-write', description: 'body', status: 'assigned', revision: 1, delivery_version: 0, cave_id: null })
  expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM work_items')?.n).toBe(1)
  expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM member_tasks')?.n).toBe(1)
  return { taskId, workItem: workItem!, task: task! }
}

test('P2 dual-write / crash before commit rolls back both tables and retry creates one pair', async () => {
  const f = await fixture()
  try {
    await expect(f.create('before-commit-key', undefined, () => {
      throw new Error('crash before commit')
    })).rejects.toThrow('crash before commit')
    expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM work_items')?.n).toBe(0)
    expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM member_tasks')?.n).toBe(0)
    expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM work_item_outbox')?.n).toBe(0)

    const created = await f.create('before-commit-key')
    expect(created).toMatchObject({ status: 201 })
    assertPair(f, created.id)
  } finally { await f.close() }
})

test('P2 dual-write / committed write with lost response replays the first result by op_key', async () => {
  const f = await fixture()
  try {
    const first = await f.create('lost-response-key')
    const firstId = first.id as string
    const firstCommandId = first.command_id as string
    const replay = await f.create('lost-response-key')
    expect(first).toMatchObject({ status: 201, id: expect.stringMatching(/^wi_/), command_id: expect.stringMatching(/^cmd_/) })
    expect(replay).toEqual({ status: 200, id: firstId, command_id: firstCommandId })
    assertPair(f, firstId)
    expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM work_item_outbox WHERE work_item_id=?', [firstId])?.n).toBe(1)
  } finally { await f.close() }
})

test('P2 dual-write / committed pair stays durable while outbox delivery fails, then replays once', async () => {
  const f = await fixture()
  try {
    const created = await f.create('outbox-crash-key')
    assertPair(f, created.id)
    expect(f.db.get('SELECT state,attempts FROM work_item_outbox WHERE command_id=?', [created.command_id]))
      .toEqual({ state: 'queued', attempts: 0 })

    const failed = await replayWorkItemOutbox(f.db, now, async () => { throw new Error('delivery process crashed') })
    expect(failed).toBe(1)
    expect(f.db.get('SELECT state,attempts,last_error FROM work_item_outbox WHERE command_id=?', [created.command_id]))
      .toEqual({ state: 'failed', attempts: 1, last_error: 'delivery process crashed' })
    assertPair(f, created.id)

    let delivered = 0
    const recovered = await replayWorkItemOutbox(f.db, now + 1001, async row => {
      delivered++
      expect(row.command_id).toBe(created.command_id)
      expect(row.work_item_id).toBe(created.id)
    })
    expect(recovered).toBe(1)
    expect(delivered).toBe(1)
    expect(f.db.get('SELECT state,attempts,delivered_at FROM work_item_outbox WHERE command_id=?', [created.command_id]))
      .toMatchObject({ state: 'delivered', attempts: 2, delivered_at: iso(now + 1001) })
    expect(await replayWorkItemOutbox(f.db, now + 1001, async () => { delivered++ })).toBe(0)
    expect(delivered).toBe(1)
    assertPair(f, created.id)
  } finally { await f.close() }
})

test('P2 dual-write / same op_key with changed content conflicts without a second pair or outbox command', async () => {
  const f = await fixture()
  try {
    const first = await f.create('same-key')
    await expect(f.create('same-key', input(f.assignee, 'changed'))).rejects.toThrow()
    assertPair(f, first.id)
    expect(f.db.get<{ n: number }>('SELECT count(*) AS n FROM work_item_outbox')?.n).toBe(1)
    expect(f.db.get('SELECT id,create_key_hash,create_fingerprint FROM work_items WHERE id=?', [first.id]))
      .toMatchObject({ id: first.id, create_key_hash: expect.any(String), create_fingerprint: expect.any(String) })
  } finally { await f.close() }
})
