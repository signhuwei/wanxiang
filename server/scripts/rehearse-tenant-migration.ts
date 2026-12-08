// Rehearse tenant migrations 040–048 on a copy, never on the original.
//
//   bun scripts/rehearse-tenant-migration.ts /path/to/tenant-ten_….sqlite
//
// The script copies the database to a temp directory, snapshots the rows that
// must survive (user identity tables by content hash, sessions, events, usage,
// cost, tasks, drafts), applies the migrations through the same QueuedDatabase
// the server uses, and reports the before/after comparison plus integrity
// checks. It exits non-zero when a count or cost changed, a user row changed,
// or the migration introduced a foreign-key violation (pre-existing ones are
// reported but not blamed on the migration).
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { QueuedDatabase } from '../src/store';

const source = process.argv[2];
if (!source || !statSync(source, { throwIfNoEntry: false })?.isFile()) {
  console.error('usage: bun scripts/rehearse-tenant-migration.ts <tenant sqlite file>');
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), 'onex-rehearse-'));
const copy = join(dir, basename(source));
copyFileSync(source, copy);

// Identity-bearing tenant tables. Compare hashes, not just counts: a
// migration that rewrites a member row must fail the rehearsal too.
const userTables = ['members', 'invites', 'devices', 'workspaces', 'cave_members'];
function userSnapshot(db: Database | QueuedDatabase) {
  const read = (sql: string) => 'query' in db ? db.query(sql).all() : db.all(sql);
  return Object.fromEntries(userTables.map(table => {
    const rows = read(`SELECT * FROM ${table} ORDER BY 1`);
    return [table, { rows: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }];
  }));
}
function snapshot(db: Database) {
  const one = (sql: string) => (db.query(sql).get() as { n: number }).n;
  return {
    sessions: one('SELECT count(*) n FROM agent_sessions'),
    events: one('SELECT count(*) n FROM session_events'),
    usageRows: one('SELECT count(*) n FROM usage'),
    cost: one('SELECT coalesce(sum(cost_milli),0) n FROM usage'),
    tasks: one('SELECT count(*) n FROM member_tasks'),
    drafts: one('SELECT count(*) n FROM lntn_drafts'),
  };
}

const legacy = new Database(copy);
const before = snapshot(legacy);
const usersBefore = userSnapshot(legacy);
const fkBefore = (legacy.query('PRAGMA foreign_key_check').all() as unknown[]).length;
const version = (legacy.query('PRAGMA user_version').get() as { user_version: number }).user_version;
legacy.close();

const db = new QueuedDatabase(copy, 'tenant');
try {
  const one = (sql: string) => (db.get(sql) as { n: number })?.n ?? 0;
  const after = {
    sessions: one('SELECT count(*) n FROM agent_sessions'),
    events: one('SELECT count(*) n FROM session_events'),
    usageRows: one('SELECT count(*) n FROM usage'),
    cost: one('SELECT coalesce(sum(cost_milli),0) n FROM usage'),
    tasks: one('SELECT count(*) n FROM member_tasks'),
    drafts: one('SELECT count(*) n FROM lntn_drafts'),
  };
  const usersAfter = userSnapshot(db);
  const report = {
    source: basename(source),
    fromVersion: version,
    toVersion: (db.get('PRAGMA user_version') as { user_version: number }).user_version,
    before, after,
    users: { before: usersBefore, after: usersAfter,
      preserved: JSON.stringify(usersBefore) === JSON.stringify(usersAfter) },
    preserved: Object.keys(before).every(key => before[key as keyof typeof before] === after[key as keyof typeof after]),
    integrity: (db.get('PRAGMA integrity_check') as { integrity_check: string }).integrity_check,
    // A violation that already existed before the migration is reported but is
    // not the migration's fault; only newly introduced ones fail the rehearsal.
    foreignKeyViolations: { before: fkBefore, after: (db.all('PRAGMA foreign_key_check') as unknown[]).length },
    usageByWorkspace: db.all('SELECT workspace_id, count(*) n, coalesce(sum(cost_milli),0) cost FROM usage GROUP BY workspace_id ORDER BY workspace_id'),
    usageUnattributed: one('SELECT count(*) n FROM usage WHERE workspace_id IS NULL'),
    workItems: db.all('SELECT status, count(*) n FROM work_items GROUP BY status ORDER BY status'),
    workItemLocations: one('SELECT count(*) n FROM work_item_locations'),
    materials: one('SELECT count(*) n FROM materials'),
    reservations: one("SELECT count(*) n FROM idempotency WHERE scope LIKE 'task.reserve:%'"),
    usageAttributionRatio: { rows: after.usageRows, attributed: after.usageRows - one('SELECT count(*) n FROM usage WHERE workspace_id IS NULL') },
  };
  console.log(JSON.stringify(report, null, 2));
  const introduced = report.foreignKeyViolations.after - report.foreignKeyViolations.before;
  const failed = !report.preserved || !report.users.preserved || report.integrity !== 'ok' || introduced > 0;
  process.exitCode = failed ? 1 : 0;
} finally {
  db.close(true);
}
