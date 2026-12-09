// D 组：通过真实 HTTP 入口验证提交键、版本和内容身份。
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issueCommand } from '../../src/bus-commands'
import { ackDelivery, assignSequence, getOrCreateStream } from '../../src/bus-streams'
import { hash, randomToken } from '../../src/credentials'
import { MemoryPresence } from '../../src/presence'
import { seedTenant } from '../../src/seed'
import { createServer } from '../../src/server'
import { indexDevice } from '../../src/store'
import { at, deviceId, expiresAt, stamp } from './fixture'

const sessionId = 'ses_joint'
const materialId = 'mat_joint'

type Receipt = { receipt_id: string; delivery_id: string; accepted: boolean }

async function submitFixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'onex-joint-submit-'))
  let service: Awaited<ReturnType<typeof createServer>> | undefined
  const cleanup = async () => {
    try {
      await service?.close()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
  try {
    service = await createServer({
      dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 15000,
      commit: 'test', codeSecret: 'test-only-secret', presence: new MemoryPresence(), now: () => at,
    })
    const { store, server } = service
    const { tenantId, userId } = await seedTenant(store, { target: 'joint-submit@example.test', now: at })
    const db = store.tenant(tenantId)
    const token = randomToken()
    const tokenHash = hash(token)
    const commandId = await db.write(sql => {
      sql.run(`INSERT INTO devices(id, user_id, name, os, arch, public_key, token_hash, token_expires_at, status)
        VALUES (?, ?, 'Test Edge', 'darwin', 'arm64', 'test-pk', ?, ?, 'active')`, [deviceId, userId, tokenHash, expiresAt])
      sql.run(`INSERT INTO spaces(id, name, owner_id, created_at) VALUES ('spc_joint', 'Joint', ?, ?)`, [userId, stamp])
      sql.run(`INSERT INTO agent_sessions(id, device_id, user_id, agent, agent_version, started_at)
        VALUES (?, ?, ?, 'codex', 'test', ?)`, [sessionId, deviceId, userId, stamp])
      sql.run(`INSERT INTO materials(id, owner_id, kind, title, created_at)
        VALUES (?, ?, 'note', 'Joint result', ?)`, [materialId, userId, stamp])
      const command = issueCommand(sql, tenantId, userId, 'op_joint_submit', 'hash_joint_submit', {
        action: 'run.request', target_kind: 'edge_launch', target_json: JSON.stringify({ edge_id: deviceId, agent: 'codex' }),
        space_id: 'spc_joint', workspace_id: null, cave_id: null, workflow_json: null,
        input_json: '{}', reply_to_json: null, expires_at: expiresAt, retry_of: null,
      }, at)
      const stream = getOrCreateStream(sql, deviceId, at)
      const { delivery_id } = assignSequence(sql, deviceId, stream.gen, command.command_id, at)
      ackDelivery(sql, delivery_id, at)
      return command.command_id
    })
    await store.system.write(sql => indexDevice(sql, tenantId, { id: deviceId, token_hash: tokenHash }))

    function submit(summary: string, submitKey = 'sbk_joint_v1', revision = 1) {
      const manifest = { attachments: [], summary }
      return fetch(new URL('/internal/result_submit', server.url), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...manifest, command_id: commandId, session_id: sessionId, material_id: materialId,
          submit_key: submitKey, deliverable_revision: revision, content_hash: hash(JSON.stringify(manifest)),
        }),
      })
    }
    const deliveries = () => db.all<{ id: string; revision: number; manifest_json: string }>(
      'SELECT id, revision, manifest_json FROM material_deliveries WHERE material_id = ? ORDER BY revision', [materialId],
    )
    const submissions = () => db.all(
      `SELECT submit_key, revision, receipt_id, delivery_id FROM bus_result_submissions
       WHERE command_id = ? AND session_id = ? ORDER BY submit_key`, [commandId, sessionId],
    )
    return { cleanup, submit, deliveries, submissions }
  } catch (error) {
    await cleanup()
    throw error
  }
}

async function accepted(response: Response) {
  const result = await response.json() as Receipt
  expect({ status: response.status, result }).toEqual({
    status: 200, result: { accepted: true, receipt_id: expect.stringMatching(/^rct_/), delivery_id: expect.stringMatching(/^del_/) },
  })
  return result
}

async function conflict(response: Response, detail: { reason: string; revision?: number }) {
  expect({ status: response.status, body: await response.json() })
    .toMatchObject({ status: 409, body: { error: { code: 'conflict', detail } } })
}

function binding(submit_key: string, revision: number, { receipt_id, delivery_id }: Receipt) {
  return { submit_key, revision, receipt_id, delivery_id }
}

test('D1: 回包丢失后用同一 submit_key 重发，复用回执且只有一个交付', async () => {
  const { cleanup, submit, deliveries, submissions } = await submitFixture()
  try {
    const summary = 'Version one'
    const first = await accepted(await submit(summary))
    const original = deliveries()
    expect(original).toEqual([{ id: first.delivery_id, revision: 1, manifest_json: JSON.stringify({ attachments: [], summary }) }])

    // The caller retries the first request byte for byte after losing the reply.
    expect(await accepted(await submit(summary))).toEqual(first)
    expect(deliveries()).toEqual(original)
    expect(submissions()).toEqual([binding('sbk_joint_v1', 1, first)])
  } finally {
    await cleanup()
  }
})

test('D2: 修改摘要必须更换 submit_key 并增加 revision，同内容的新键绑定原回执', async () => {
  const { cleanup, submit, deliveries, submissions } = await submitFixture()
  try {
    const first = await accepted(await submit('Version one'))
    const original = deliveries()
    const modified = 'Version one with an amended summary'
    await conflict(await submit(modified), { reason: 'duplicate_content' })
    await conflict(await submit(modified, 'sbk_joint_v2'), { reason: 'already_submitted', revision: 1 })
    await conflict(await submit(modified, 'sbk_joint_v1', 2), { reason: 'duplicate_content' })
    expect(deliveries()).toEqual(original)
    expect(submissions()).toEqual([binding('sbk_joint_v1', 1, first)])

    expect(await accepted(await submit('Version one', 'sbk_joint_alias'))).toEqual(first)
    expect(deliveries()).toEqual(original)
    expect(submissions()).toEqual([binding('sbk_joint_alias', 1, first), binding('sbk_joint_v1', 1, first)])
    await conflict(await submit(modified, 'sbk_joint_alias', 2), { reason: 'duplicate_content' })

    const second = await accepted(await submit(modified, 'sbk_joint_v2', 2))
    expect(second.receipt_id).not.toBe(first.receipt_id)
    expect(second.delivery_id).not.toBe(first.delivery_id)
    expect(deliveries()).toEqual([
      ...original,
      { id: second.delivery_id, revision: 2, manifest_json: JSON.stringify({ attachments: [], summary: modified }) },
    ])
    expect(submissions()).toEqual([
      binding('sbk_joint_alias', 1, first), binding('sbk_joint_v1', 1, first), binding('sbk_joint_v2', 2, second),
    ])
  } finally {
    await cleanup()
  }
})
