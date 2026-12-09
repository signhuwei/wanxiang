// 联调测试夹具：Server + 伪 Edge WS 客户端
import { afterEach } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Store } from '../src/store'
import { iso } from '../src/credentials'
import { issueCommand, reserveCommand } from '../src/bus-commands'
import { getOrCreateStream } from '../src/bus-streams'

export interface JointFixture {
  app: Hono
  store: Store
  sql: ReturnType<Store['tenant']>
  edge: EdgeClient
  cleanup: () => void
}

export interface EdgeClient {
  deviceId: string
  generation: number
  ackedSeq: number
  inbox: Map<number, any>
  tombstones: Set<number>

  deliver(items: any[]): Promise<{ ackedSeq: number; ids: string[]; digest: string }>
  receipt(commandId: string, stage: string, evidence: any): Promise<void>
  cancelResult(commandId: string, outcome: string): Promise<void>
}

export async function jointFixture(): Promise<JointFixture> {
  const tempDir = mkdtempSync(join(tmpdir(), 'onex-joint-test-'))
  const store = new Store('system', join(tempDir, 'system.db'), { readonly: false })
  const sql = store.tenant('t1')

  // 初始化测试租户与用户
  sql.run(`INSERT INTO members (user_id, login_name) VALUES ('u1', 'alice')`)
  sql.run(`INSERT INTO spaces (id, name, owner_id, created_at) VALUES ('spc_test', 'Test Space', 'u1', datetime('now'))`)

  const app = new Hono()

  // 模拟命令签发接口
  app.post('/v1/commands', async c => {
    const body = await c.req.json()
    const tenantId = c.req.header('x-tenant-id') || 't1'
    const senderId = c.req.header('x-user-id') || 'u1'

    try {
      const commandId = await issueCommand(sql, tenantId, senderId, body.op_key, body.content_hash, body)
      const reservationId = await reserveCommand(sql, commandId, body)

      return c.json({ command_id: commandId, reservation_id: reservationId })
    } catch (error: any) {
      if (error.message?.includes('duplicate_content')) {
        return c.json({ error: 'conflict', detail: { reason: 'duplicate_content' } }, 409)
      }
      throw error
    }
  })

  // 模拟回执接收接口
  app.post('/internal/bus_receipt', async c => {
    const body = await c.req.json()
    sql.run(
      `INSERT INTO bus_receipts (command_id, device_id, generation, stage, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [body.command_id, body.device_id, body.generation, body.stage, JSON.stringify(body.evidence), body.at]
    )
    return c.json({ ok: true })
  })

  // 模拟提交接口
  app.post('/internal/result_submit', async c => {
    const body = await c.req.json()

    // 检查 submit_key 是否重复
    const existing = sql.get(
      `SELECT * FROM idempotency WHERE tenant_id = 't1' AND scope = 'result.submit' AND key = ?`,
      [body.submit_key]
    )

    if (existing) {
      const existingContent = JSON.parse(existing.response_json)
      if (existingContent.content_hash !== body.content_hash) {
        return c.json({ error: 'conflict', detail: { reason: 'duplicate_content' } }, 409)
      }
      return c.json({ receipt_id: existingContent.receipt_id })
    }

    // 检查 revision 是否已占用
    const existingRevision = sql.get(
      `SELECT * FROM material_deliveries WHERE material_id = ? AND revision = ?`,
      [body.material_id, body.deliverable_revision]
    )

    if (existingRevision && existingRevision.sha256 !== body.content_hash) {
      return c.json({ error: 'conflict', detail: { reason: 'already_submitted' } }, 409)
    }

    const receiptId = `rct_${randomBytes(8).toString('hex')}`
    const deliveryId = `del_${randomBytes(8).toString('hex')}`

    sql.run(
      `INSERT INTO material_deliveries (id, material_id, revision, manifest_json, sha256, available_until, created_by, created_at)
       VALUES (?, ?, ?, '{}', ?, datetime('now', '+7 days'), 'u1', datetime('now'))`,
      [deliveryId, body.material_id, body.deliverable_revision, body.content_hash]
    )

    sql.run(
      `INSERT INTO idempotency (tenant_id, scope, key, response_json, expires_at)
       VALUES ('t1', 'result.submit', ?, ?, datetime('now', '+1 hour'))`,
      [body.submit_key, JSON.stringify({ receipt_id: receiptId, content_hash: body.content_hash })]
    )

    return c.json({ receipt_id: receiptId })
  })

  const deviceId = `dvc_${randomBytes(8).toString('hex')}`
  const edge: EdgeClient = {
    deviceId,
    generation: 1,
    ackedSeq: 0,
    inbox: new Map(),
    tombstones: new Set(),

    async deliver(items: any[]) {
      const ids: string[] = []

      for (const item of items) {
        if (item.tombstone) {
          edge.tombstones.add(item.stream_seq)
          edge.inbox.delete(item.stream_seq)
        } else if (item.command) {
          edge.inbox.set(item.stream_seq, {
            command_id: item.command_id,
            command: item.command,
            received_at: iso(Date.now()),
          })
        }

        if (item.stream_seq === edge.ackedSeq + 1) {
          edge.ackedSeq = item.stream_seq
          ids.push(item.command_id)

          while (edge.inbox.has(edge.ackedSeq + 1) || edge.tombstones.has(edge.ackedSeq + 1)) {
            edge.ackedSeq++
            const next = edge.inbox.get(edge.ackedSeq)
            if (next) ids.push(next.command_id)
          }
        }
      }

      const digest = ids.length > 0 ? randomBytes(8).toString('hex') : ''
      return { ackedSeq: edge.ackedSeq, ids, digest }
    },

    async receipt(commandId: string, stage: string, evidence: any) {
      await app.request('http://localhost/internal/bus_receipt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          device_id: deviceId,
          generation: edge.generation,
          command_id: commandId,
          stage,
          evidence,
          at: iso(Date.now()),
        }),
      })
    },

    async cancelResult(commandId: string, outcome: string) {
      sql.run(
        `INSERT INTO bus_cancel_results (command_id, device_id, generation, outcome, at)
         VALUES (?, ?, ?, ?, datetime('now'))`,
        [commandId, deviceId, edge.generation, outcome]
      )
    },
  }

  const cleanup = () => {
    try {
      store.close()
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  }

  afterEach(cleanup)

  return { app, store, sql, edge, cleanup }
}
