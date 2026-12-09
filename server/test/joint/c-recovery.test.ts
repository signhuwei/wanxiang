// C 组：三个中断窗口的恢复逻辑
// CONTRACT-PENDING(C3): Edge instance.query(command_id, generation) 接通后，加测恢复已存在宿主且不重启。
import { test, expect } from 'bun:test'
import {
  recoverMissingReservation, recoverStartedCommand, recoverUnstartedCommand, reserveCommand,
  type CommandReservation,
} from '../../src/bus-commands'
import { assignSequence, getOrCreateStream } from '../../src/bus-streams'
import { at, deviceId, issueRun, setupDb, stamp } from './fixture'

const reservation = {
  device_id: deviceId,
  native_session_id: 'ses_joint',
  model_id: 'test-model',
  lease_id: 'lse_joint',
  reserved_milli: 500,
  nonce: 'nonce_joint',
  state: 'held',
} satisfies Omit<CommandReservation, 'command_id'>

function storedReservations(db: Awaited<ReturnType<typeof setupDb>>['db']) {
  return db.all<{ key: string; payload_json: string }>(
    "SELECT key, payload_json FROM idempotency WHERE scope = 'bus.reserve'",
  )
}

test('C1: 命令映射完成、预留未建时崩溃 → 沿原 command_id 补预留', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const opKey = 'test_op_c1'
    const { command_id } = await db.write(sql => issueRun(sql, opKey))
    expect(storedReservations(db)).toEqual([])
    expect(db.get('SELECT reservation_id FROM bus_commands WHERE id = ?', [command_id]))
      .toEqual({ reservation_id: null })

    const reservation_id = await db.write(sql => recoverMissingReservation(sql, command_id, reservation, at + 1000))
    expect(reservation_id).toMatch(/^rsv_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(await db.write(sql => recoverMissingReservation(sql, command_id, reservation, at + 2000)))
      .toBe(reservation_id)
    expect(storedReservations(db)).toEqual([
      { key: reservation_id, payload_json: JSON.stringify({ ...reservation, command_id }) },
    ])
    expect(db.all('SELECT id, reservation_id FROM bus_commands WHERE op_key = ?', [opKey]))
      .toEqual([{ id: command_id, reservation_id }])
    expect(recoverUnstartedCommand(db, command_id, at + 2000)).toEqual({
      status: 'can_launch', reservation_id, reservation: { ...reservation, command_id },
    })
  } finally {
    cleanup()
  }
})

test('C2: 预留已建、宿主未启动时崩溃 → 复用原预留', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const { command_id, reservation_id } = await db.write(sql => {
      const { command_id } = issueRun(sql, 'test_op_c2')
      return { command_id, reservation_id: reserveCommand(sql, command_id, reservation, at) }
    })
    expect(db.all('SELECT id FROM bus_deliveries WHERE command_id = ?', [command_id])).toEqual([])
    const original = storedReservations(db)
    expect(original).toHaveLength(1)

    expect(recoverUnstartedCommand(db, command_id, at + 1000)).toEqual({
      status: 'can_launch', reservation_id, reservation: { ...reservation, command_id },
    })
    expect(storedReservations(db)).toEqual(original)
    expect(db.get('SELECT reservation_id FROM bus_commands WHERE id = ?', [command_id]))
      .toEqual({ reservation_id })
  } finally {
    cleanup()
  }
})

test('C2 变体: 预留已失效 → 返回 lapsed 和原预留身份', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const { command_id, reservation_id } = await db.write(sql => {
      const { command_id } = issueRun(sql, 'test_op_c2_lapsed')
      const reservation_id = reserveCommand(sql, command_id, reservation, at)
      sql.run("UPDATE idempotency SET expires_at = ? WHERE scope = 'bus.reserve' AND key = ?", [stamp, reservation_id])
      return { command_id, reservation_id }
    })
    const original = storedReservations(db)
    expect(original).toHaveLength(1)
    expect(recoverUnstartedCommand(db, command_id, at + 1000)).toEqual({
      status: 'lapsed', reason: 'reservation_lapsed', reservation_id, reservation: { ...reservation, command_id },
    })
    expect(storedReservations(db)).toEqual(original)
  } finally {
    cleanup()
  }
})

test('C3 回退: 缺少宿主证据时返回 uncertain，不再分配投递', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const { command_id, delivery_id } = await db.write(sql => {
      const { command_id } = issueRun(sql, 'test_op_c3')
      reserveCommand(sql, command_id, reservation, at)
      const stream = getOrCreateStream(sql, deviceId, at)
      return { command_id, ...assignSequence(sql, deviceId, stream.gen, command_id, at) }
    })
    expect(recoverStartedCommand(db, command_id, 1)).toEqual({ status: 'uncertain' })
    expect(db.all('SELECT id FROM bus_deliveries WHERE command_id = ?', [command_id]))
      .toEqual([{ id: delivery_id }])
  } finally {
    cleanup()
  }
})
