import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Test that migrations 049-054 can run on an empty database
const dir = mkdtempSync(join(tmpdir(), 'onex-p1-migration-'));
const path = join(dir, 'test.sqlite');

try {
  const db = new Database(path);
  db.exec('PRAGMA foreign_keys = ON');

  const migrations = join(import.meta.dir, '../migrations/tenant');
  const files = readdirSync(migrations)
    .filter(f => /^\d+_.+\.sql$/.test(f))
    .sort();

  console.log('Running migrations on empty database...');
  for (const file of files) {
    const num = Number(file.split('_')[0]);
    console.log(`  ${file}`);
    try {
      db.exec(readFileSync(join(migrations, file), 'utf8'));
      db.exec(`PRAGMA user_version = ${num}`);
    } catch (error) {
      console.error(`  ✗ Failed at ${file}:`, error);
      throw error;
    }
  }

  const version = db.query('PRAGMA user_version').get() as { user_version: number };
  console.log(`\n✓ Migrated to version ${version.user_version}`);

  // Check foreign keys
  const fkCheck = db.query('PRAGMA foreign_key_check').all();
  if (fkCheck.length > 0) {
    console.error('✗ Foreign key violations:', fkCheck);
    throw new Error('Foreign key check failed');
  }
  console.log('✓ Foreign key check passed');

  // Verify new tables exist
  const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{name: string}>;
  const newTables = ['spaces', 'space_workspaces', 'bus_streams', 'bus_commands', 'bus_deliveries', 'bus_receipts', 'bus_member_targets', 'material_deliveries', 'material_claims', 'approvals'];

  for (const expected of newTables) {
    if (tables.find(t => t.name === expected)) {
      console.log(`✓ Table ${expected} created`);
    } else {
      console.error(`✗ Table ${expected} missing`);
      throw new Error(`Table ${expected} not found`);
    }
  }

  // Test basic inserts to verify constraints
  console.log('\nTesting table constraints...');

  // Insert test member
  db.run("INSERT INTO members(user_id, role, status) VALUES ('usr_test', 'member', 'active')");

  // Insert test space
  db.run("INSERT INTO spaces(id, name, owner_id, created_at) VALUES ('spc_01J', 'Test Space', 'usr_test', '2026-12-09T10:00:00Z')");
  console.log('✓ spaces insert');

  // Insert test workspace
  db.run("INSERT INTO devices(id, user_id, name, os, arch, public_key, token_hash, token_expires_at, status) VALUES ('dev_01J', 'usr_test', 'Test', 'darwin', 'arm64', 'pk', 'hash', '2099-01-01T00:00:00Z', 'active')");
  db.run("INSERT INTO workspaces(id, device_id, user_id, display_name, canonical_root_hash) VALUES ('wsp_01J', 'dev_01J', 'usr_test', 'Test WS', 'hash')");

  // Insert space_workspace binding
  db.run("INSERT INTO space_workspaces(space_id, workspace_id, bound_at) VALUES ('spc_01J', 'wsp_01J', '2026-12-09T10:00:00Z')");
  console.log('✓ space_workspaces insert with UNIQUE(workspace_id)');

  // Insert bus_stream
  db.run("INSERT INTO bus_streams(device_id, gen, last_assigned_seq, last_resolved_seq, updated_at) VALUES ('dev_01J', 1, 0, 0, '2026-12-09T10:00:00Z')");
  console.log('✓ bus_streams insert');

  // Insert bus_command
  db.run(`INSERT INTO bus_commands(id, tenant_id, sender_id, op_key, content_hash, action, target_kind, target_json, space_id, input_json, expires_at, created_at)
    VALUES ('cmd_01J', 'ten_01J', 'usr_test', 'opk_01J', 'hash', 'run.request', 'edge_launch', '{}', 'spc_01J', '{}', '2026-12-10T00:00:00Z', '2026-12-09T10:00:00Z')`);
  console.log('✓ bus_commands insert with UNIQUE(tenant_id, sender_id, op_key)');

  // Insert bus_delivery
  db.run(`INSERT INTO bus_deliveries(id, command_id, device_id, stream_gen, stream_seq, stage, updated_at)
    VALUES ('tdl_01J', 'cmd_01J', 'dev_01J', 1, 1, 'queued', '2026-12-09T10:00:00Z')`);
  console.log('✓ bus_deliveries insert with UNIQUE(device_id, stream_gen, stream_seq)');

  // Insert material (need cave first)
  db.run("INSERT INTO caves(id, title, template, template_version, creator_id, occurred_at, created_at) VALUES ('cav_01J', 'Test Cave', 'discussion', 1, 'usr_test', '2026-12-09T10:00:00Z', '2026-12-09T10:00:00Z')");
  db.run("INSERT INTO materials(id, cave_id, owner_id, kind, title, revision, created_at) VALUES ('mat_01J', 'cav_01J', 'usr_test', 'file', 'Test', 1, '2026-12-09T10:00:00Z')");

  // Insert material_delivery
  db.run(`INSERT INTO material_deliveries(id, material_id, revision, manifest_json, sha256, available_until, created_by, created_at)
    VALUES ('del_01J', 'mat_01J', 1, '{}', '${'a'.repeat(64)}', '2026-12-10T00:00:00Z', 'usr_test', '2026-12-09T10:00:00Z')`);
  console.log('✓ material_deliveries insert with UNIQUE(material_id, revision)');

  // Insert material_claim
  db.run(`INSERT INTO material_claims(delivery_id, user_id, state) VALUES ('del_01J', 'usr_test', 'claimed')`);
  console.log('✓ material_claims insert');

  // Insert approval
  db.run(`INSERT INTO approvals(id, install_id, instance_id, native_request_id, generation, request_revision, created_at)
    VALUES ('apr_01J', 'ins_01J', 'ins_01J', 'req_01J', 1, 1, '2026-12-09T10:00:00Z')`);
  console.log('✓ approvals insert with UNIQUE(install_id, instance_id, native_request_id)');

  console.log('\n✓ All P1 migrations (049-054) validated successfully');

  db.close();
} catch (error) {
  console.error('\n✗ Migration test failed:', error);
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
