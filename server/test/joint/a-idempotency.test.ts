// A 组：幂等与重发
import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QueuedDatabase } from '../../src/store'
import { issueCommand, reserveCommand } from '../../src/bus-commands'

const at = Date.parse('2026-12-09T16:30:00Z')
const stamp = '2026-12-09T16:30:00.000Z'

function setupDb(): { db: QueuedDatabase; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'onex-joint-test-'))
  const path = join(dir, 'test.sqlite')
  const raw = new Database(path, { create: true })
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')

  const migrations = join(import.meta.dir, '../../migrations/tenant')
  const files = readdirSync(migrations).filter(f => /^\d+_.+\.sql$/.test(f)).sort()

  for (const file of files) {
    const num = Number(file.split('_')[0])
    raw.exec(readFileSync(join(migrations, file), 'utf8'))
    raw.exec(`PRAGMA user_version = ${num}`)
  }

  raw.run('INSERT INTO members(user_id, role, status) VALUES (?, ?, ?)', ['u1', 'member', 'active'])
  raw.run('INSERT INTO spaces(id, name, owner_id, created_at) VALUES (?, ?, ?, ?)',
    ['spc_test', 'Test Space', 'u1', stamp])

  raw.close()
  const db = new QueuedDatabase(path, 'tenant')

  return {
    db,
    cleanup: () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('A1: 同一 op_key 重复提交返回同一 command_id，只启动一次', async () => {
  const { db, cleanup } = setupDb()
  try {
    const opKey = 'test_op_1'
    const command = {
      action: 'run.request',
      target_kind: 'member',
      target_json: JSON.stringify({ member_id: 'u1' }),
      space_id: 'spc_test',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'test task' }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    }

    const result1 = await db.write(sql =>
      issueCommand(sql, 't1', 'u1', opKey, 'h1', command, at)
    )

    const result2 = await db.write(sql =>
      issueCommand(sql, 't1', 'u1', opKey, 'h1', command, at)
    )

    expect(result1.command_id).toBe(result2.command_id)
    expect(result1.command_id).toMatch(/^cmd_/)

    const commands = db.all(`SELECT * FROM bus_commands WHERE op_key = ?`, [opKey])
    expect(commands).toHaveLength(1)
  } finally {
    cleanup()
  }
})

test('A2: 同一 op_key 不同内容抛出 conflict', async () => {
  const { db, cleanup } = setupDb()
  try {
    const opKey = 'test_op_2'
    const command1 = {
      action: 'run.request',
      target_kind: 'member',
      target_json: JSON.stringify({ member_id: 'u1' }),
      space_id: 'spc_test',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ v: 1 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    }

    await db.write(sql => issueCommand(sql, 't1', 'u1', opKey, 'h1', command1, at))

    const command2 = { ...command1, input_json: JSON.stringify({ v: 2 }) }

    await expect(async () => {
      await db.write(sql => issueCommand(sql, 't1', 'u1', opKey, 'h2', command2, at))
    }).toThrow()

    const commands = db.all(`SELECT * FROM bus_commands WHERE op_key = ?`, [opKey])
    expect(commands).toHaveLength(1)
    expect(commands[0].content_hash).toBe('h1')
  } finally {
    cleanup()
  }
})
