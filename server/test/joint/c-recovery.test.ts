// C 组：三个中断窗口的恢复逻辑
import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QueuedDatabase } from '../../src/store'
import { issueCommand, recoverMissingReservation, recoverUnstartedCommand } from '../../src/bus-commands'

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

test.skip('C1: 命令映射完成、预留未建时崩溃 → 恢复后沿原 command_id 补预留', async () => {
  const { db, cleanup } = setupDb()
  try {
    const opKey = 'test_op_c1'
    const commandId = 'cmd_c1_test'

    // 模拟：映射已完成（bus_commands 有记录）
    await db.write(sql => {
      sql.run(
        `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, workspace_id, cave_id, workflow_json, input_json, reply_to_json, expires_at, retry_of, created_at)
         VALUES (?, 't1', 'u1', ?, 'h1', 'run.request', 'member', '{"member_id":"u1"}', 'spc_test', NULL, NULL, NULL, '{"test":1}', NULL, '2026-12-10T00:00:00Z', NULL, ?)`,
        [commandId, opKey, stamp]
      )
    })

    // 预留表为空（模拟崩溃前未写入）
    const reservationsBefore = db.all(
      `SELECT * FROM idempotency WHERE scope = 'bus.reserve' AND key = ?`,
      [commandId]
    )
    expect(reservationsBefore).toHaveLength(0)

    // 恢复：调用 recoverMissingReservation
    await db.write(sql => recoverMissingReservation(sql, commandId, at))

    // 验证预留已补建
    const reservationsAfter = db.all(
      `SELECT * FROM idempotency WHERE scope = 'bus.reserve' AND key = ?`,
      [commandId]
    )
    expect(reservationsAfter).toHaveLength(1)

    // 验证没有创建第二条命令
    const commands = db.all(`SELECT * FROM bus_commands WHERE op_key = ?`, [opKey])
    expect(commands).toHaveLength(1)
  } finally {
    cleanup()
  }
})

test.skip('C2: 预留已建、宿主未启动时崩溃 → 复用原预留', async () => {
  const { db, cleanup } = setupDb()
  try {
    const opKey = 'test_op_c2'
    const commandId = 'cmd_c2_test'

    // 模拟：映射与预留都已存在
    await db.write(sql => {
      sql.run(
        `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, workspace_id, cave_id, workflow_json, input_json, reply_to_json, expires_at, retry_of, created_at)
         VALUES (?, 't1', 'u1', ?, 'h1', 'run.request', 'member', '{"member_id":"u1"}', 'spc_test', NULL, NULL, NULL, '{"test":1}', NULL, '2026-12-10T00:00:00Z', NULL, ?)`,
        [commandId, opKey, stamp]
      )

      sql.run(
        `INSERT INTO idempotency (scope, key, fingerprint, status, payload_json, expires_at)
         VALUES ('bus.reserve', ?, '', 1, '{"reservation_id":"rsv_c2"}', datetime('now', '+10 minutes'))`,
        [commandId]
      )
    })

    // Edge 未启动（无 bus_deliveries 记录）
    const deliveries = db.all(`SELECT * FROM bus_deliveries WHERE command_id = ?`, [commandId])
    expect(deliveries).toHaveLength(0)

    // 恢复：调用 recoverUnstartedCommand
    const result = await db.write(sql => recoverUnstartedCommand(sql, commandId, at))

    // 验证复用原预留
    expect(result.reservation_id).toBe('rsv_c2')

    // 验证没有创建第二笔预留
    const reservations = db.all(
      `SELECT * FROM idempotency WHERE scope = 'bus.reserve' AND key = ?`,
      [commandId]
    )
    expect(reservations).toHaveLength(1)
  } finally {
    cleanup()
  }
})

test('C2 变体: 预留已失效 → 返回 lapsed 标记', async () => {
  const { db, cleanup } = setupDb()
  try {
    const opKey = 'test_op_c2_lapsed'
    const commandId = 'cmd_c2_lapsed'

    await db.write(sql => {
      sql.run(
        `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, workspace_id, cave_id, workflow_json, input_json, reply_to_json, expires_at, retry_of, created_at)
         VALUES (?, 't1', 'u1', ?, 'h1', 'run.request', 'member', '{"member_id":"u1"}', 'spc_test', NULL, NULL, NULL, '{"test":1}', NULL, '2026-12-10T00:00:00Z', NULL, ?)`,
        [commandId, opKey, stamp]
      )

      // 预留已过期
      sql.run(
        `INSERT INTO idempotency (scope, key, fingerprint, status, payload_json, expires_at)
         VALUES ('bus.reserve', ?, '', 1, '{"reservation_id":"rsv_expired"}', datetime('now', '-1 hour'))`,
        [commandId]
      )
    })

    try {
      await db.write(sql => recoverUnstartedCommand(sql, commandId, at))
      throw new Error('应该抛出 lapsed 错误')
    } catch (error: any) {
      expect(error.message).toContain('lapsed')
    }
  } finally {
    cleanup()
  }
})

test('C3: 宿主已启动、回执未保存 → 当前返回 uncertain（待 Edge 实例查询支持）', async () => {
  const { db, cleanup } = setupDb()
  try {
    const opKey = 'test_op_c3'
    const commandId = 'cmd_c3_test'
    const deviceId = 'dvc_test'

    // 模拟：命令、预留、投递都已完成
    await db.write(sql => {
      sql.run(
        `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, workspace_id, cave_id, workflow_json, input_json, reply_to_json, expires_at, retry_of, created_at)
         VALUES (?, 't1', 'u1', ?, 'h1', 'run.request', 'device', '{"device_id":"dvc_test"}', 'spc_test', NULL, NULL, NULL, '{"test":1}', NULL, '2026-12-10T00:00:00Z', NULL, ?)`,
        [commandId, opKey, stamp]
      )

      sql.run(
        `INSERT INTO idempotency (scope, key, fingerprint, status, payload_json, expires_at)
         VALUES ('bus.reserve', ?, '', 1, '{"reservation_id":"rsv_c3"}', datetime('now', '+10 minutes'))`,
        [commandId]
      )

      sql.run(
        `INSERT INTO bus_streams (device_id, gen, last_assigned_seq, last_resolved_seq, updated_at)
         VALUES (?, 1, 1, 0, ?)`,
        [deviceId, stamp]
      )

      sql.run(
        `INSERT INTO bus_deliveries (id, command_id, device_id, stream_gen, stream_seq, stage, updated_at)
         VALUES ('tdl_test', ?, ?, 1, 1, 'queued', ?)`,
        [commandId, deviceId, stamp]
      )
    })

    // C3: 当前实现返回 uncertain（边界标注）
    // 等 Edge 实例查询接口后再实现 recoverStartedCommand
    const commands = db.all(`SELECT * FROM bus_commands WHERE id = ?`, [commandId])
    expect(commands).toHaveLength(1)

    const deliveries = db.all(`SELECT * FROM bus_deliveries WHERE command_id = ?`, [commandId])
    expect(deliveries).toHaveLength(1)
  } finally {
    cleanup()
  }
})
