// §7: real Server bus-streams and wire handlers, with a simulated Edge inbox and host.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assignSequence, changeGeneration, getOrCreateStream } from '../../src/bus-streams'
import { bindBusExecution, busWireSession, requestBusWithdrawal } from '../../src/bus-wire'
import { hash, iso } from '../../src/credentials'
import type { QueuedDatabase } from '../../src/store'
import { at, deviceId, expiresAt, issueRun, setupDb, stamp } from './fixture'

type Item = { command_id: string; target_delivery_id: string; stream_seq: number; tombstone?: true; command?: unknown }
type Batch = { type: 'bus_deliver'; id: string; stream: { device_id: string; gen: number }; commands: Item[] }

function edgeInbox(gen: number, initialSeq: number, started = new Set<string>()) {
  const inbox = new Map<number, Item>()
  const tombstones = new Map<number, Item>()
  let ackedSeq = initialSeq
  return {
    started,
    receive(batch: Batch) {
      expect(batch.stream).toEqual({ gen, device_id: deviceId })
      for (const item of batch.commands) {
        if (item.tombstone) {
          tombstones.set(item.stream_seq, item)
          inbox.delete(item.stream_seq)
        } else inbox.set(item.stream_seq, item)
      }
      while (inbox.has(ackedSeq + 1) || tombstones.has(ackedSeq + 1)) ackedSeq++
      const ids = [...inbox.values(), ...tombstones.values()].map(item => item.target_delivery_id).sort()
      return { type: 'bus_ack', stream: batch.stream, re: batch.id, acked_seq: ackedSeq, ids, digest: hash(`${gen}\n${ids.join('\n')}`) }
    },
    start(seq: number) {
      const item = inbox.get(seq)
      if (!item || started.has(item.command_id)) return false
      started.add(item.command_id)
      return true
    },
    snapshot() {
      return { generation: gen, acked_seq: ackedSeq, inbox: [...inbox.keys()], tombstones: [...tombstones.keys()] }
    },
  }
}

async function scenario(name: string, initialSeq: number) {
  const { db, cleanup } = await setupDb()
  try {
    const dir = join(import.meta.dir, 'logs/latest')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${name}.jsonl`)
    writeFileSync(path, '')
    let step = 0
    let now = at
    const frames: Record<string, unknown>[] = []
    const wire = busWireSession({ tenant: 't1', device: deviceId, user: 'u1', db: () => db,
      now: () => now, authorized: () => true, send: frame => frames.push(frame) })
    const gen = await db.write(sql => {
      const { gen } = getOrCreateStream(sql, deviceId, now)
      // Treat the prefix as already delivered, acknowledged and resolved.
      sql.run('UPDATE bus_streams SET last_assigned_seq=?,acked_seq=?,last_resolved_seq=? WHERE device_id=? AND gen=?',
        [initialSeq, initialSeq, initialSeq, deviceId, gen])
      return gen
    })
    function log(action: string, stream_seq: number[], edge: ReturnType<typeof edgeInbox>, conclusion: string, frame?: unknown) {
      const streams = db.all('SELECT gen,last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? ORDER BY gen', [deviceId])
      const deliveries = db.all(`SELECT id,command_id,stream_gen,stream_seq,stage,skip_reason,cancel_outcome FROM bus_deliveries
        WHERE device_id=? ORDER BY stream_gen,stream_seq`, [deviceId])
      writeFileSync(path, JSON.stringify({ step: ++step, action, stream_seq, ...edge.snapshot(), frame, streams, deliveries, conclusion }) + '\n', { flag: 'a' })
    }
    async function issue(opKey: string, streamGen = gen, expiry = expiresAt) {
      return db.write(sql => {
        const { command_id } = issueRun(sql, opKey, expiry, now)
        return { command_id, ...assignSequence(sql, deviceId, streamGen, command_id, now) }
      })
    }
    async function bind(deliveryId: string, generation: number) {
      const binding = { session_id: `ses_b_${generation}`, generation, instance_id: `ins_b_${generation}` }
      await db.write(sql => {
        sql.run(`INSERT INTO agent_sessions(id, device_id, user_id, agent, agent_version, started_at)
          VALUES (?, ?, 'u1', 'codex', 'test', ?)`, [binding.session_id, deviceId, stamp])
        bindBusExecution(sql, 't1', deliveryId, binding)
      })
      return binding
    }
    async function nextFrame(type: string) {
      await wire.pump()
      expect(frames).toHaveLength(1)
      const frame = frames.shift()!
      expect(frame.type).toBe(type)
      return frame
    }
    return { cleanup, db, gen, issue, bind, nextFrame, wire, log, tick: () => { now += 1000 } }
  } catch (error) {
    cleanup()
    throw error
  }
}

function stream(db: QueuedDatabase, gen: number) {
  return db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, gen])
}

function stages(db: QueuedDatabase, gen: number) {
  return db.all('SELECT stream_seq,stage FROM bus_deliveries WHERE device_id=? AND stream_gen=? ORDER BY stream_seq', [deviceId, gen])
}

function receipt(command_id: string, binding: Awaited<ReturnType<Awaited<ReturnType<typeof scenario>>['bind']>>) {
  return { type: 'bus_receipt', command_id, ...binding, stage: 'session_received', source: 'native_record', evidence: { kind: 'native_turn' } }
}

test('§7 B1: 41 ACK 丢失，连续确认到 42，迟到证据只解析 41，重复 ACK 幂等', async () => {
  const { cleanup, db, gen, issue, bind, nextFrame, wire, log, tick } = await scenario('b1-ack-lost-late-receipt', 40)
  try {
    const first = await issue('op_b1_41')
    const edge = edgeInbox(gen, 40)
    const sent41 = await nextFrame('bus_deliver') as Batch
    expect(sent41.commands).toEqual([{ command_id: first.command_id, target_delivery_id: first.delivery_id, stream_seq: 41, command: expect.any(Object) }])
    const lost = edge.receive(sent41)
    expect(edge.start(41)).toBe(true)
    const binding = await bind(first.delivery_id, 3)
    log('bus_deliver', [41], edge, '41 已入箱并开始执行。', sent41)
    log('drop_bus_ack', [41], edge, '41 的 ACK 未到 Server。', lost)
    expect(lost.acked_seq).toBe(41)
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 41, acked_seq: 40, last_resolved_seq: 40 })

    tick()
    await db.write(sql => requestBusWithdrawal(sql, 't1', deviceId, first.command_id, 'user_request', at + 1000))
    const cancel = await nextFrame('bus_cancel')
    expect(cancel).toEqual({ type: 'bus_cancel', command_id: first.command_id, reason: 'user_request' })
    log('bus_cancel', [41], edge, 'Server 向 Edge 发撤回请求，不就地标记撤回。', cancel)
    const result = { type: 'bus_cancel_result', command_id: first.command_id, outcome: 'already_started' }
    expect(await wire.receive(result)).toBe(true)
    log('bus_cancel_result', [41], edge, '宿主已启动，撤回未生效。', result)
    expect(db.get('SELECT stage,cancel_outcome FROM bus_deliveries WHERE id=?', [first.delivery_id]))
      .toEqual({ stage: 'queued', cancel_outcome: 'already_started' })

    tick()
    const second = await issue('op_b1_42')
    const sent42 = await nextFrame('bus_deliver') as Batch
    expect(sent42.commands).toEqual([{ command_id: second.command_id, target_delivery_id: second.delivery_id, stream_seq: 42, command: expect.any(Object) }])
    const ack = edge.receive(sent42)
    log('bus_deliver', [42], edge, '41 未解析不阻塞 42。', sent42)
    expect(ack.acked_seq).toBe(42)
    expect(ack.ids).toEqual([first.delivery_id, second.delivery_id].sort())
    await wire.receive(ack)
    log('bus_ack', [41, 42], edge, '两条均已入箱，解析游标仍为 40。', ack)
    const received42 = { stream_seq: 42, stage: 'edge_received' }
    expect(stages(db, gen)).toEqual([{ stream_seq: 41, stage: 'edge_received' }, received42])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, acked_seq: 42, last_resolved_seq: 40 })

    tick()
    const late = receipt(first.command_id, binding)
    expect(await wire.receive(late)).toBe(true)
    log('bus_receipt', [41], edge, '迟到的原生证据将 41 标为 session_received，解析游标推进到 41。', late)
    expect(stages(db, gen)).toEqual([{ stream_seq: 41, stage: 'session_received' }, received42])
    expect(db.all('SELECT target_delivery_id,stage FROM bus_receipts')).toEqual([{ target_delivery_id: first.delivery_id, stage: 'session_received' }])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, acked_seq: 42, last_resolved_seq: 41 })

    tick()
    const before = db.all('SELECT * FROM bus_deliveries ORDER BY stream_seq')
    await wire.receive(ack)
    log('duplicate_bus_ack', [41, 42], edge, '复报 ACK 不改变阶段或解析游标。', ack)
    expect(db.all('SELECT * FROM bus_deliveries ORDER BY stream_seq')).toEqual(before)
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, acked_seq: 42, last_resolved_seq: 41 })
  } finally {
    cleanup()
  }
})

test('§7 B2: 未下发的 41 过期成墓碑，与 42 同批下发并保持 skipped', async () => {
  const { cleanup, db, gen, issue, nextFrame, wire, log, tick } = await scenario('b2-undelivered-expiry-tombstone', 40)
  try {
    const edge = edgeInbox(gen, 40)
    const first = await issue('op_b2_41', gen, iso(at + 500))
    tick()
    const second = await issue('op_b2_42')
    log('assign', [41, 42], edge, '41 过期前未下发。')
    expect(db.get('SELECT sent_at FROM bus_deliveries WHERE id=?', [first.delivery_id])).toEqual({ sent_at: null })
    const batch = await nextFrame('bus_deliver') as Batch
    expect(batch.commands).toEqual([
      { command_id: first.command_id, target_delivery_id: first.delivery_id, stream_seq: 41, tombstone: true },
      { command_id: second.command_id, target_delivery_id: second.delivery_id, stream_seq: 42, command: expect.any(Object) },
    ])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, acked_seq: 40, last_resolved_seq: 41 })
    const ack = edge.receive(batch)
    log('bus_deliver', [41, 42], edge, '41 墓碑与 42 同批入箱，Edge 游标越过 41。', batch)
    expect(edge.snapshot()).toMatchObject({ acked_seq: 42, inbox: [42], tombstones: [41] })
    expect(edge.start(41)).toBe(false)
    expect(ack.ids).toEqual([first.delivery_id, second.delivery_id].sort())
    await wire.receive(ack)
    log('bus_ack', [41, 42], edge, 'ACK 不会把墓碑写成已入箱或已执行。', ack)
    expect(stages(db, gen)).toEqual([{ stream_seq: 41, stage: 'skipped' }, { stream_seq: 42, stage: 'edge_received' }])
    expect(db.get('SELECT skip_reason,evidence_source FROM bus_deliveries WHERE id=?', [first.delivery_id]))
      .toEqual({ skip_reason: 'expired', evidence_source: null })
    expect(db.all('SELECT id FROM bus_receipts')).toEqual([])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 42, acked_seq: 42, last_resolved_seq: 41 })
  } finally {
    cleanup()
  }
})

test('§7 B3: 换代重发复用 command_id，旧代回执只补历史', async () => {
  const { cleanup, db, gen, issue, bind, nextFrame, wire, log, tick } = await scenario('b3-same-op-key-across-generations', 0)
  try {
    const opKey = 'op_b3_cross_gen'
    const first = await issue(opKey)
    const oldEdge = edgeInbox(gen, 0)
    const initial = await nextFrame('bus_deliver') as Batch
    const oldAck = oldEdge.receive(initial)
    expect(oldEdge.start(1)).toBe(true)
    const binding = await bind(first.delivery_id, 3)
    log('bus_deliver', [1], oldEdge, '旧代下发，模拟宿主启动一次。', initial)
    await wire.receive(oldAck)
    log('bus_ack', [1], oldEdge, '旧代已入箱，业务证据未到。', oldAck)
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 1, acked_seq: 1, last_resolved_seq: 0 })

    tick()
    const changed = await db.write(sql => changeGeneration(sql, deviceId, at + 1000))
    expect(changed).toEqual({ new_gen: 2, redelivered: 1 })
    const retry = await db.write(sql => issueRun(sql, opKey, undefined, at + 1000))
    expect(retry.command_id).toBe(first.command_id)
    expect(db.all('SELECT id FROM bus_commands WHERE op_key=?', [opKey])).toEqual([{ id: first.command_id }])
    const edge = edgeInbox(changed.new_gen, 0, oldEdge.started)
    const fresh = await nextFrame('bus_deliver') as Batch
    expect(fresh.commands).toEqual([{ command_id: first.command_id, target_delivery_id: expect.any(String), stream_seq: 1, command: expect.any(Object) }])
    const currentId = fresh.commands[0].target_delivery_id
    expect(currentId).not.toBe(first.delivery_id)
    const ack = edge.receive(fresh)
    expect(edge.start(1)).toBe(false)
    log('bus_deliver', [1], edge, '新代重发同一命令，模拟 Edge 不重复启动。', fresh)
    await wire.receive(ack)
    log('bus_ack', [1], edge, '新代仅有入箱确认。', ack)
    const current = db.get('SELECT * FROM bus_deliveries WHERE id=?', [currentId])
    expect(stages(db, changed.new_gen)).toEqual([{ stream_seq: 1, stage: 'edge_received' }])
    expect(stream(db, changed.new_gen)).toEqual({ last_assigned_seq: 1, acked_seq: 1, last_resolved_seq: 0 })

    tick()
    const late = receipt(first.command_id, binding)
    expect(await wire.receive(late)).toBe(true)
    log('bus_receipt', [1], edge, '旧代证据写回旧代，当前代次保持原投影。', late)
    expect(db.all('SELECT target_delivery_id,stage FROM bus_receipts')).toEqual([{ target_delivery_id: first.delivery_id, stage: 'session_received' }])
    expect(stages(db, gen)).toEqual([{ stream_seq: 1, stage: 'session_received' }])
    expect(stream(db, gen)).toEqual({ last_assigned_seq: 1, acked_seq: 1, last_resolved_seq: 1 })
    expect(db.get('SELECT * FROM bus_deliveries WHERE id=?', [currentId])).toEqual(current)
    expect(stream(db, changed.new_gen)).toEqual({ last_assigned_seq: 1, acked_seq: 1, last_resolved_seq: 0 })
    expect(edge.started.size).toBe(1)
  } finally {
    cleanup()
  }
})
