// Shared, migrated tenant database for joint tests. No production endpoints are mocked here.
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QueuedDatabase } from '../../src/store'
import { issueCommand } from '../../src/bus-commands'
import type { Transaction } from '../../src/store'

export const stamp = '2026-12-09T16:30:00.000Z'
export const at = Date.parse(stamp)
export const deviceId = 'dvc_joint'
export const expiresAt = '2026-12-10T00:00:00.000Z'

export async function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'onex-joint-test-'))
  const path = join(dir, 'test.sqlite')
  let db: QueuedDatabase | undefined
  const cleanup = () => {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const raw = new Database(path, { create: true })
    try {
      raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
      const migrations = join(import.meta.dir, '../../migrations/tenant')
      const files = readdirSync(migrations).filter(file => /^\d+_.+\.sql$/.test(file)).sort()
      for (const file of files) {
        raw.exec(readFileSync(join(migrations, file), 'utf8'))
        raw.exec(`PRAGMA user_version = ${Number(file.split('_')[0])}`)
      }
    } finally {
      raw.close()
    }
    db = new QueuedDatabase(path, 'tenant')
    await db.write(sql => {
      sql.run('INSERT INTO members(user_id, role, status) VALUES (?, ?, ?)', ['u1', 'member', 'active'])
      sql.run(`INSERT INTO devices(id, user_id, name, os, arch, public_key, token_hash, token_expires_at, status)
        VALUES (?, 'u1', 'Test Edge', 'darwin', 'arm64', 'test-pk', 'test-hash', ?, 'active')`, [deviceId, expiresAt])
      sql.run(`INSERT INTO spaces(id, name, owner_id, created_at)
        VALUES ('spc_test', 'Test Space', 'u1', ?)`, [stamp])
    })
    return { db, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

export function issueRun(sql: Transaction, opKey: string, expiry = expiresAt, issuedAt = at,
  actor = { tenantId: 't1', userId: 'u1' }) {
  return issueCommand(sql, actor.tenantId, actor.userId, opKey, 'hash_' + opKey, {
    action: 'run.request',
    target_kind: 'edge_launch',
    target_json: JSON.stringify({ edge_id: deviceId, agent: 'codex' }),
    space_id: 'spc_test',
    workspace_id: null,
    cave_id: null,
    workflow_json: null,
    input_json: JSON.stringify({ instruction: 'joint test', budget_milli: 500 }),
    reply_to_json: null,
    expires_at: expiry,
    retry_of: null,
  }, issuedAt)
}
