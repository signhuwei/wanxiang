// Rehearse tenant migrations 041–059 against a consistent disposable copy of a real tenant DB.
// Run: ONEX_TENANT_DB=/path/to/tenant-<id>.sqlite bun test test/joint/migration-rehearsal.ts
// Or put eligible v040 tenant databases under ONEX_DATA_DIR (defaults to server/.local).
// The one-off per-file test is skipped when the data directory contains no v040 tenants.
// The source DB is only read by this rehearsal and is never migrated or modified.
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { expect, test } from 'bun:test'
import { QueuedDatabase } from '../../src/store'

const dataDir = process.env.ONEX_DATA_DIR ?? join(import.meta.dir, '../../.local')
const explicitSource = process.env.ONEX_TENANT_DB
const candidates = explicitSource
  ? [explicitSource]
  : existsSync(dataDir)
    ? readdirSync(dataDir).filter(name => /^tenant-.+\.sqlite$/.test(name)).map(name => join(dataDir, name))
    : []

function versionOf(path: string) {
  if (!existsSync(path)) return null
  const db = new Database(path, { readonly: true })
  try { return (db.query('PRAGMA user_version').get() as { user_version: number }).user_version }
  finally { db.close() }
}

// This rehearsal specifically exercises the 041–059 upgrade path. Already-upgraded
// and unrelated tenant files are intentionally excluded rather than copied/migrated again.
const sources = explicitSource ? [explicitSource] : candidates.filter(path => versionOf(path) === 40)

test.skipIf(!explicitSource && sources.length === 0)(
  'P2 migration rehearsal: tenant v040 copy preserves sessions/events/tasks and reports attribution',
  () => {
    for (const source of sources) {
      expect(versionOf(source), `${basename(source)} must be at tenant schema v040`).toBe(40)
      rehearse(source)
    }
  },
)

function rehearse(source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'onex-p2-migration-rehearsal-'))
  const copy = join(dir, basename(source))
  // VACUUM INTO requires a writable connection, but only writes the disposable copy.
  const sourceDb = new Database(source)
  let migrationDb: QueuedDatabase | undefined
  try {
    // VACUUM INTO creates a transactionally consistent standalone snapshot,
    // including any committed WAL content, without altering the source file.
    sourceDb.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`)
  } finally {
    sourceDb.close()
  }

  const beforeDb = new Database(copy, { readonly: true })
  let before: Snapshot
  let expectedWorkItems: number
  let expectedTasks: LegacyTaskProjection[]
  try {
    expect((beforeDb.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(40)
    before = snapshot(beforeDb)
    expectedWorkItems = one(beforeDb, 'SELECT count(*) n FROM member_tasks')
      + one(beforeDb, 'SELECT count(*) n FROM lntn_drafts WHERE task_id IS NULL')
    expectedTasks = legacyTaskProjection(beforeDb)
  } finally {
    beforeDb.close()
  }

  try {
    // QueuedDatabase is the production migration runner; opening this copy applies
    // the contiguous tenant migrations 041–059 from its v040 user_version.
    migrationDb = new QueuedDatabase(copy, 'tenant')
    const after = snapshot(migrationDb)
    const toVersion = (migrationDb.get('PRAGMA user_version') as { user_version: number }).user_version
    const report = {
      source: basename(source),
      fromVersion: 40,
      toVersion,
      preserved: {
        sessions: before.sessions === after.sessions,
        events: before.events === after.events,
        memberTasks: before.memberTasks === after.memberTasks,
      },
      before,
      after,
      expectedWorkItems,
      workItemsMatchLegacyTasksAndUnsubmittedDrafts: after.workItems === expectedWorkItems,
      compatibility: { rows: expectedTasks.length, mismatches: compareTaskProjection(migrationDb, expectedTasks) },
      attribution: {
        before: {
          workspace: ratio(before.usageRows, before.usageWorkspaceAttributed),
          workItem: ratio(before.usageRows, before.usageWorkItemAttributed),
        },
        after: {
          workspace: ratio(after.usageRows, after.usageWorkspaceAttributed),
          workItem: ratio(after.usageRows, after.usageWorkItemAttributed),
        },
      },
    }
    console.info(JSON.stringify(report, null, 2))

    expect(toVersion).toBe(59)
    expect(report.preserved).toEqual({ sessions: true, events: true, memberTasks: true })
    expect(report.workItemsMatchLegacyTasksAndUnsubmittedDrafts).toBe(true)
    expect(report.compatibility.mismatches).toEqual([])
    expect((migrationDb.get('PRAGMA integrity_check') as { integrity_check: string }).integrity_check).toBe('ok')
  } finally {
    migrationDb?.close(true)
    rmSync(dir, { recursive: true, force: true })
  }
}

type Snapshot = {
  sessions: number
  events: number
  memberTasks: number
  workItems: number | null
  usageRows: number
  usageWorkspaceAttributed: number | null
  usageWorkItemAttributed: number | null
}

type LegacyTaskProjection = {
  id: string
  owner_id: string
  executor_kind: string
  executor_id: string
  cave_id: string | null
  title: string
  body: string
  status: string
  revision: number
  created_at: string
  updated_at: string
  create_key_hash: string | null
  create_fingerprint: string | null
}

function get<T>(db: Database | QueuedDatabase, query: string) {
  return (db instanceof Database ? db.query(query).get() : db.get<T>(query)) as T | null
}

function all<T>(db: Database | QueuedDatabase, query: string) {
  return (db instanceof Database ? db.query(query).all() : db.all<T>(query)) as T[]
}

function one(db: Database | QueuedDatabase, query: string) {
  return get<{ n: number }>(db, query)?.n ?? 0
}

function hasColumn(db: Database | QueuedDatabase, table: string, column: string) {
  return all<{ name: string }>(db, `PRAGMA table_info("${table.replaceAll('"', '""')}")`)
    .some(row => row.name === column)
}

function snapshot(db: Database | QueuedDatabase): Snapshot {
  const usageColumns = {
    workspace: hasColumn(db, 'usage', 'workspace_id'),
    workItem: hasColumn(db, 'usage', 'work_item_id'),
  }
  const workItemsExist = get<{ name: string }>(db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name='work_items'") !== null
  return {
    sessions: one(db, 'SELECT count(*) n FROM agent_sessions'),
    events: one(db, 'SELECT count(*) n FROM session_events'),
    memberTasks: one(db, 'SELECT count(*) n FROM member_tasks'),
    workItems: workItemsExist ? one(db, 'SELECT count(*) n FROM work_items') : null,
    usageRows: one(db, 'SELECT count(*) n FROM usage'),
    usageWorkspaceAttributed: usageColumns.workspace
      ? one(db, 'SELECT count(*) n FROM usage WHERE workspace_id IS NOT NULL') : null,
    usageWorkItemAttributed: usageColumns.workItem
      ? one(db, 'SELECT count(*) n FROM usage WHERE work_item_id IS NOT NULL') : null,
  }
}

function legacyTaskProjection(db: Database) {
  const tasks = all<{
    id: string; owner_id: string; executor_id: string; cave_id: string | null; title: string; description: string;
    status: string; revision: number; created_at: string; updated_at: string;
  }>(db, `SELECT id,issuer_id AS owner_id,assignee_id AS executor_id,cave_id,title,description,status,
      revision,created_at,updated_at FROM member_tasks ORDER BY id`)
  const mapped = { assigned: 'submitted', working: 'running', submitted: 'returned' } as const
  const drafts = all<{ id: string; owner_id: string; assignee_id: string; cave_id: string | null; title: string; description: string;
    revision: number; create_key_hash: string | null; create_fingerprint: string | null;
    created_at: string; updated_at: string }>(db, `SELECT id,owner_id,assignee_id,cave_id,title,description,revision,
      create_key_hash,create_fingerprint,created_at,updated_at FROM lntn_drafts WHERE task_id IS NULL ORDER BY id`)
  const expected = new Map<string, LegacyTaskProjection>(tasks.map(task => [task.id, {
    id: task.id, owner_id: task.owner_id, executor_kind: 'member', executor_id: task.executor_id,
    cave_id: task.cave_id, title: task.title, body: task.description,
    status: mapped[task.status as keyof typeof mapped] ?? 'accepted', revision: task.revision,
    created_at: task.created_at, updated_at: task.updated_at,
    create_key_hash: null, create_fingerprint: null,
  }]))
  // Migration 041 merges a submitted draft's idempotency fields onto its task;
  // only unsubmitted drafts become separate work_items rows.
  const mergedDrafts = all<{ task_id: string; create_key_hash: string | null; create_fingerprint: string | null }>(
    db, 'SELECT task_id,create_key_hash,create_fingerprint FROM lntn_drafts WHERE task_id IS NOT NULL ORDER BY task_id')
  for (const draft of mergedDrafts) {
    const task = expected.get(draft.task_id)
    if (task) {
      task.create_key_hash ??= draft.create_key_hash
      task.create_fingerprint ??= draft.create_fingerprint
    }
  }
  for (const draft of drafts) expected.set(draft.id, {
    id: draft.id, owner_id: draft.owner_id, executor_kind: 'member', executor_id: draft.assignee_id,
    cave_id: draft.cave_id, title: draft.title, body: draft.description, status: 'draft', revision: draft.revision,
    created_at: draft.created_at, updated_at: draft.updated_at,
    create_key_hash: draft.create_key_hash, create_fingerprint: draft.create_fingerprint,
  })
  return [...expected.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function compareTaskProjection(db: QueuedDatabase, expected: LegacyTaskProjection[]) {
  const actual = all<LegacyTaskProjection>(db, `SELECT id,owner_id,executor_kind,executor_id,cave_id,title,body,status,revision,
      created_at,updated_at,create_key_hash,create_fingerprint FROM work_items ORDER BY id`)
  const canonical = (row: LegacyTaskProjection) => JSON.stringify(Object.fromEntries(
    Object.entries(row).sort(([left], [right]) => left.localeCompare(right))))
  const expectedById = new Map(expected.map(row => [row.id, row]))
  const actualById = new Map(actual.map(row => [row.id, row]))
  const ids = [...new Set([...expectedById.keys(), ...actualById.keys()])].sort()
  return ids.filter(id => {
    const before = expectedById.get(id), after = actualById.get(id)
    return !before || !after || canonical(before) !== canonical(after)
  }).map(id => ({ id, actual: actualById.get(id) ?? null, expected: expectedById.get(id) ?? null }))
}

function ratio(total: number, attributed: number | null) {
  return { total, attributed: attributed ?? 0, percent: total === 0 || attributed === null ? null : Math.round(attributed * 10000 / total) / 100 }
}
