// D 组：提交身份三元组验证
import { test, expect } from 'bun:test'
import { jointFixture } from './fixture.js'

test('D1: 同一 submit_key 重发返回原 receipt_id，只有一个交付', async () => {
  const { server, sql, edge } = await jointFixture()

  const submitKey = 'submit_d1'
  const commandId = 'cmd_d1'
  const deliverableRevision = 1
  const contentHash = 'hash_d1'

  // 模拟命令已投递
  sql.run(
    `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, created_at)
     VALUES (?, 't1', 'u1', 'op_d1', 'h1', 'run', 'member', '{"member_id":"u1"}', 'spc_test', datetime('now'))`,
    [commandId]
  )

  // 首次提交结果
  const r1 = await server.app.request('http://localhost/internal/result_submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command_id: commandId,
      submit_key: submitKey,
      deliverable_revision: deliverableRevision,
      content_hash: contentHash,
      summary: 'Task completed',
      material_id: 'mat_d1',
      submitted_at: new Date().toISOString(),
    }),
  })

  expect(r1.status).toBe(200)
  const result1 = await r1.json()
  expect(result1.receipt_id).toMatch(/^rct_/)
  const receiptId = result1.receipt_id

  // 检查只创建了一个交付
  const deliveries = sql.all(`SELECT * FROM material_deliveries WHERE material_id = 'mat_d1'`)
  expect(deliveries).toHaveLength(1)
  expect(deliveries[0].id).toMatch(/^del_/)

  // 第二次提交：同一 submit_key（模拟响应丢失，重发）
  const r2 = await server.app.request('http://localhost/internal/result_submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command_id: commandId,
      submit_key: submitKey,
      deliverable_revision: deliverableRevision,
      content_hash: contentHash,
      summary: 'Task completed',
      material_id: 'mat_d1',
      submitted_at: new Date().toISOString(),
    }),
  })

  expect(r2.status).toBe(200)
  const result2 = await r2.json()
  expect(result2.receipt_id).toBe(receiptId) // 返回原回执

  // 验证仍然只有一个交付
  const deliveriesAfter = sql.all(`SELECT * FROM material_deliveries WHERE material_id = 'mat_d1'`)
  expect(deliveriesAfter).toHaveLength(1)
})

test('D2: 同 revision 不同内容返回 conflict + already_submitted', async () => {
  const { server, sql } = await jointFixture()

  const commandId = 'cmd_d2'
  const deliverableRevision = 1

  sql.run(
    `INSERT INTO bus_commands (id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, created_at)
     VALUES (?, 't1', 'u1', 'op_d2', 'h1', 'run', 'member', '{"member_id":"u1"}', 'spc_test', datetime('now'))`,
    [commandId]
  )

  // 首次提交
  const r1 = await server.app.request('http://localhost/internal/result_submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command_id: commandId,
      submit_key: 'submit_d2_1',
      deliverable_revision: deliverableRevision,
      content_hash: 'hash_v1',
      summary: 'Version 1',
      material_id: 'mat_d2',
      submitted_at: new Date().toISOString(),
    }),
  })

  expect(r1.status).toBe(200)

  // 第二次提交：同 revision，不同内容
  const r2 = await server.app.request('http://localhost/internal/result_submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command_id: commandId,
      submit_key: 'submit_d2_1', // 同 key
      deliverable_revision: deliverableRevision, // 同 revision
      content_hash: 'hash_v1_modified', // 不同内容
      summary: 'Version 1 modified',
      material_id: 'mat_d2',
      submitted_at: new Date().toISOString(),
    }),
  })

  expect(r2.status).toBe(409)
  const error = await r2.json()
  expect(error.error).toBe('conflict')
  expect(error.detail?.reason).toBe('duplicate_content') // submit_key 冲突

  // 第三次提交：新 submit_key，仍用 revision=1，不同内容
  const r3 = await server.app.request('http://localhost/internal/result_submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command_id: commandId,
      submit_key: 'submit_d2_2', // 新 key
      deliverable_revision: deliverableRevision, // 同 revision
      content_hash: 'hash_v1_another', // 不同内容
      summary: 'Version 1 another',
      material_id: 'mat_d2',
      submitted_at: new Date().toISOString(),
    }),
  })

  expect(r3.status).toBe(409)
  const error3 = await r3.json()
  expect(error3.error).toBe('conflict')
  expect(error3.detail?.reason).toBe('already_submitted') // revision 已占用

  // 第四次提交：新 submit_key + 新 revision → 成功
  const r4 = await server.app.request('http://localhost/internal/result_submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      command_id: commandId,
      submit_key: 'submit_d2_3',
      deliverable_revision: 2, // 新 revision
      content_hash: 'hash_v2',
      summary: 'Version 2',
      material_id: 'mat_d2',
      submitted_at: new Date().toISOString(),
    }),
  })

  expect(r4.status).toBe(200)
  const result4 = await r4.json()
  expect(result4.receipt_id).toMatch(/^rct_/)

  // 验证有两个交付（revision 1 和 2）
  const deliveries = sql.all(
    `SELECT * FROM material_deliveries WHERE material_id = 'mat_d2' ORDER BY revision`
  )
  expect(deliveries).toHaveLength(2)
  expect(deliveries[0].revision).toBe(1)
  expect(deliveries[1].revision).toBe(2)
})
