import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueuedDatabase } from '../src/store';
import { issueCommand } from '../src/bus-commands';
import { getOrCreateStream, assignSequence, tombstoneDelivery, changeGeneration } from '../src/bus-streams';
import { hash, iso } from '../src/credentials';
import { wsSetup, until } from './routing-ws-fixture';
import { clock } from './routing-fixture';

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

test('B1 over the authenticated device WS: cumulative ACK 42, native receipt resolves only 41', async () => {
  const clean: (() => unknown)[] = [];
  try {
    const fixture = await wsSetup(clean);
    const { tenantId, userId } = fixture;
    const service = fixture.service();
    const db = fixture.live();
    const device = 'dev_lin';
    const binding = { session_id: 'ses_b1', instance_id: 'ins_b1', generation: 7 };
    await db.write(sql => {
      sql.run(`INSERT INTO spaces(id,name,owner_id,created_at) VALUES ('spc_b1','B1',?,?)`, [userId, iso(clock)]);
      sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at)
        VALUES (?,?,?,'codex','test',?)`, [binding.session_id, device, userId, iso(clock)]);
      getOrCreateStream(sql, device, clock);
      sql.run(`UPDATE bus_streams SET last_assigned_seq=40,acked_seq=40,last_resolved_seq=40 WHERE device_id=? AND gen=1`, [device]);
    });
    const issue = (seq: number) => db.write(sql => issueCommand(sql, tenantId, userId, `opk_b1_${seq}`, `hash_${seq}`, {
      action: 'run.request', target_kind: 'edge_launch', target_json: JSON.stringify({ edge_id: device, agent: 'codex' }),
      space_id: 'spc_b1', workspace_id: null, cave_id: null, workflow_json: null,
      input_json: JSON.stringify({ message_id: `msg_b1_${seq}` }), reply_to_json: null,
      expires_at: iso(clock + 60_000), retry_of: null,
    }, clock));
    const cursor = () => db.get<{ acked_seq: number; last_resolved_seq: number }>(
      'SELECT acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=? AND gen=1', [device]);
    const deliveries = () => db.all<{ stage: string; attempt_outcome: string }>(
      'SELECT stage,attempt_outcome FROM bus_deliveries WHERE device_id=? ORDER BY stream_seq', [device]);

    const edge = fixture.connect(device);
    expect((await edge.hello({ capabilities: ['bus_v1'] })).capabilities).toContain('bus_v1');
    const first = await issue(41);
    const d41 = await service.assignBusCommand(tenantId, device, first.command_id);
    const f41 = await edge.nextOf('bus_deliver');
    expect(f41.commands).toMatchObject([{ stream_seq: 41, command_id: first.command_id, target_delivery_id: d41.delivery_id }]);
    await service.bindBusExecution(tenantId, d41.delivery_id, binding);
    expect(cursor()).toEqual({ acked_seq: 40, last_resolved_seq: 40 });
    expect(await service.assignBusCommand(tenantId, device, first.command_id)).toEqual(d41);

    const second = await issue(42);
    const d42 = await service.assignBusCommand(tenantId, device, second.command_id);
    const f42 = await edge.nextOf('bus_deliver');
    expect(f42.commands).toMatchObject([{ stream_seq: 42, command_id: second.command_id, target_delivery_id: d42.delivery_id }]);
    const ack = (acked_seq: number, ids: string[]) => ({ type: 'bus_ack', stream: f42.stream, re: f42.id, acked_seq, ids,
      digest: hash(`${f42.stream.gen}\n${[...ids].sort().join('\n')}`) });
    const cumulative = ack(42, [d42.delivery_id]);
    edge.send({ ...cumulative, digest: '0'.repeat(64) });
    edge.send({ ...cumulative, stream: { ...f42.stream, device_id: 'dev_fix' } });
    edge.send({ ...cumulative, re: 'msg_stale' });
    edge.send(ack(40, [d42.delivery_id]));
    await until(() => deliveries()[1]?.stage === 'edge_received');
    expect(cursor()).toEqual({ acked_seq: 40, last_resolved_seq: 40 });
    expect(deliveries()[0]).toEqual({ stage: 'queued', attempt_outcome: 'none' });

    edge.send(cumulative);
    await until(() => cursor()?.acked_seq === 42);
    expect(cursor()).toEqual({ acked_seq: 42, last_resolved_seq: 40 });
    expect(deliveries()).toEqual(Array(2).fill({ stage: 'edge_received', attempt_outcome: 'none' }));

    const receipt = { type: 'bus_receipt', id: 'msg_receipt', command_id: first.command_id,
      stage: 'session_received', source: 'hook', ...binding, evidence: { kind: 'message_received', message_id: 'msg_b1_41' } };
    expect(await edge.call({ ...receipt, generation: 8 })).toMatchObject({ ok: false });
    expect(await edge.call({ ...receipt, source: 'device' })).toMatchObject({ ok: false });
    expect(cursor()).toEqual({ acked_seq: 42, last_resolved_seq: 40 });
    expect(await edge.call(receipt)).toMatchObject({ ok: true });
    edge.send(cumulative);
    expect(await edge.call(receipt)).toMatchObject({ ok: true });
    expect(cursor()).toEqual({ acked_seq: 42, last_resolved_seq: 41 });
    expect(deliveries()).toEqual([{ stage: 'session_received', attempt_outcome: 'ok' }, { stage: 'edge_received', attempt_outcome: 'none' }]);
    expect(db.all('SELECT target_delivery_id FROM bus_receipts')).toEqual([{ target_delivery_id: d41.delivery_id }]);
  } finally {
    for (const dispose of clean.reverse()) await dispose();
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
