// B 组：游标、墓碑、换代（需保留逐帧日志供人工核验）
import { test, expect } from 'bun:test'
import { jointFixture } from './fixture.js'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const logDir = join(import.meta.dir, '../../.test-logs')

function logFrame(testName: string, frame: any) {
  const logPath = join(logDir, `${testName}.jsonl`)
  writeFileSync(logPath, JSON.stringify(frame) + '\n', { flag: 'a' })
}

test('B1: 41 已执行、ACK 丢失、撤回请求到达、42 已分配、41 原生证据迟到', async () => {
  const { server, edge, sql } = await jointFixture()
  const testName = 'b1-ack-lost-cancel-then-late-receipt'

  // 清空日志
  try {
    writeFileSync(join(logDir, `${testName}.jsonl`), '')
  } catch {}

  const opKey41 = 'op_b1_41'
  const opKey42 = 'op_b1_42'

  // 步骤 1: 签发命令 41
  logFrame(testName, { step: 1, action: 'issue_41' })
  const r41 = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey41,
      content_hash: 'h41',
      action: 'run',
      target_kind: 'device',
      target: { device_id: edge.deviceId },
      space_id: 'spc_test',
    }),
  })
  expect(r41.status).toBe(200)
  const cmd41 = await r41.json()
  logFrame(testName, { step: 1, result: cmd41 })

  // 步骤 2: 投递 41 给 Edge
  logFrame(testName, { step: 2, action: 'deliver_41' })
  const ack1 = await edge.deliver([
    { stream_seq: 1, command_id: cmd41.command_id, command: { action: 'run' }, tombstone: false },
  ])
  logFrame(testName, { step: 2, ack: ack1 })
  expect(edge.ackedSeq).toBe(1)

  // 步骤 3: 模拟 ACK 丢失（Server 未收到，last_resolved_seq 仍为 0）
  logFrame(testName, { step: 3, action: 'ack_lost', note: 'Server 未收到 ACK' })

  // 步骤 4: 请求撤回 41
  logFrame(testName, { step: 4, action: 'cancel_41' })
  const rCancel = await server.app.request(`http://localhost/v1/commands/${cmd41.command_id}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({ op_key: 'cancel_41' }),
  })
  expect(rCancel.status).toBe(200)
  const cancelResult = await rCancel.json()
  logFrame(testName, { step: 4, result: cancelResult })

  // 步骤 5: 签发命令 42
  logFrame(testName, { step: 5, action: 'issue_42' })
  const r42 = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey42,
      content_hash: 'h42',
      action: 'run',
      target_kind: 'device',
      target: { device_id: edge.deviceId },
      space_id: 'spc_test',
    }),
  })
  expect(r42.status).toBe(200)
  const cmd42 = await r42.json()
  logFrame(testName, { step: 5, result: cmd42 })

  // 步骤 6: 投递 42（seq=2）
  logFrame(testName, { step: 6, action: 'deliver_42' })
  const ack2 = await edge.deliver([
    { stream_seq: 2, command_id: cmd42.command_id, command: { action: 'run' }, tombstone: false },
  ])
  logFrame(testName, { step: 6, ack: ack2 })
  expect(edge.ackedSeq).toBe(2)

  // 步骤 7: 41 的原生证据迟到（Edge 发回执）
  logFrame(testName, { step: 7, action: 'late_receipt_41' })
  await edge.receipt(cmd41.command_id, 'session_received', {
    source: 'native_record',
    kind: 'task_completed',
    observed_at: new Date().toISOString(),
  })

  // 验证：41 最终是 session_received 而非 expired
  const receipt41 = sql.get(
    `SELECT * FROM bus_receipts WHERE command_id = ? ORDER BY created_at DESC LIMIT 1`,
    [cmd41.command_id]
  )
  logFrame(testName, { step: 7, receipt_41: receipt41 })
  expect(receipt41?.stage).toBe('session_received')

  // 验证游标已推进到 2
  const stream = sql.get(
    `SELECT * FROM bus_streams WHERE device_id = ? AND gen = ?`,
    [edge.deviceId, 1]
  )
  logFrame(testName, { step: 8, stream })
  expect(stream?.last_resolved_seq).toBe(2)

  logFrame(testName, { conclusion: 'B1 通过：41 执行后迟到回执被接受，游标推进到 42' })
})

test('B2: 41 从未下发即过期，42 有效 → 41 标 skipped 并随 42 发墓碑', async () => {
  const { server, edge, sql } = await jointFixture()
  const testName = 'b2-never-delivered-expired'

  try {
    writeFileSync(join(logDir, `${testName}.jsonl`), '')
  } catch {}

  const opKey41 = 'op_b2_41'
  const opKey42 = 'op_b2_42'

  // 步骤 1: 签发命令 41，设置极短过期时间
  logFrame(testName, { step: 1, action: 'issue_41_short_ttl' })
  const r41 = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey41,
      content_hash: 'h41',
      action: 'run',
      target_kind: 'device',
      target: { device_id: edge.deviceId },
      space_id: 'spc_test',
      ttl_seconds: 1, // 1 秒后过期
    }),
  })
  expect(r41.status).toBe(200)
  const cmd41 = await r41.json()
  logFrame(testName, { step: 1, result: cmd41 })

  // 步骤 2: 等待 41 过期（不投递）
  await new Promise(resolve => setTimeout(resolve, 1500))
  logFrame(testName, { step: 2, action: 'wait_41_expired' })

  // 步骤 3: 签发命令 42
  logFrame(testName, { step: 3, action: 'issue_42' })
  const r42 = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey42,
      content_hash: 'h42',
      action: 'run',
      target_kind: 'device',
      target: { device_id: edge.deviceId },
      space_id: 'spc_test',
    }),
  })
  expect(r42.status).toBe(200)
  const cmd42 = await r42.json()
  logFrame(testName, { step: 3, result: cmd42 })

  // 步骤 4: 投递批次包含 41 墓碑 + 42 命令
  logFrame(testName, { step: 4, action: 'deliver_tombstone_41_and_42' })
  const ack = await edge.deliver([
    { stream_seq: 1, command_id: cmd41.command_id, tombstone: true }, // 41 墓碑
    { stream_seq: 2, command_id: cmd42.command_id, command: { action: 'run' }, tombstone: false },
  ])
  logFrame(testName, { step: 4, ack })

  // 验证：Edge 的 acked_seq 能越过 41
  expect(edge.ackedSeq).toBe(2)
  expect(edge.tombstones.has(1)).toBe(true)
  expect(edge.inbox.has(1)).toBe(false)

  // 验证：41 在 Server 标记为 skipped
  const delivery41 = sql.get(
    `SELECT * FROM bus_deliveries WHERE command_id = ?`,
    [cmd41.command_id]
  )
  logFrame(testName, { step: 5, delivery_41: delivery41 })
  expect(delivery41?.stage).toBe('skipped')

  logFrame(testName, { conclusion: 'B2 通过：41 未执行过期成墓碑，游标越过' })
})

test('B3: 同一 op_key 在换代前后到达 → 同一 command_id，旧代回执不覆盖新代', async () => {
  const { server, edge, sql } = await jointFixture()
  const testName = 'b3-same-opkey-across-generation'

  try {
    writeFileSync(join(logDir, `${testName}.jsonl`), '')
  } catch {}

  const opKey = 'op_b3_cross_gen'

  // 步骤 1: 旧代（gen=1）签发命令
  logFrame(testName, { step: 1, action: 'issue_gen1', generation: edge.generation })
  const r1 = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey,
      content_hash: 'h1',
      action: 'run',
      target_kind: 'device',
      target: { device_id: edge.deviceId },
      space_id: 'spc_test',
    }),
  })
  expect(r1.status).toBe(200)
  const cmd1 = await r1.json()
  logFrame(testName, { step: 1, result: cmd1 })

  // 步骤 2: 换代（Edge 重启，generation++）
  edge.generation = 2
  edge.ackedSeq = 0
  edge.inbox.clear()
  edge.tombstones.clear()
  logFrame(testName, { step: 2, action: 'generation_change', generation: edge.generation })

  // 步骤 3: 新代（gen=2）再次签发同一 op_key
  logFrame(testName, { step: 3, action: 'issue_gen2', generation: edge.generation })
  const r2 = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey,
      content_hash: 'h1',
      action: 'run',
      target_kind: 'device',
      target: { device_id: edge.deviceId },
      space_id: 'spc_test',
      generation: edge.generation,
    }),
  })
  expect(r2.status).toBe(200)
  const cmd2 = await r2.json()
  logFrame(testName, { step: 3, result: cmd2 })

  // 验证：同一 command_id
  expect(cmd2.command_id).toBe(cmd1.command_id)

  // 步骤 4: 新代投递
  logFrame(testName, { step: 4, action: 'deliver_gen2' })
  await edge.deliver([
    { stream_seq: 1, command_id: cmd2.command_id, command: { action: 'run' }, tombstone: false },
  ])

  // 步骤 5: 新代回执
  logFrame(testName, { step: 5, action: 'receipt_gen2' })
  await edge.receipt(cmd2.command_id, 'session_received', {
    source: 'hook',
    kind: 'started',
    observed_at: new Date().toISOString(),
  })

  // 步骤 6: 旧代回执迟到（generation=1）
  logFrame(testName, { step: 6, action: 'late_receipt_gen1', note: '旧代回执到达' })
  const rOld = await server.app.request(`http://localhost/internal/bus_receipt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      device_id: edge.deviceId,
      generation: 1, // 旧代
      command_id: cmd1.command_id,
      stage: 'failed',
      evidence: { source: 'process', kind: 'timeout' },
      at: new Date().toISOString(),
    }),
  })
  logFrame(testName, { step: 6, old_receipt_response: { status: rOld.status } })

  // 验证：旧代回执被拒绝或被忽略（不覆盖新代）
  const receipts = sql.all(
    `SELECT * FROM bus_receipts WHERE command_id = ? ORDER BY created_at DESC`,
    [cmd1.command_id]
  )
  logFrame(testName, { step: 7, all_receipts: receipts })

  // 最新回执应该是新代的 session_received，不是旧代的 failed
  expect(receipts[0]?.stage).toBe('session_received')
  expect(receipts[0]?.generation).toBe(2)

  logFrame(testName, { conclusion: 'B3 通过：同 command_id 换代重绑，旧代回执不覆盖' })
})
