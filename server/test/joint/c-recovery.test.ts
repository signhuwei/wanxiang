// C 组：三个中断窗口的恢复逻辑
import { test, expect } from 'bun:test'
import {
  recoverMissingReservation, recoverStartedCommand, recoverUnstartedCommand, reserveCommand,
  type CommandReservation,
} from '../../src/bus-commands'
import { instanceRecoverySession, queueInstanceRecovery } from '../../src/bus-instance-recovery'
import { ackDelivery, assignSequence, getOrCreateStream } from '../../src/bus-streams'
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

for (const [reply, expected] of [
  ['starting', 'starting'], ['running', 'running'], ['not_found', 'uncertain'],
] as const) {
  test(`C3: instance.query ${reply} → ${expected}，不重新投递或生成业务回执`, async () => {
    const { db, cleanup } = await setupDb()
    const sent: Record<string, unknown>[] = []
    const session = instanceRecoverySession({
      db: () => db,
      device: deviceId,
      now: () => at + 2000,
      timeoutMs: 60_000,
      authorized: () => true,
      send: message => sent.push(message),
      onTimeout: job => void job,
    })
    try {
      const { command_id, delivery_id } = await db.write(sql => {
        const { command_id } = issueRun(sql, 'test_op_c3')
        reserveCommand(sql, command_id, reservation, at)
        const { gen } = getOrCreateStream(sql, deviceId, at)
        const { delivery_id } = assignSequence(sql, deviceId, gen, command_id, at)
        ackDelivery(sql, delivery_id, at + 1000)
        return { command_id, delivery_id }
      })

      // The input generation of the host is independent of the delivery stream generation.
      const generation = 3
      await queueInstanceRecovery(db, 't1', deviceId, command_id, generation, at + 1000)
      session.pump()
      expect(sent).toEqual([{ type: 'instance.query', id: expect.any(String), command_id, generation }])
      await session.receive('unrelated_query', reply)
      expect(db.get('SELECT status FROM bus_instance_recoveries WHERE delivery_id=?', [delivery_id]))
        .toEqual({ status: 'pending' })

      // Simulated Edge response; Server correlates, persists and projects it.
      await session.receive(sent[0].id, reply)
      expect(recoverStartedCommand(db, command_id, generation)).toEqual({ status: expected })
      expect(recoverStartedCommand(db, command_id, generation - 1)).toEqual({ status: 'uncertain' })
      expect(db.all('SELECT id,stage,attempt_outcome,uncertain_reason FROM bus_deliveries WHERE command_id=?', [command_id]))
        .toEqual([{ id: delivery_id, stage: 'edge_received', attempt_outcome: reply === 'not_found' ? 'uncertain' : 'none',
          uncertain_reason: reply === 'not_found' ? 'instance_not_found' : null }])
      expect(db.get('SELECT last_assigned_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=1', [deviceId]))
        .toEqual({ last_assigned_seq: 1, last_resolved_seq: 0 })
      expect(db.all('SELECT id FROM bus_receipts WHERE target_delivery_id=?', [delivery_id])).toEqual([])
      expect(sent).toHaveLength(1)
    } finally {
      session.close()
      cleanup()
    }
  })
}
