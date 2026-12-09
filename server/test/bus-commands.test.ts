import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueuedDatabase } from '../src/store';
import { issueCommand, reserveCommand, recoverMissingReservation, recoverUnstartedCommand, readCommandReservation } from '../src/bus-commands';

const at = Date.parse('2026-12-09T10:00:00Z');
const stamp = '2026-12-09T10:00:00.000Z';

function setupDb(): { db: QueuedDatabase; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'onex-bus-test-'));
  const path = join(dir, 'test.sqlite');
  const raw = new Database(path, { create: true });
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  const migrations = join(import.meta.dir, '../migrations/tenant');
  const files = readdirSync(migrations).filter(f => /^\d+_.+\.sql$/.test(f)).sort();

  for (const file of files) {
    const num = Number(file.split('_')[0]);
    raw.exec(readFileSync(join(migrations, file), 'utf8'));
    raw.exec(`PRAGMA user_version = ${num}`);
  }

  // Seed test data
  raw.run('INSERT INTO members(user_id, role, status) VALUES (?, ?, ?)', ['usr_alice', 'member', 'active']);
  raw.run('INSERT INTO devices(id, user_id, name, os, arch, public_key, token_hash, token_expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ['dev_01J', 'usr_alice', 'Test', 'darwin', 'arm64', 'pk', 'hash', '2099-01-01T00:00:00Z', 'active']);
  raw.run('INSERT INTO spaces(id, name, owner_id, created_at) VALUES (?, ?, ?, ?)',
    ['spc_01J', 'Test Space', 'usr_alice', stamp]);

  raw.close();

  const db = new QueuedDatabase(path, 'tenant');

  return {
    db,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('A1: Same op_key returns same command_id on retry', async () => {
  const { db, cleanup } = setupDb();
  try {
    const command = {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'test', budget_milli: 500 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    };

    const result1 = await db.write(sql =>
      issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_01J', 'hash1', command, at)
    );

    const result2 = await db.write(sql =>
      issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_01J', 'hash1', command, at)
    );

    expect(result1.command_id).toBe(result2.command_id);
    expect(result1.command_id).toMatch(/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/);
  } finally {
    cleanup();
  }
});

test('A2: Same op_key with different content throws conflict', async () => {
  const { db, cleanup } = setupDb();
  try {
    const command1 = {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'test1', budget_milli: 500 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    };

    const command2 = { ...command1, input_json: JSON.stringify({ instruction: 'test2', budget_milli: 600 }) };

    await db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_02J', 'hash1', command1, at));

    await expect(
      db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_02J', 'hash2', command2, at))
    ).rejects.toThrow(/duplicate_content/);
  } finally {
    cleanup();
  }
});

test('C1: Mapping exists, reservation missing - creates reservation along original command_id', async () => {
  const { db, cleanup } = setupDb();
  try {
    // Step 1: Create command mapping
    const command = {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'test', budget_milli: 500 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    };

    const mapping = await db.write(sql =>
      issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_03J', 'hash3', command, at)
    );

    // Step 2: Crash before reservation created (simulated by not calling reserveCommand)

    // Step 3: Recovery - create reservation for existing command_id
    const reservation = {
      device_id: 'dev_01J',
      native_session_id: 'ses_native1',
      model_id: 'claude-sonnet-5',
      lease_id: 'lse_01J',
      reserved_milli: 500,
      nonce: 'nonce1',
      state: 'held' as const
    };

    const reservation_id = await db.write(sql =>
      recoverMissingReservation(sql, mapping.command_id, reservation, at + 1000)
    );

    expect(reservation_id).toMatch(/^rsv_[0-9A-HJKMNP-TV-Z]{26}$/);

    // Verify reservation exists
    const recovered = db.get<{ reservation_id: string | null }>(
      'SELECT reservation_id FROM bus_commands WHERE id=?',
      [mapping.command_id]
    );
    expect(recovered?.reservation_id).toBe(reservation_id);
  } finally {
    cleanup();
  }
});

test('C2: Reservation exists, host not started - reuses reservation if valid', async () => {
  const { db, cleanup } = setupDb();
  try {
    const command = {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'test', budget_milli: 500 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    };

    const mapping = await db.write(sql =>
      issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_04J', 'hash4', command, at)
    );

    const reservation = {
      device_id: 'dev_01J',
      native_session_id: 'ses_native2',
      model_id: 'claude-sonnet-5',
      lease_id: 'lse_01J',
      reserved_milli: 500,
      nonce: 'nonce2',
      state: 'held' as const
    };

    await db.write(sql => reserveCommand(sql, mapping.command_id, reservation, at));

    // Crash before host started

    // Recovery - check reservation
    const result = await db.write(sql =>
      recoverUnstartedCommand(sql, mapping.command_id, stamp)
    );

    expect(result.status).toBe('can_launch');
    expect(result.reservation?.command_id).toBe(mapping.command_id);
    expect(result.reservation?.state).toBe('held');
  } finally {
    cleanup();
  }
});

test('C2: Reservation lapsed - marks failed', async () => {
  const { db, cleanup } = setupDb();
  try {
    const command = {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'test', budget_milli: 500 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    };

    const mapping = await db.write(sql =>
      issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_05J', 'hash5', command, at)
    );

    const reservation = {
      device_id: 'dev_01J',
      native_session_id: 'ses_native3',
      model_id: 'claude-sonnet-5',
      lease_id: 'lse_01J',
      reserved_milli: 500,
      nonce: 'nonce3',
      state: 'lapsed' as const
    };

    await db.write(sql => reserveCommand(sql, mapping.command_id, reservation, at));

    const result = await db.write(sql =>
      recoverUnstartedCommand(sql, mapping.command_id, stamp)
    );

    expect(result.status).toBe('lapsed');
  } finally {
    cleanup();
  }
});

console.log('✓ Bus command issuance and recovery tests defined');
