// CONTRACT-PENDING(B1–B3 wire): the fixture supplies Edge frames and persisted
// native evidence. Use production frame handlers when bus_deliver, bus_cancel_result
// and bus_receipt are wired. These cases exercise the Server bus-streams functions.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { advanceResolvedSeq, ackDelivery, assignSequence, changeGeneration, getOrCreateStream, tombstoneDelivery } from '../../src/bus-streams'
import { hash, iso } from '../../src/credentials'
import type { QueuedDatabase } from '../../src/store'
import { at, deviceId, expiresAt, issueRun, setupDb } from './fixture'

const logDir = join(import.meta.dir, 'logs')
type Delivery = { id: string; stream_seq: number; stage: string }

function edgeInbox(gen: number, initialSeq: number, started = new Set<string>()) {
  const inbox = new Map<number, string>()
  const tombstones = new Map<number, string>()
  let ackedSeq = initialSeq
  return {
    started,
    receive(items: (Delivery & { command_id: string })[]) {
      for (const item of items) {
        if (item.stage === 'skipped') {
          tombstones.set(item.stream_seq, item.id)
          inbox.delete(item.stream_seq)
        } else {
          inbox.set(item.stream_seq, item.id)
        }
      }
      while (inbox.has(ackedSeq + 1) || tombstones.has(ackedSeq + 1)) ackedSeq++
    },
    start(commandId: string) {
      if (started.has(commandId)) return false
      started.add(commandId)
      return true
    },
    ack() {
      const ids = [...inbox.values(), ...tombstones.values()].sort()
      return { acked_seq: ackedSeq, ids, digest: hash(`${gen}\n${ids.join('\n')}`) }
    },
    snapshot() {
      return { generation: gen, acked_seq: ackedSeq, inbox: [...inbox.keys()].sort(), tombstones: [...tombstones.keys()].sort() }
    },
  }
}

type Edge = ReturnType<typeof edgeInbox>

function frameLog(db: QueuedDatabase, name: string) {
  mkdirSync(logDir, { recursive: true })
  const path = join(logDir, `${name}.jsonl`)
  writeFileSync(path, '')
  let step = 0
  return (action: string, streamSeq: number[], edge: Edge, conclusion: string, frame?: unknown) => {
    const streams = db.all(`SELECT gen,last_assigned_seq,last_resolved_seq FROM bus_streams
      WHERE device_id=? ORDER BY gen`, [deviceId])
    const deliveries = db.all(`SELECT id,stream_gen,stream_seq,stage,skip_reason FROM bus_deliveries
      WHERE device_id=? ORDER BY stream_gen,stream_seq`, [deviceId])
    writeFileSync(path, JSON.stringify({ step: ++step, action, stream_seq: streamSeq, ...edge.snapshot(),
      frame, streams, deliveries, conclusion }) + '\n', { flag: 'a' })
  }
}

async function seedStream(db: QueuedDatabase, seq: number) {
  return db.write(sql => {
    const { gen } = getOrCreateStream(sql, deviceId, at)
    sql.run('UPDATE bus_streams SET last_assigned_seq=?,last_resolved_seq=? WHERE device_id=? AND gen=?', [seq, seq, deviceId, gen])
    return gen
  })
}

async function issueDelivery(db: QueuedDatabase, opKey: string, gen: number, now: number, expiry = expiresAt) {
  return db.write(sql => {
    const { command_id } = issueRun(sql, opKey, expiry, now)
    const { delivery_id: id, stream_seq } = assignSequence(sql, deviceId, gen, command_id, now)
    return { id, command_id, stream_seq, stage: 'queued' }
  })
}

function projection(db: QueuedDatabase, gen: number) {
  return db.all<Delivery & { command_id: string }>(`SELECT id,command_id,stream_seq,stage FROM bus_deliveries
    WHERE device_id=? AND stream_gen=? ORDER BY stream_seq`, [deviceId, gen])
}

function stream(db: QueuedDatabase, gen: number) {
  return db.get('SELECT last_assigned_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, gen])
}

async function applyAck(db: QueuedDatabase, ack: ReturnType<Edge['ack']>, now: number) {
  await db.write(sql => { for (const id of ack.ids) ackDelivery(sql, id, now) })
}

// Seed the output of the currently missing receipt ingestion. Only sequence
// resolution below is production behavior. The frame and rows identify the
// generation explicitly so an old receipt can have a different historical stage.
async function seedNativeEvidence(db: QueuedDatabase, delivery: Delivery, gen: number, stage: 'session_received' | 'failed', now: number) {
  await db.write(sql => {
    const evidence = JSON.stringify({ generation: gen, kind: 'native_turn' })
    sql.run(`INSERT INTO bus_receipts (id,target_delivery_id,stage,source,evidence_json,evidence_hash,at)
      VALUES (?, ?, ?, 'native_record', ?, ?, ?)`, [`receipt_${delivery.id}`, delivery.id, stage, evidence, hash(evidence), iso(now)])
    sql.run(`UPDATE bus_deliveries SET stage=?,attempt_outcome=?,evidence_source='native_record',
      last_evidence_json=?,updated_at=? WHERE id=?`, [stage, stage === 'failed' ? 'failed' : 'ok', evidence, iso(now), delivery.id])
    advanceResolvedSeq(sql, deviceId, gen, now)
  })
}

test('§7 B1: 41 的 ACK 丢失后连续确认到 42，迟到证据解析 41，重复 ACK 幂等', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const log = frameLog(db, 'b1-ack-lost-late-receipt')
    const gen = await seedStream(db, 40)
    const edge = edgeInbox(gen, 40)
    const first = await issueDelivery(db, 'op_b1_41', gen, at + 1000)
    expect(first.stream_seq).toBe(41)
    edge.receive([first])
    expect(edge.start(first.command_id)).toBe(true)
    const lost = edge.ack()
    expect(lost.acked_seq).toBe(41)
    log('drop_bus_ack', [41], edge, '41 已入箱并开始执行，ACK 未转交 Server。', lost)
    expect(projection(db, gen)).toEqual([first])

    log('bus_cancel_result', [41], edge, '模拟 Edge 回报宿主已启动。', { outcome: 'already_started' })
    const second = await issueDelivery(db, 'op_b1_42', gen, at + 2000)
    expect(second.stream_seq).toBe(42)
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, last_resolved_seq: 40 })
    expect(projection(db, gen)).toEqual([first, second])
    edge.receive([second])
    const ack = edge.ack()
    expect(ack).toMatchObject({ acked_seq: 42, ids: [first.id, second.id] })
    await applyAck(db, ack, at + 3000)
    log('bus_ack', [41, 42], edge, '两条均已入箱，解析游标应停在 40。', ack)
    const next = { ...second, stage: 'edge_received' }
    expect(projection(db, gen)).toEqual([{ ...first, stage: 'edge_received' }, next])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, last_resolved_seq: 40 })

    await seedNativeEvidence(db, first, gen, 'session_received', at + 4000)
    log('seed_late_native_receipt', [41], edge, '夹具提供 41 原生证据，Server 解析游标应推进到 41。')
    const resolved = { ...first, stage: 'session_received' }
    expect(projection(db, gen)).toEqual([resolved, next])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, last_resolved_seq: 41 })
    const before = db.all('SELECT * FROM bus_deliveries ORDER BY stream_seq')
    await applyAck(db, ack, at + 5000)
    log('duplicate_bus_ack', [41, 42], edge, '复报 ACK，投递内容和解析游标均应保持原值。', ack)
    expect(db.all('SELECT * FROM bus_deliveries ORDER BY stream_seq')).toEqual(before)
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, last_resolved_seq: 41 })
  } finally {
    cleanup()
  }
})

test('§7 B2: 未下发的 41 过期成墓碑，随 42 入箱并保持 skipped', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const log = frameLog(db, 'b2-undelivered-expiry-tombstone')
    const gen = await seedStream(db, 40)
    const edge = edgeInbox(gen, 40)
    const expiry = at + 2000
    const first = await issueDelivery(db, 'op_b2_41', gen, at + 1000, iso(expiry))
    const second = await issueDelivery(db, 'op_b2_42', gen, expiry + 1000)
    expect([first.stream_seq, second.stream_seq]).toEqual([41, 42])
    log('assign', [41, 42], edge, '41 在过期前未下发。')
    await db.write(sql => tombstoneDelivery(sql, first.id, 'expired', expiry + 1000))
    const batch = projection(db, gen)
    expect(batch).toEqual([{ ...first, stage: 'skipped' }, second])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, last_resolved_seq: 41 })
    edge.receive(batch)
    const ack = edge.ack()
    log('simulate_bus_deliver', [41, 42], edge, '用已落库的 skipped 记录构造 41 墓碑，并与 42 同批下发。',
      batch.map(row => ({ id: row.id, stream_seq: row.stream_seq, tombstone: row.stage === 'skipped' })))
    expect(edge.snapshot()).toMatchObject({ acked_seq: 42, inbox: [42], tombstones: [41] })
    expect(ack.ids).toEqual([first.id, second.id])
    await applyAck(db, ack, expiry + 2000)
    log('bus_ack', [41, 42], edge, '墓碑被 ACK 后仍为 skipped，42 为 edge_received。', ack)
    expect(projection(db, gen)).toEqual([{ ...first, stage: 'skipped' }, { ...second, stage: 'edge_received' }])
    expect(db.get('SELECT skip_reason,evidence_source FROM bus_deliveries WHERE id=?', [first.id]))
      .toEqual({ skip_reason: 'expired', evidence_source: null })
    expect(db.all('SELECT id FROM bus_receipts WHERE target_delivery_id=?', [first.id])).toEqual([])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, last_resolved_seq: 41 })
  } finally {
    cleanup()
  }
})

test('§7 B3: 换代重发复用 command_id，旧代迟到证据保留在历史', async () => {
  const { db, cleanup } = await setupDb()
  try {
    const log = frameLog(db, 'b3-same-op-key-across-generations')
    const opKey = 'op_b3_cross_gen'
    const gen1 = await seedStream(db, 0)
    const first = await issueDelivery(db, opKey, gen1, at + 1000)
    const oldEdge = edgeInbox(gen1, 0)
    oldEdge.receive([first])
    expect(oldEdge.start(first.command_id)).toBe(true)
    await applyAck(db, oldEdge.ack(), at + 2000)
    log('generation_1_inbox', [1], oldEdge, '模拟宿主已启动一次，Server 只有入箱证据。')

    const changed = await db.write(sql => changeGeneration(sql, deviceId, at + 3000))
    expect(changed).toEqual({ new_gen: 2, redelivered: 1 })
    const gen2 = changed.new_gen
    const retry = await db.write(sql => issueRun(sql, opKey, undefined, at + 4000))
    expect(retry.command_id).toBe(first.command_id)
    expect(db.all('SELECT id FROM bus_commands WHERE op_key=?', [opKey])).toEqual([{ id: first.command_id }])
    const fresh = projection(db, gen2)
    expect(fresh).toEqual([{ id: expect.any(String), stream_seq: 1, command_id: first.command_id, stage: 'queued' }])
    const edge = edgeInbox(gen2, 0, oldEdge.started)
    edge.receive(fresh)
    expect(edge.start(fresh[0].command_id)).toBe(false)
    await applyAck(db, edge.ack(), at + 5000)
    log('generation_2_redelivery', [1], edge, '重发沿用命令身份，模拟 Edge 拒绝重复启动。')
    const current = projection(db, gen2)
    const currentStream = stream(db, gen2)
    expect(current).toEqual([{ ...fresh[0], stage: 'edge_received' }])
    expect(currentStream).toEqual({ last_assigned_seq: 1, last_resolved_seq: 0 })

    await seedNativeEvidence(db, first, gen1, 'session_received', at + 6000)
    log('seed_late_generation_1_receipt', [1], edge, '夹具将迟到证据写入旧代，Server 仅解析旧代游标。')
    expect(projection(db, gen1)).toEqual([{ ...first, stage: 'session_received' }])
    expect(stream(db, gen1)).toEqual({ last_assigned_seq: 1, last_resolved_seq: 1 })
    expect(projection(db, gen2)).toEqual(current)
    expect(stream(db, gen2)).toEqual(currentStream)
    expect(edge.started.size).toBe(1)
  } finally {
    cleanup()
  }
})
