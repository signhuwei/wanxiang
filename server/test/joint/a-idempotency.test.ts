// A 组：幂等与重发
import { test, expect } from 'bun:test'
import { issueCommand } from '../../src/bus-commands'
import { at, setupDb } from './fixture'

test('A1: 同一 op_key 重复提交返回同一 command_id，只启动一次', async () => {
  const { db, cleanup } = await setupDb()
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
  const { db, cleanup } = await setupDb()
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

    expect(db.all('SELECT content_hash FROM bus_commands WHERE op_key = ?', [opKey]))
      .toEqual([{ content_hash: 'h1' }])
  } finally {
    cleanup()
  }
})
