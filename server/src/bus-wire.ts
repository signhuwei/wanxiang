import { ulid } from 'ulid';
import { ApiError, invalid } from './api';
import { ackDelivery, advanceResolvedSeq, tombstoneDelivery, type Delivery, type StreamCursor } from './bus-streams';
import { hash, iso } from './credentials';
import type { QueuedDatabase, Transaction } from './store';

export const BUS_V1 = 'bus_v1';
const batchSize = 32;
const maxAckIds = 256;
const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const nativeSources = new Set(['hook', 'native_record', 'host_ack']);

type DeliveryRow = Delivery & {
  sent_at: string | null;
  cancel_reason: string | null;
  cancel_outcome: string | null;
};
type CommandRow = {
  command_id: string; op_key: string; action: string; space_id: string; workspace_id: string | null;
  cave_id: string | null; target_kind: string; target_json: string; input_json: string; reply_to_json: string | null;
  workflow_json: string | null; expires_at: string; retry_of: string | null; created_at: string;
};
type Scope = { tenant: string; device: string; user: string };
type Binding = { session_id: string; generation: number; instance_id: string };

const currentStream = (db: Pick<Transaction, 'get'>, device: string) => db.get<StreamCursor>(
  'SELECT * FROM bus_streams WHERE device_id=? ORDER BY gen DESC LIMIT 1', [device]);

/** Called by the trusted launch/session lifecycle, independently of any receipt on the wire. */
export function bindBusExecution(sql: Transaction, tenant: string, deliveryId: string, binding: Binding): void {
  const { session_id, generation, instance_id } = binding;
  if (!isId(session_id) || !isSeq(generation) || generation < 1 || !isId(instance_id)) invalid('execution_binding');
  const row = sql.get<{ session_id: string | null; generation: number | null; instance_id: string | null }>(`
    SELECT d.execution_session_id AS session_id,d.execution_generation AS generation,d.execution_instance_id AS instance_id
    FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id JOIN devices dev ON dev.id=d.device_id
    JOIN agent_sessions s ON s.id=? AND s.device_id=d.device_id AND s.user_id=dev.user_id
    WHERE d.id=? AND c.tenant_id=? AND (c.workspace_id IS NULL OR s.workspace_id=c.workspace_id)`,
  [session_id, deliveryId, tenant]);
  if (!row) throw new ApiError('not_found');
  if (row.session_id === session_id && row.generation === generation && row.instance_id === instance_id) return;
  if (row.session_id !== null || sql.get(`SELECT 1 FROM bus_deliveries other JOIN bus_deliveries d ON d.id=?
    WHERE other.command_id=d.command_id AND other.device_id=d.device_id
      AND other.execution_session_id=? AND other.execution_generation=?`, [deliveryId, session_id, generation])) {
    throw new ApiError('conflict', { reason: 'target_mismatch' });
  }
  sql.run(`UPDATE bus_deliveries SET execution_session_id=?,execution_generation=?,execution_instance_id=? WHERE id=?`,
    [session_id, generation, instance_id, deliveryId]);
}

export function requestBusWithdrawal(sql: Transaction, tenant: string, device: string, command: string, reason: string, at: number) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 128) invalid('reason');
  const delivery = sql.get<DeliveryRow>(`SELECT d.* FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id
    WHERE c.tenant_id=? AND d.device_id=? AND d.command_id=? AND d.stream_gen=(SELECT MAX(gen) FROM bus_streams WHERE device_id=?)
    ORDER BY d.stream_seq DESC LIMIT 1`, [tenant, device, command, device]);
  if (!delivery) throw new ApiError('not_found');
  if (delivery.stage !== 'queued' && delivery.stage !== 'edge_received' || delivery.cancel_reason !== null) return;
  if (!delivery.sent_at && delivery.stage === 'queued' && delivery.attempt_outcome === 'none') {
    tombstoneDelivery(sql, delivery.id, 'cancelled', at);
    return;
  }
  sql.run('UPDATE bus_deliveries SET cancel_reason=?,updated_at=? WHERE id=?', [reason, iso(at), delivery.id]);
}

function envelope(row: CommandRow) {
  const { command_id, op_key, action, space_id, workspace_id, cave_id, expires_at, retry_of, created_at } = row;
  return { version: 1, command_id, op_key, action, space_id, workspace_id, cave_id, expires_at, retry_of, created_at,
    target: { ...JSON.parse(row.target_json), kind: row.target_kind }, input: JSON.parse(row.input_json),
    reply_to: row.reply_to_json === null ? null : JSON.parse(row.reply_to_json),
    workflow: row.workflow_json === null ? null : JSON.parse(row.workflow_json) };
}

function receiveAck(sql: Transaction, scope: Scope, gen: number, cursor: number, ids: string[], at: number) {
  const { device, tenant } = scope;
  const stream = currentStream(sql, device);
  if (!stream || gen !== stream.gen || cursor > stream.last_assigned_seq) return false;
  const stamp = iso(at);
  const byId = ids.length ? sql.all<{ id: string }>(`SELECT d.id FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id
    WHERE c.tenant_id=? AND d.device_id=? AND d.stream_gen=? AND d.sent_at IS NOT NULL AND d.id IN (${ids.map(() => '?').join(',')})`,
  [tenant, device, gen, ...ids]) : [];
  if (byId.length !== ids.length) return false;
  const contiguous = sql.get<{ n: number }>(`SELECT count(*) n FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id
    WHERE c.tenant_id=? AND d.device_id=? AND d.stream_gen=? AND d.stream_seq>? AND d.stream_seq<=? AND d.sent_at IS NOT NULL`,
  [tenant, device, gen, stream.acked_seq, cursor])!.n;
  if (cursor > stream.acked_seq && contiguous !== cursor - stream.acked_seq) return false;

  if (cursor > stream.acked_seq) {
    sql.run(`UPDATE bus_deliveries SET acked_at=COALESCE(acked_at,?),
      evidence_source=CASE WHEN stage='queued' THEN 'device' ELSE evidence_source END,
      updated_at=CASE WHEN stage='queued' THEN ? ELSE updated_at END,
      stage=CASE WHEN stage='queued' THEN 'edge_received' ELSE stage END
      WHERE device_id=? AND stream_gen=? AND stream_seq>? AND stream_seq<=?`, [stamp, stamp, device, gen, stream.acked_seq, cursor]);
    sql.run('UPDATE bus_streams SET acked_seq=?,updated_at=? WHERE device_id=? AND gen=?', [cursor, stamp, device, gen]);
  }
  for (const { id } of byId) {
    ackDelivery(sql, id, at);
    sql.run('UPDATE bus_deliveries SET acked_at=? WHERE id=? AND acked_at IS NULL', [stamp, id]);
  }
  return true;
}

function receiveReceipt(sql: Transaction, scope: Scope, msg: Record<string, unknown>, at: number) {
  const { command_id, stage, source, session_id, generation, instance_id } = msg;
  const evidence = record(msg.evidence);
  if (!isId(command_id) || stage !== 'session_received' || typeof source !== 'string' || !nativeSources.has(source)
    || !isId(session_id) || !isSeq(generation) || generation < 1 || !isId(instance_id) || !evidence
    || typeof evidence.kind !== 'string' || !evidence.kind || (evidence.source !== undefined && evidence.source !== source)
    || (evidence.kind === 'native_turn' && source !== 'native_record')) return false;
  const payload = record(evidence.payload) ?? evidence;
  const delivery = sql.get<{ id: string; stream_gen: number; input_json: string; target_kind: string; target_json: string }>(`
    SELECT d.id,d.stream_gen,c.input_json,c.target_kind,c.target_json
    FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id
    JOIN agent_sessions s ON s.id=d.execution_session_id AND s.device_id=d.device_id AND s.user_id=?
    WHERE c.tenant_id=? AND d.device_id=? AND d.command_id=? AND d.sent_at IS NOT NULL
      AND d.execution_session_id=? AND d.execution_generation=? AND d.execution_instance_id=?`,
  [scope.user, scope.tenant, scope.device, command_id, session_id, generation, instance_id]);
  if (!delivery) return false;
  for (const [key, expected] of Object.entries({ command_id, session_id, generation, instance_id })) {
    if (payload[key] !== undefined && payload[key] !== expected) return false;
  }
  const messageId: unknown = JSON.parse(delivery.input_json)?.message_id;
  if (typeof messageId === 'string' && payload.message_id !== messageId) return false;
  const nativeSessionId: unknown = JSON.parse(delivery.target_json)?.native_session_id;
  if (delivery.target_kind === 'native_session' && typeof nativeSessionId === 'string' && payload.native_session_id !== nativeSessionId) return false;
  const evidenceJson = JSON.stringify(evidence);
  if (evidenceJson.length > 16_384) return false;
  const stamp = iso(at);
  const inserted = sql.run(`INSERT INTO bus_receipts(id,target_delivery_id,stage,source,evidence_json,evidence_hash,at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(target_delivery_id,stage,evidence_hash) DO NOTHING`,
  ['rct_' + ulid(at), delivery.id, stage, source, evidenceJson, hash(JSON.stringify([source, evidence])), stamp]);
  if (inserted.changes) {
    sql.run(`UPDATE bus_deliveries SET stage='session_received',attempt_outcome='ok',evidence_source=?,
      uncertain_reason=NULL,last_evidence_json=?,updated_at=? WHERE id=?`, [source, evidenceJson, stamp, delivery.id]);
    advanceResolvedSeq(sql, scope.device, delivery.stream_gen, at);
  }
  return true;
}

function receiveCancellation(sql: Transaction, scope: Scope, deliveryId: string, gen: number, outcome: string, at: number) {
  const delivery = sql.get<DeliveryRow>(`SELECT d.* FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id
    WHERE d.id=? AND c.tenant_id=? AND d.device_id=? AND d.stream_gen=? AND d.cancel_reason IS NOT NULL`,
  [deliveryId, scope.tenant, scope.device, gen]);
  if (!delivery || gen !== currentStream(sql, scope.device)?.gen) return false;
  if (delivery.cancel_outcome !== null) return delivery.cancel_outcome === outcome;
  const stamp = iso(at);
  sql.run('UPDATE bus_deliveries SET cancel_outcome=?,updated_at=? WHERE id=?', [outcome, stamp, delivery.id]);
  if (delivery.stage !== 'queued' && delivery.stage !== 'edge_received') return true;
  if (outcome === 'cancelled') {
    sql.run(`UPDATE bus_deliveries SET stage='cancelled',uncertain_reason=NULL WHERE id=?`, [delivery.id]);
    advanceResolvedSeq(sql, scope.device, gen, at);
  } else if (outcome === 'unknown') {
    sql.run(`UPDATE bus_deliveries SET attempt_outcome='uncertain',uncertain_reason='cancel_unknown' WHERE id=?`, [delivery.id]);
  }
  return true;
}

export function busWireSession(opts: Scope & {
  db: () => QueuedDatabase; now: () => number; authorized: () => boolean; send: (msg: Record<string, unknown>) => void;
}) {
  const { tenant, device } = opts;
  const frames = new Map<string, number>();
  const withdrawals = new Map<string, { id: string; gen: number }>();
  const sent = new Set<string>();
  let pumping = false;
  let requested = false;

  async function pump(retry = false) {
    if (retry) sent.clear();
    requested = true;
    if (pumping || !opts.authorized()) return;
    pumping = true;
    try {
      while (requested && opts.authorized()) {
        requested = false;
        const prepared = await opts.db().write(sql => {
          if (!opts.authorized()) return;
          const stream = currentStream(sql, device);
          if (!stream) return;
          const at = opts.now();
          const stamp = iso(at);
          const cancels = sql.all<{ id: string; command_id: string; cancel_reason: string }>(`SELECT d.id,d.command_id,d.cancel_reason
            FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id WHERE c.tenant_id=? AND d.device_id=?
              AND d.stream_gen=? AND d.cancel_reason IS NOT NULL AND d.cancel_outcome IS NULL
              AND d.stage IN ('queued','edge_received') ORDER BY d.stream_seq`, [tenant, device, stream.gen]);
          const rows = sql.all<CommandRow & DeliveryRow>(`SELECT c.*,d.* FROM bus_deliveries d JOIN bus_commands c ON c.id=d.command_id
            WHERE c.tenant_id=? AND d.device_id=? AND d.stream_gen=? AND d.acked_at IS NULL AND (
              (d.stage IN ('skipped','cancelled') AND d.skip_reason IS NOT NULL) OR
              (d.stage IN ('queued','edge_received') AND d.attempt_outcome='none' AND d.cancel_reason IS NULL
                AND (d.sent_at IS NULL OR c.expires_at>?) AND NOT EXISTS (
                  SELECT 1 FROM bus_instance_recoveries r WHERE r.delivery_id=d.id)))
            ORDER BY d.stream_seq`, [tenant, device, stream.gen, stamp]);
          const commands = [];
          for (const row of rows) {
            if (sent.has(row.id)) continue;
            const expired = row.stage === 'queued' && row.sent_at === null && row.expires_at <= stamp;
            if (expired) tombstoneDelivery(sql, row.id, 'expired', at);
            const tombstone = expired || row.stage === 'skipped' || row.stage === 'cancelled';
            commands.push({ command_id: row.command_id, target_delivery_id: row.id, stream_seq: row.stream_seq,
              ...(tombstone ? { tombstone: true } : { command: envelope(row) }) });
            sql.run('UPDATE bus_deliveries SET sent_at=? WHERE id=? AND sent_at IS NULL', [stamp, row.id]);
            if (commands.length === batchSize) break;
          }
          return { gen: stream.gen, cancels, commands };
        });
        if (!prepared || !opts.authorized()) return;
        const { gen, commands, cancels } = prepared;
        for (const row of cancels) {
          const prior = withdrawals.get(row.command_id);
          // §15 has no cancellation reply id. Never reuse a command's slot for another delivery on the same socket.
          if (prior && (prior.id !== row.id || !retry)) continue;
          withdrawals.set(row.command_id, { id: row.id, gen });
          opts.send({ type: 'bus_cancel', command_id: row.command_id, reason: row.cancel_reason });
        }
        if (commands.length) {
          const id = 'msg_' + ulid();
          frames.set(id, gen);
          if (frames.size > maxAckIds) frames.delete(frames.keys().next().value!);
          for (const command of commands) sent.add(command.target_delivery_id);
          opts.send({ type: 'bus_deliver', id, stream: { device_id: device, gen }, commands });
          if (commands.length === batchSize) requested = true;
        }
      }
    } finally { pumping = false; }
  }

  async function receive(msg: Record<string, unknown>) {
    if (!opts.authorized()) return;
    if (msg.type === 'bus_ack') {
      const stream = record(msg.stream);
      const gen = stream?.gen;
      const { re, acked_seq: cursor, digest } = msg;
      const ids = msg.ids === undefined ? [] : msg.ids;
      if (!isId(re) || !isSeq(gen) || frames.get(re) !== gen || stream?.device_id !== device) return;
      const valid = isSeq(cursor) && Array.isArray(ids) && ids.length <= maxAckIds &&
        ids.every(id => isId(id) && id.startsWith('tdl_')) && new Set(ids).size === ids.length &&
        digest === hash(`${gen}\n${[...ids].sort().join('\n')}`);
      if (valid) await opts.db().write(sql => opts.authorized() && receiveAck(sql, opts, gen, cursor, ids, opts.now()));
      // The heartbeat retries outstanding unacknowledged deliveries, including bad digests.
      return;
    }
    if (msg.type === 'bus_receipt') {
      return opts.db().write(sql => opts.authorized() && receiveReceipt(sql, opts, msg, opts.now()));
    }
    if (msg.type === 'bus_cancel_result') {
      const { command_id, outcome } = msg;
      if (!isId(command_id) || (outcome !== 'cancelled' && outcome !== 'already_started' && outcome !== 'unknown')) return false;
      const pending = withdrawals.get(command_id);
      if (!pending) return false;
      return opts.db().write(sql => opts.authorized() && receiveCancellation(sql, opts, pending.id, pending.gen, outcome, opts.now()));
    }
  }

  return { pump, receive };
}
