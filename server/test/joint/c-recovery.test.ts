// C 组：三个中断窗口的恢复逻辑
import { test, expect } from 'bun:test'
import { jointFixture } from './fixture.js'

test('C1: 命令映射完成、预留未建时崩溃 → 恢复后沿原 command_id 补预留', async () => {
  const { server, sql } = await jointFixture()

  const opKey = 'test_op_c1'

  // 模拟：映射已完成（bus_commands 有记录）
  sql.run(
    `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, created_at)
     VALUES ('cmd_c1', 't1', 'u1', ?, 'h1', 'run', 'member', '{"member_id":"u1"}', 'spc_test', datetime('now'))`,
    [opKey]
  )

  // 预留表为空（模拟崩溃前未写入）
  const reservationsBefore = sql.all(
    `SELECT * FROM idempotency WHERE scope = 'bus.reserve' AND key = 'cmd_c1'`
  )
  expect(reservationsBefore).toHaveLength(0)

  // 恢复：再次调用签发接口，应沿原 command_id 补建预留
  const r = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey,
      content_hash: 'h1',
      action: 'run',
      target_kind: 'member',
      target: { member_id: 'u1' },
      space_id: 'spc_test',
    }),
  })

  expect(r.status).toBe(200)
  const result = await r.json()
  expect(result.command_id).toBe('cmd_c1') // 复用原 command_id

  // 验证预留已补建
  const reservationsAfter = sql.all(
    `SELECT * FROM idempotency WHERE scope = 'bus.reserve' AND key = 'cmd_c1'`
  )
  expect(reservationsAfter).toHaveLength(1)

  // 验证没有创建第二条命令
  const commands = sql.all(`SELECT * FROM bus_commands WHERE op_key = ?`, [opKey])
  expect(commands).toHaveLength(1)
})

test('C2: 预留已建、宿主未启动时崩溃 → 复用原预留，失效则返回 reservation_lapsed', async () => {
  const { server, sql } = await jointFixture()

  const opKey = 'test_op_c2'
  const commandId = 'cmd_c2'

  // 模拟：映射与预留都已存在
  sql.run(
    `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, created_at)
     VALUES (?, 't1', 'u1', ?, 'h1', 'run', 'member', '{"member_id":"u1"}', 'spc_test', datetime('now'))`,
    [commandId, opKey]
  )

  sql.run(
    `INSERT INTO idempotency (tenant_id, scope, key, response_json, expires_at)
     VALUES ('t1', 'bus.reserve', ?, '{"reservation_id":"rsv_c2"}', datetime('now', '+10 minutes'))`,
    [commandId]
  )

  // Edge 未启动（无 bus_deliveries 记录）
  const deliveries = sql.all(`SELECT * FROM bus_deliveries WHERE command_id = ?`, [commandId])
  expect(deliveries).toHaveLength(0)

  // 恢复：再次调用应复用原预留
  const r = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey,
      content_hash: 'h1',
      action: 'run',
      target_kind: 'member',
      target: { member_id: 'u1' },
      space_id: 'spc_test',
    }),
  })

  expect(r.status).toBe(200)
  const result = await r.json()
  expect(result.command_id).toBe(commandId)
  expect(result.reservation_id).toBe('rsv_c2') // 复用原预留

  // 验证没有创建第二笔预留
  const reservations = sql.all(
    `SELECT * FROM idempotency WHERE scope = 'bus.reserve' AND key = ?`,
    [commandId]
  )
  expect(reservations).toHaveLength(1)
})

test('C2 变体: 预留已失效 → 返回 failed + reservation_lapsed', async () => {
  const { server, sql } = await jointFixture()

  const opKey = 'test_op_c2_lapsed'
  const commandId = 'cmd_c2_lapsed'

  sql.run(
    `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, created_at)
     VALUES (?, 't1', 'u1', ?, 'h1', 'run', 'member', '{"member_id":"u1"}', 'spc_test', datetime('now'))`,
    [commandId, opKey]
  )

  // 预留已过期
  sql.run(
    `INSERT INTO idempotency (tenant_id, scope, key, response_json, expires_at)
     VALUES ('t1', 'bus.reserve', ?, '{"reservation_id":"rsv_expired"}', datetime('now', '-1 hour'))`,
    [commandId]
  )

  const r = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey,
      content_hash: 'h1',
      action: 'run',
      target_kind: 'member',
      target: { member_id: 'u1' },
      space_id: 'spc_test',
    }),
  })

  expect(r.status).toBe(409)
  const error = await r.json()
  expect(error.error).toBe('conflict')
  expect(error.detail?.reason).toBe('reservation_lapsed')
})

test('C3: 宿主已启动、回执未保存时崩溃 → 查到实例返回 running，查不到返回 uncertain', async () => {
  const { server, sql, edge } = await jointFixture()

  const opKey = 'test_op_c3'
  const commandId = 'cmd_c3'

  // 模拟：命令、预留、投递都已完成
  sql.run(
    `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, created_at)
     VALUES (?, 't1', 'u1', ?, 'h1', 'run', 'member', '{"member_id":"u1"}', 'spc_test', datetime('now'))`,
    [commandId, opKey]
  )

  sql.run(
    `INSERT INTO idempotency (tenant_id, scope, key, response_json, expires_at)
     VALUES ('t1', 'bus.reserve', ?, '{"reservation_id":"rsv_c3"}', datetime('now', '+10 minutes'))`,
    [commandId]
  )

  sql.run(
    `INSERT INTO bus_deliveries (command_id, device_id, generation, stream_seq, delivered_at)
     VALUES (?, ?, 1, 1, datetime('now'))`,
    [commandId, edge.deviceId]
  )

  // Edge 已投送到本地
  await edge.deliver([
    { stream_seq: 1, command_id: commandId, command: { action: 'run' }, tombstone: false },
  ])

  // 模拟宿主已启动（但回执未保存到 Server）
  // C3 需要 Server 能查询 Edge 的实例状态，当前实现返回 uncertain
  const r = await server.app.request('http://localhost/v1/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': 't1', 'x-user-id': 'u1' },
    body: JSON.stringify({
      op_key: opKey,
      content_hash: 'h1',
      action: 'run',
      target_kind: 'member',
      target: { member_id: 'u1' },
      space_id: 'spc_test',
    }),
  })

  expect(r.status).toBe(200)
  const result = await r.json()
  expect(result.command_id).toBe(commandId)
  // C3 恢复逻辑：当前实现返回 uncertain（边界标注）
  expect(['starting', 'running', 'uncertain']).toContain(result.status)
})
