import { iso } from './credentials';
import type { Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;

/**
 * C-Si-Bus delivery streams and cursors (csi-bus-v0 §6).
 *
 * Each (device_id, gen) defines a stream. last_assigned_seq is the highest
 * sequence number allocated; last_resolved_seq is the highest consecutive
 * number whose queue obligation has ended (acked or tombstoned). They advance
 * independently: unresolved seq 41 does not block seq 42 assignment.
 */

export type StreamCursor = {
  device_id: string;
  gen: number;
  last_assigned_seq: number;
  last_resolved_seq: number;
  updated_at: string;
};

export type Delivery = {
  id: string;
  command_id: string;
  device_id: string;
  stream_gen: number;
  stream_seq: number;
  stage: 'queued' | 'edge_received' | 'session_received' | 'failed' | 'expired' | 'cancelled' | 'skipped';
  attempt_outcome: 'none' | 'ok' | 'uncertain' | 'failed';
  evidence_source: 'hook' | 'native_record' | 'host_ack' | 'device' | null;
  uncertain_reason: string | null;
  skip_reason: string | null;
  last_evidence_json: string | null;
  updated_at: string;
};

/**
 * Initialize or get current stream for device. Creates stream with gen=1 if
 * not exists.
 */
export function getOrCreateStream(sql: Transaction, device_id: string, at: number): StreamCursor {
  const existing = sql.get<StreamCursor>(
    'SELECT * FROM bus_streams WHERE device_id=? ORDER BY gen DESC LIMIT 1',
    [device_id]
  );

  if (existing) {
    return existing;
  }

  const stamp = iso(at);
  sql.run(
    'INSERT INTO bus_streams(device_id, gen, last_assigned_seq, last_resolved_seq, updated_at) VALUES (?,?,?,?,?)',
    [device_id, 1, 0, 0, stamp]
  );

  return { device_id, gen: 1, last_assigned_seq: 0, last_resolved_seq: 0, updated_at: stamp };
}

/**
 * Assign next sequence number for a command delivery. Updates last_assigned_seq.
 */
export function assignSequence(
  sql: Transaction,
  device_id: string,
  gen: number,
  command_id: string,
  at: number
): { delivery_id: string; stream_seq: number } {
  const stream = sql.get<StreamCursor>(
    'SELECT * FROM bus_streams WHERE device_id=? AND gen=?',
    [device_id, gen]
  );

  if (!stream) {
    throw new Error(JSON.stringify({ code: 'not_found', message: '流不存在' }));
  }

  const stream_seq = stream.last_assigned_seq + 1;
  const delivery_id = `tdl_${device_id.slice(4, 10)}_${gen}_${stream_seq}`;
  const stamp = iso(at);

  sql.run(
    `INSERT INTO bus_deliveries(id, command_id, device_id, stream_gen, stream_seq, stage, updated_at)
     VALUES (?,?,?,?,?,?,?)`,
    [delivery_id, command_id, device_id, gen, stream_seq, 'queued', stamp]
  );

  sql.run(
    'UPDATE bus_streams SET last_assigned_seq=?, updated_at=? WHERE device_id=? AND gen=?',
    [stream_seq, stamp, device_id, gen]
  );

  return { delivery_id, stream_seq };
}

/**
 * Mark delivery as skipped or cancelled (tombstone). Can only tombstone
 * deliveries that were never attempted (stage=queued, attempt_outcome=none).
 */
export function tombstoneDelivery(
  sql: Transaction,
  delivery_id: string,
  reason: 'expired' | 'cancelled',
  at: number
): void {
  const delivery = sql.get<{ stage: string; attempt_outcome: string; stream_seq: number; device_id: string; stream_gen: number }>(
    'SELECT stage, attempt_outcome, stream_seq, device_id, stream_gen FROM bus_deliveries WHERE id=?',
    [delivery_id]
  );

  if (!delivery) {
    throw new Error(JSON.stringify({ code: 'not_found', message: '投递记录不存在' }));
  }

  if (delivery.stage !== 'queued' || delivery.attempt_outcome !== 'none') {
    throw new Error(JSON.stringify({
      code: 'conflict',
      message: '已尝试投送的记录不能跳过',
      detail: { stage: delivery.stage, attempt_outcome: delivery.attempt_outcome }
    }));
  }

  const new_stage = reason === 'expired' ? 'skipped' : 'cancelled';
  const stamp = iso(at);

  sql.run(
    'UPDATE bus_deliveries SET stage=?, skip_reason=?, updated_at=? WHERE id=?',
    [new_stage, reason, stamp, delivery_id]
  );

  // Try to advance last_resolved_seq
  advanceResolvedSeq(sql, delivery.device_id, delivery.stream_gen, at);
}

/**
 * Advance last_resolved_seq to the highest consecutive sequence where all
 * preceding sequences are resolved (stage in {skipped, cancelled, session_received}
 * or attempt_outcome != none).
 */
export function advanceResolvedSeq(
  sql: Transaction,
  device_id: string,
  gen: number,
  at: number
): number {
  const stream = sql.get<StreamCursor>(
    'SELECT * FROM bus_streams WHERE device_id=? AND gen=?',
    [device_id, gen]
  );

  if (!stream) {
    return 0;
  }

  // Find the highest consecutive resolved seq
  let next_seq = stream.last_resolved_seq + 1;
  let advanced = false;

  while (next_seq <= stream.last_assigned_seq) {
    const delivery = sql.get<{ stage: string; attempt_outcome: string }>(
      `SELECT stage, attempt_outcome FROM bus_deliveries
       WHERE device_id=? AND stream_gen=? AND stream_seq=?`,
      [device_id, gen, next_seq]
    );

    if (!delivery) break;

    // Resolved conditions: tombstoned, or has evidence
    const is_tombstoned = delivery.stage === 'skipped' || delivery.stage === 'cancelled';
    const has_evidence = delivery.attempt_outcome !== 'none';

    if (!is_tombstoned && !has_evidence) {
      break;
    }

    next_seq++;
    advanced = true;
  }

  if (advanced) {
    const new_resolved = next_seq - 1;
    const stamp = iso(at);
    sql.run(
      'UPDATE bus_streams SET last_resolved_seq=?, updated_at=? WHERE device_id=? AND gen=?',
      [new_resolved, stamp, device_id, gen]
    );
    return new_resolved;
  }

  return stream.last_resolved_seq;
}

/**
 * Acknowledge delivery from edge. Updates stage to edge_received and attempt_outcome to ok.
 */
export function ackDelivery(
  sql: Transaction,
  delivery_id: string,
  at: number
): void {
  const delivery = sql.get<{ device_id: string; stream_gen: number }>(
    'SELECT device_id, stream_gen FROM bus_deliveries WHERE id=?',
    [delivery_id]
  );

  if (!delivery) {
    throw new Error(JSON.stringify({ code: 'not_found', message: '投递记录不存在' }));
  }

  const stamp = iso(at);
  sql.run(
    `UPDATE bus_deliveries SET stage=?, attempt_outcome=?, evidence_source=?, updated_at=?
     WHERE id=?`,
    ['edge_received', 'ok', 'device', stamp, delivery_id]
  );

  advanceResolvedSeq(sql, delivery.device_id, delivery.stream_gen, at);
}

/**
 * Handle generation change. Creates new generation stream and re-delivers
 * unresolved commands from old generation with same command_id.
 */
export function changeGeneration(
  sql: Transaction,
  device_id: string,
  at: number
): { new_gen: number; redelivered: number } {
  const current = sql.get<StreamCursor>(
    'SELECT * FROM bus_streams WHERE device_id=? ORDER BY gen DESC LIMIT 1',
    [device_id]
  );

  const new_gen = current ? current.gen + 1 : 1;
  const stamp = iso(at);

  sql.run(
    'INSERT INTO bus_streams(device_id, gen, last_assigned_seq, last_resolved_seq, updated_at) VALUES (?,?,?,?,?)',
    [device_id, new_gen, 0, 0, stamp]
  );

  if (!current) {
    return { new_gen, redelivered: 0 };
  }

  // Find unresolved commands from old generation
  const unresolved = sql.all<{ command_id: string }>(
    `SELECT DISTINCT command_id FROM bus_deliveries
     WHERE device_id=? AND stream_gen=? AND stream_seq > ?`,
    [device_id, current.gen, current.last_resolved_seq]
  );

  let redelivered = 0;
  for (const { command_id } of unresolved) {
    assignSequence(sql, device_id, new_gen, command_id, at);
    redelivered++;
  }

  return { new_gen, redelivered };
}
