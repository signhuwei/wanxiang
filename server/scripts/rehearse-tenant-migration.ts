// Rehearse tenant migrations 040–048 on a copy, never on the original.
//
//   bun scripts/rehearse-tenant-migration.ts /path/to/tenant-ten_….sqlite
//
// The script copies the database to a temp directory, snapshots the rows that
// must survive (sessions, events, usage, cost, tasks, drafts), applies the
// migrations through the same QueuedDatabase the server uses, and reports the
// before/after comparison plus integrity checks. It exits non-zero when a
// count or cost changed, or when integrity/foreign keys fail.
import { Database } from 'bun:sqlite';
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
  const report = {
    source: basename(source),
    fromVersion: version,
    toVersion: (db.get('PRAGMA user_version') as { user_version: number }).user_version,
    before, after,
    preserved: Object.keys(before).every(key => before[key as keyof typeof before] === after[key as keyof typeof after]),
    integrity: (db.get('PRAGMA integrity_check') as { integrity_check: string }).integrity_check,
    foreignKeyViolations: (db.all('PRAGMA foreign_key_check') as unknown[]).length,
    usageByWorkspace: db.all('SELECT workspace_id, count(*) n, coalesce(sum(cost_milli),0) cost FROM usage GROUP BY workspace_id ORDER BY workspace_id'),
    usageUnattributed: one('SELECT count(*) n FROM usage WHERE workspace_id IS NULL'),
    workItems: db.all('SELECT status, count(*) n FROM work_items GROUP BY status ORDER BY status'),
    workItemLocations: one('SELECT count(*) n FROM work_item_locations'),
    materials: one('SELECT count(*) n FROM materials'),
    reservations: one('SELECT count(*) n FROM idempotency'),
  };
  console.log(JSON.stringify(report, null, 2));
  const failed = !report.preserved || report.integrity !== 'ok' || report.foreignKeyViolations > 0;
  process.exitCode = failed ? 1 : 0;
} finally {
  db.close(true);
}
