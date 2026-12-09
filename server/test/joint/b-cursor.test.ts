// B 组：真实 Server WebSocket + 契约 Edge 收件箱。
// CONTRACT-PENDING(Edge): Rust InboxState must consume Server tdl_ identities and
// calculate acknowledgements from this frame's ids as required by contract 6bcdd9e.
import { expect, test } from 'bun:test'
import { hash, iso } from '../../src/credentials'
import { until, type connectDeviceSocket } from '../routing-ws-fixture'
import { at, deviceId } from './fixture'
import { busWsScenario, type Batch, type ExecutionBinding } from './bus-ws-fixture'

function edgeInbox(gen: number, initialSeq: number, started = new Set<string>()) {
  const inbox = new Map<number, Batch['commands'][number]>()
  const tombstones = new Set<number>()
  let ackedSeq = initialSeq
  const pendingAckIds = new Set<string>()
  return {
    started,
    receive(batch: Batch) {
      expect(batch.stream).toEqual({ device_id: deviceId, gen })
      for (const item of batch.commands) {
        expect(item.target_delivery_id).toMatch(/^tdl_/)
        expect(item.target_delivery_id).not.toBe(item.command_id.replace(/^cmd_/, 'tdl_'))
        if (item.tombstone) {
          tombstones.add(item.stream_seq)
          inbox.delete(item.stream_seq)
        } else inbox.set(item.stream_seq, item)
        pendingAckIds.add(item.target_delivery_id)
      }
      while (inbox.has(ackedSeq + 1) || tombstones.has(ackedSeq + 1)) ackedSeq++
    },
    ack(batch: Batch, ...also: Batch[]) {
      const ids = [...new Set([batch, ...also].flatMap(frame =>
        frame.commands.map(item => item.target_delivery_id)))].sort()
      return { type: 'bus_ack', stream: batch.stream, re: batch.id, acked_seq: ackedSeq,
        ids, digest: hash(`${gen}\n${ids.join('\n')}`) }
    },
    confirm(ack: { ids: string[] }) {
      for (const id of ack.ids) pendingAckIds.delete(id)
    },
    start(seq: number) {
      const item = inbox.get(seq)
      if (!item || started.has(item.command_id)) return false
      started.add(item.command_id)
      return true
    },
    snapshot() {
      return { generation: gen, acked_seq: ackedSeq, inbox: [...inbox.keys()], tombstones: [...tombstones.values()],
        pending_ack_ids: [...pendingAckIds].sort() }
    },
  }
}

function nativeReceipt(command_id: string, binding: ExecutionBinding) {
  return { type: 'bus_receipt', command_id, ...binding,
    stage: 'session_received', source: 'native_record', evidence: { kind: 'native_turn' } }
}

const delivered = (stream_seq: number, stage = 'edge_received', attempt_outcome = 'none') =>
  ({ stream_seq, stage, attempt_outcome })
const cursor = (last_assigned_seq: number, acked_seq: number, last_resolved_seq: number) =>
  ({ last_assigned_seq, acked_seq, last_resolved_seq })

test('§7 B1: 41 ACK 丢失后补报 41/42，ACK 不推进 resolved，迟到证据只解析 41', async () => {
  const s = await busWsScenario('b1-ack-lost-late-receipt', 40)
  let edgeSocket: ReturnType<typeof connectDeviceSocket> | undefined
  try {
    const first = await s.issue('op_b1_41')
    const edge = edgeInbox(s.gen, 40)
    edgeSocket = await s.connect()
    const frame41 = await s.nextDelivery(edgeSocket)
    expect(frame41.commands).toEqual([{ command_id: first.command_id, target_delivery_id: first.delivery_id,
      stream_seq: 41, command: expect.any(Object) }])
    edge.receive(frame41)
    expect(edge.start(41)).toBe(true)
    const binding = await s.bind(first.delivery_id, 3)
    const lostAck = edge.ack(frame41)
    s.log('bus_deliver', [41], edge.snapshot(), 'Edge fixture 入箱并记录启动。', frame41)
    s.log('drop_bus_ack', [41], edge.snapshot(), '41 ACK 丢失，Server 仍是 queued。', lostAck)
    expect(s.db.get('SELECT stage,attempt_outcome FROM bus_deliveries WHERE id=?', [first.delivery_id]))
      .toEqual({ stage: 'queued', attempt_outcome: 'none' })
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(41, 40, 40))

    await s.withdraw(first.command_id, 'user_request')
    const cancel = await edgeSocket.nextOf('bus_cancel')
    expect(cancel).toEqual({ type: 'bus_cancel', command_id: first.command_id, reason: 'user_request' })
    s.log('bus_cancel', [41], edge.snapshot(), 'Server 向已启动的命令发送撤回。', cancel)
    const cancelResult = { type: 'bus_cancel_result', command_id: first.command_id, outcome: 'already_started' }
    edgeSocket.send(cancelResult)
    await until(() => s.db.get<{ cancel_outcome: string }>(
      'SELECT cancel_outcome FROM bus_deliveries WHERE id=?', [first.delivery_id])?.cancel_outcome === 'already_started')
    s.log('bus_cancel_result', [41], edge.snapshot(), 'Server 记录 already_started。', cancelResult)

    const second = await s.issue('op_b1_42')
    const frame42 = await s.nextDelivery(edgeSocket)
    expect(frame42.commands).toEqual([{ command_id: second.command_id, target_delivery_id: second.delivery_id,
      stream_seq: 42, command: expect.any(Object) }])
    edge.receive(frame42)
    s.log('bus_deliver', [42], edge.snapshot(), '42 入箱后可以补报 41 和 42。', frame42)
    const ack42 = edge.ack(frame42, frame41)
    expect(ack42).toMatchObject({ re: frame42.id, acked_seq: 42, ids: [first.delivery_id, second.delivery_id].sort() })
    expect(ack42.digest).toBe(hash(`${s.gen}\n${[first.delivery_id, second.delivery_id].sort().join('\n')}`))
    edgeSocket.send(ack42)
    await s.waitForAck(s.gen, 42)
    edge.confirm(ack42)
    s.log('bus_ack_42_with_41_replay', [41, 42], edge.snapshot(), '显式补报两条 server target_delivery_id。', ack42)
    expect(s.db.all('SELECT stream_seq,stage,attempt_outcome FROM bus_deliveries WHERE id IN (?,?) ORDER BY stream_seq',
      [first.delivery_id, second.delivery_id])).toEqual([delivered(41), delivered(42)])
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(42, 42, 40))
    expect(s.db.all('SELECT id FROM bus_receipts')).toEqual([])

    const late = nativeReceipt(first.command_id, binding)
    edgeSocket.send(late)
    await until(() => s.db.get<{ stage: string }>('SELECT stage FROM bus_deliveries WHERE id=?', [first.delivery_id])?.stage === 'session_received')
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(42, 42, 41))
    s.log('bus_receipt', [41], edge.snapshot(), '原生回执推进 resolved=41。', late)
    const beforeDuplicate = s.db.all('SELECT * FROM bus_deliveries ORDER BY stream_seq')
    edgeSocket.send(ack42)
    await s.flushInbound(edgeSocket)
    expect(s.db.all('SELECT * FROM bus_deliveries ORDER BY stream_seq')).toEqual(beforeDuplicate)
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(42, 42, 41))
    s.log('duplicate_bus_ack', [41, 42], edge.snapshot(), '重复 ACK 保持交付与 resolved=41 不变。', ack42)
  } finally {
    edgeSocket?.close()
    await s.cleanup()
  }
})

test('§7 B2: 未下发 41 过期后，Server 真实投递墓碑及 42，ACK 保持 skipped', async () => {
  const s = await busWsScenario('b2-undelivered-expiry-tombstone', 40)
  let edgeSocket: ReturnType<typeof connectDeviceSocket> | undefined
  try {
    const edge = edgeInbox(s.gen, 40)
    const first = await s.issue('op_b2_41', iso(at + 500))
    s.tick()
    const second = await s.issue('op_b2_42')
    expect(s.db.get('SELECT sent_at FROM bus_deliveries WHERE id=?', [first.delivery_id])).toEqual({ sent_at: null })
    edgeSocket = await s.connect()
    const batch = await s.nextDelivery(edgeSocket)
    expect(batch.commands).toEqual([
      { command_id: first.command_id, target_delivery_id: first.delivery_id, stream_seq: 41, tombstone: true },
      { command_id: second.command_id, target_delivery_id: second.delivery_id, stream_seq: 42, command: expect.any(Object) },
    ])
    edge.receive(batch)
    expect(edge.snapshot()).toMatchObject({ acked_seq: 42, inbox: [42], tombstones: [41],
      pending_ack_ids: [first.delivery_id, second.delivery_id].sort() })
    s.log('bus_deliver', [41, 42], edge.snapshot(), '41 墓碑和 42 命令均携带 Server 签发的 tdl_。', batch)
    const ack = edge.ack(batch)
    expect(ack.ids).toEqual([first.delivery_id, second.delivery_id].sort())
    expect(ack.digest).toBe(hash(`${s.gen}\n${ack.ids.join('\n')}`))
    edgeSocket.send(ack)
    await s.waitForAck(s.gen, 42)
    edge.confirm(ack)
    expect(s.db.all('SELECT stream_seq,stage,attempt_outcome FROM bus_deliveries WHERE id IN (?,?) ORDER BY stream_seq',
      [first.delivery_id, second.delivery_id])).toEqual([
      delivered(41, 'skipped'), delivered(42),
    ])
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(42, 42, 41))
    expect(s.db.all('SELECT id FROM bus_receipts')).toEqual([])
    s.log('bus_ack', [41, 42], edge.snapshot(), 'ACK 不改 skipped 且无执行回执。', ack)
  } finally {
    edgeSocket?.close()
    await s.cleanup()
  }
})

test('§7 B3: 同 op_key 经真实 Server 分配器换代重投，旧代回执只补历史', async () => {
  const s = await busWsScenario('b3-same-op-key-across-generations', 0)
  let oldSocket: ReturnType<typeof connectDeviceSocket> | undefined
  let newSocket: ReturnType<typeof connectDeviceSocket> | undefined
  try {
    const opKey = 'op_b3_cross_gen'
    const first = await s.issue(opKey)
    const oldEdge = edgeInbox(s.gen, 0)
    oldSocket = await s.connect()
    const oldFrame = await s.nextDelivery(oldSocket)
    oldEdge.receive(oldFrame)
    expect(oldEdge.start(1)).toBe(true)
    const binding = await s.bind(first.delivery_id, 3)
    s.log('bus_deliver', [1], oldEdge.snapshot(), '旧代命令入箱并记录启动。', oldFrame)
    const oldAck = oldEdge.ack(oldFrame)
    oldSocket.send(oldAck)
    await s.waitForAck(s.gen, 1)
    oldEdge.confirm(oldAck)
    s.log('bus_ack', [1], oldEdge.snapshot(), '旧代连续入箱，resolved 仍为 0。', oldAck)
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(1, 1, 0))

    oldSocket.close()
    const changed = await s.rotate()
    expect(changed).toEqual({ new_gen: 2, redelivered: 1 })
    const retry = await s.issue(opKey)
    expect(retry.command_id).toBe(first.command_id)
    expect(retry.delivery_id).not.toBe(first.delivery_id)
    const edge = edgeInbox(changed.new_gen, 0, oldEdge.started)
    newSocket = await s.connect()
    const fresh = await s.nextDelivery(newSocket)
    expect(fresh.commands).toEqual([{ command_id: first.command_id, target_delivery_id: retry.delivery_id,
      stream_seq: 1, command: expect.any(Object) }])
    edge.receive(fresh)
    expect(edge.start(1)).toBe(false)
    s.log('bus_deliver', [1], edge.snapshot(), '新代复用 command_id、使用新 tdl_，fixture 不重复启动。', fresh)
    const newAck = edge.ack(fresh)
    expect(newAck.ids).toEqual([retry.delivery_id])
    newSocket.send(newAck)
    await s.waitForAck(changed.new_gen, 1)
    edge.confirm(newAck)
    s.log('bus_ack', [1], edge.snapshot(), '新代确认入箱，未解析业务。', newAck)
    const newProjection = s.db.get('SELECT * FROM bus_deliveries WHERE id=?', [retry.delivery_id])

    const late = nativeReceipt(first.command_id, binding)
    newSocket.send(late)
    await until(() => s.db.get<{ stage: string }>('SELECT stage FROM bus_deliveries WHERE id=?', [first.delivery_id])?.stage === 'session_received')
    expect(s.db.get('SELECT * FROM bus_deliveries WHERE id=?', [retry.delivery_id])).toEqual(newProjection)
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual(cursor(1, 1, 1))
    expect(s.db.get('SELECT last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, changed.new_gen]))
      .toEqual(cursor(1, 1, 0))
    expect(edge.started.size).toBe(1)
    s.log('bus_receipt', [1], edge.snapshot(), '旧代证据未覆盖新代，也未重复启动。', late)
  } finally {
    oldSocket?.close()
    newSocket?.close()
    await s.cleanup()
  }
})

test('§6 ACK: Server 只接受按本帧 target_delivery_id 计算的摘要', async () => {
  const s = await busWsScenario('ack-frame-ids', 0)
  let edgeSocket: ReturnType<typeof connectDeviceSocket> | undefined
  try {
    const edge = edgeInbox(s.gen, 0)
    const first = await s.issue('ack_first')
    edgeSocket = await s.connect()
    const initial = await s.nextDelivery(edgeSocket)
    edge.receive(initial)
    const ack1 = edge.ack(initial)
    edgeSocket.send(ack1)
    await s.waitForAck(s.gen, 1)
    edge.confirm(ack1)

    const second = await s.issue('ack_second')
    const batch = await s.nextDelivery(edgeSocket)
    edge.receive(batch)
    expect(edge.snapshot()).toMatchObject({ inbox: [1, 2], pending_ack_ids: [second.delivery_id] })
    const ack = edge.ack(batch)
    expect(ack).toMatchObject({ re: batch.id, acked_seq: 2, ids: [second.delivery_id] })
    expect(ack.digest).toBe(hash(`${s.gen}\n${second.delivery_id}`))
    const wrongInboxDigest = hash(`${s.gen}\n${[first.delivery_id, second.delivery_id].sort().join('\n')}`)
    const derivedId = second.command_id.replace(/^cmd_/, 'tdl_')
    for (const [action, invalid] of [
      ['reject_full_inbox_digest', { ...ack, digest: wrongInboxDigest }],
      ['reject_derived_delivery_id', { ...ack, ids: [derivedId], digest: hash(`${s.gen}\n${derivedId}`) }],
    ] as const) {
      edgeSocket.send(invalid)
      await s.flushInbound(edgeSocket)
      expect(s.db.get('SELECT acked_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
        .toEqual({ acked_seq: 1 })
      expect(s.db.get('SELECT stage,attempt_outcome FROM bus_deliveries WHERE id=?', [second.delivery_id]))
        .toEqual({ stage: 'queued', attempt_outcome: 'none' })
      s.log(action, [2], edge.snapshot(), 'Server 保持 acked_seq=1，第二条仍为 queued。', invalid)
    }
    edgeSocket.send(ack)
    await s.waitForAck(s.gen, 2)
    edge.confirm(ack)
    expect(s.db.get('SELECT acked_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, s.gen]))
      .toEqual({ acked_seq: 2 })
    s.log('ack_digest_scoped_to_frame_ids', [2], edge.snapshot(), '拒绝全 inbox 摘要和 cmd_ 推导 id；接受本帧的 Server tdl_。', ack)
  } finally {
    edgeSocket?.close()
    await s.cleanup()
  }
})
