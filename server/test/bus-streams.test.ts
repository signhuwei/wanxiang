import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueuedDatabase } from '../src/store';
import { issueCommand } from '../src/bus-commands';
import { getOrCreateStream, assignSequence, tombstoneDelivery, advanceResolvedSeq, ackDelivery, changeGeneration } from '../src/bus-streams';

const at = Date.parse('2026-12-09T10:00:00Z');
const stamp = '2026-12-09T10:00:00.000Z';

function setupDb(): { db: QueuedDatabase; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'onex-stream-test-'));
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

  raw.run('INSERT INTO members(user_id, role, status) VALUES (?, ?, ?)', ['usr_alice', 'member', 'active']);
  raw.run('INSERT INTO devices(id, user_id, name, os, arch, public_key, token_hash, token_expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ['dev_01J', 'usr_alice', 'Test', 'darwin', 'arm64', 'pk', 'hash', '2099-01-01T00:00:00Z', 'active']);
  raw.run('INSERT INTO spaces(id, name, owner_id, created_at) VALUES (?, ?, ?, ?)',
    ['spc_01J', 'Test Space', 'usr_alice', stamp]);

  raw.close();

  const db = new QueuedDatabase(path, 'tenant');
  return { db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('B2: Never-delivered command expires, marks skipped, issues tombstone', async () => {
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
      input_json: JSON.stringify({ instruction: 'seq41', budget_milli: 500 }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    };

    const cmd41 = await db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_41', 'hash41', command, at));

    await db.write(sql => {
      getOrCreateStream(sql, 'dev_01J', at);
      return assignSequence(sql, 'dev_01J', 1, cmd41.command_id, at);
    });

    // Command 41 expires before delivery
    await db.write(sql => {
      const delivery = sql.get<{ id: string }>('SELECT id FROM bus_deliveries WHERE command_id=?', [cmd41.command_id]);
      tombstoneDelivery(sql, delivery!.id, 'expired', at + 1000);
    });

    const result = db.get<{ stage: string; skip_reason: string | null }>(
      'SELECT stage, skip_reason FROM bus_deliveries WHERE command_id=?',
      [cmd41.command_id]
    );

    expect(result?.stage).toBe('skipped');
    expect(result?.skip_reason).toBe('expired');

    // Tombstone advances last_resolved_seq
    const stream = db.get<{ last_resolved_seq: number }>('SELECT last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?', ['dev_01J', 1]);
    expect(stream?.last_resolved_seq).toBe(1);
  } finally {
    cleanup();
  }
});

test('B1: Seq 41 executed but ACK lost, seq 42 continues, late receipt resolves 41', async () => {
  const { db, cleanup } = setupDb();
  try {
    const cmd41 = await db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_b1_41', 'hash_b1_41', {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'seq41' }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    }, at));

    const cmd42 = await db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_b1_42', 'hash_b1_42', {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'seq42' }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    }, at));

    const { delivery_id: d41 } = await db.write(sql => {
      getOrCreateStream(sql, 'dev_01J', at);
      return assignSequence(sql, 'dev_01J', 1, cmd41.command_id, at);
    });

    // ACK for 41 is lost (simulated by not calling ackDelivery)

    // Seq 42 is assigned and continues
    const { delivery_id: d42 } = await db.write(sql => assignSequence(sql, 'dev_01J', 1, cmd42.command_id, at + 1000));

    // 42 is acked
    await db.write(sql => ackDelivery(sql, d42, at + 2000));

    // last_resolved_seq stops at 0 (41 unresolved blocks 42)
    let stream = db.get<{ last_resolved_seq: number; last_assigned_seq: number }>(
      'SELECT last_resolved_seq, last_assigned_seq FROM bus_streams WHERE device_id=? AND gen=?',
      ['dev_01J', 1]
    );
    expect(stream?.last_assigned_seq).toBe(2);
    expect(stream?.last_resolved_seq).toBe(0);

    // Late receipt for 41 arrives
    await db.write(sql => ackDelivery(sql, d41, at + 3000));

    // Now both 41 and 42 are resolved
    const stream2 = db.get<{ last_resolved_seq: number }>(
      'SELECT last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=?',
      ['dev_01J', 1]
    );
    expect(stream2?.last_resolved_seq).toBe(2);
  } finally {
    cleanup();
  }
});

test('B3: Same op_key across generation change produces same command_id, re-delivered in new gen', async () => {
  const { db, cleanup } = setupDb();
  try {
    const cmd = await db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_cross_gen', 'hash_cross', {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'cross-gen' }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    }, at));

    // Assign in gen 1
    await db.write(sql => {
      getOrCreateStream(sql, 'dev_01J', at);
      assignSequence(sql, 'dev_01J', 1, cmd.command_id, at);
    });

    // Generation change
    const { new_gen, redelivered } = await db.write(sql => changeGeneration(sql, 'dev_01J', at + 1000));

    expect(new_gen).toBe(2);
    expect(redelivered).toBe(1);

    // Verify command re-delivered in gen 2
    const delivery_gen2 = db.get<{ command_id: string; stream_gen: number; stream_seq: number }>(
      'SELECT command_id, stream_gen, stream_seq FROM bus_deliveries WHERE device_id=? AND stream_gen=?',
      ['dev_01J', 2]
    );

    expect(delivery_gen2?.command_id).toBe(cmd.command_id);
    expect(delivery_gen2?.stream_gen).toBe(2);
    expect(delivery_gen2?.stream_seq).toBe(1);

    // Retry with same op_key returns same command_id
    const retry = await db.write(sql => issueCommand(sql, 'ten_01J', 'usr_alice', 'opk_cross_gen', 'hash_cross', {
      action: 'run.request',
      target_kind: 'edge_launch',
      target_json: JSON.stringify({ edge_id: 'dev_01J', agent: 'codex' }),
      space_id: 'spc_01J',
      workspace_id: null,
      cave_id: null,
      workflow_json: null,
      input_json: JSON.stringify({ instruction: 'cross-gen' }),
      reply_to_json: null,
      expires_at: '2026-12-10T00:00:00Z',
      retry_of: null
    }, at + 2000));

    expect(retry.command_id).toBe(cmd.command_id);
  } finally {
    cleanup();
  }
});

console.log('✓ Bus stream and cursor tests defined');
