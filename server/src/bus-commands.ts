import { ulid } from 'ulid';
import { iso } from './credentials';
import type { Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;

/**
 * C-Si-Bus command issuance and reservation (csi-bus-v0 §2.1, §2.2).
 *
 * Server signs command_id for cross-device paths. The (tenant_id, sender_id,
 * op_key) → command_id mapping is atomic and durable; retrying the same op_key
 * returns the first command_id. Reservations use command_id as the unique key,
 * stored in idempotency with a command_id index.
 */

export type CommandMapping = {
  command_id: string;
  op_key: string;
  content_hash: string;
  created_at: string;
};

export type CommandReservation = {
  command_id: string;
  device_id: string;
  native_session_id: string;
  model_id: string;
  lease_id: string;
  reserved_milli: number;
  nonce: string;
  state: 'held' | 'cancelled' | 'lapsed';
};

/**
 * Issue a command_id for the given (tenant_id, sender_id, op_key) triple.
 * Returns existing command_id if op_key was seen before. Throws 'conflict'
 * with reason 'duplicate_content' if same op_key but different content_hash.
 */
export function issueCommand(
  sql: Transaction,
  tenant_id: string,
  sender_id: string,
  op_key: string,
  content_hash: string,
  command: {
    action: string;
    target_kind: string;
    target_json: string;
    space_id: string;
    workspace_id: string | null;
    cave_id: string | null;
    workflow_json: string | null;
    input_json: string;
    reply_to_json: string | null;
    expires_at: string;
    retry_of: string | null;
  },
  at: number
): CommandMapping {
  const existing = sql.get<{ id: string; content_hash: string; created_at: string }>(
    'SELECT id, content_hash, created_at FROM bus_commands WHERE tenant_id=? AND sender_id=? AND op_key=?',
    [tenant_id, sender_id, op_key]
  );

  if (existing) {
    if (existing.content_hash !== content_hash) {
      throw new Error(JSON.stringify({
        code: 'conflict',
        message: '同一 op_key 的内容不同',
        detail: { reason: 'duplicate_content' }
      }));
    }
    return { command_id: existing.id, op_key, content_hash, created_at: existing.created_at };
  }

  const command_id = 'cmd_' + ulid(at);
  const created_at = iso(at);

  sql.run(`INSERT INTO bus_commands(
    id, tenant_id, sender_id, op_key, content_hash,
    action, target_kind, target_json, space_id, workspace_id, cave_id,
    workflow_json, input_json, reply_to_json, reservation_id, expires_at, retry_of, created_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)`, [
    command_id, tenant_id, sender_id, op_key, content_hash,
    command.action, command.target_kind, command.target_json,
    command.space_id, command.workspace_id, command.cave_id,
    command.workflow_json, command.input_json, command.reply_to_json,
    command.expires_at, command.retry_of, created_at
  ]);

  return { command_id, op_key, content_hash, created_at };
}

/**
 * Reserve budget for a command. Uses command_id as the unique key, stored in
 * idempotency table with scope 'bus.reserve'. Idempotent: retrying returns the
 * same reservation_id.
 */
export function reserveCommand(
  sql: Transaction,
  command_id: string,
  reservation: Omit<CommandReservation, 'command_id'>,
  at: number
): string {
  const existing = sql.get<{ key: string }>(`
    SELECT key FROM idempotency
    WHERE scope='bus.reserve' AND json_extract(payload_json, '$.command_id')=?
  `, [command_id]);
  const mapped = sql.get<{ reservation_id: string | null }>(
    'SELECT reservation_id FROM bus_commands WHERE id=?', [command_id]);
  if (!mapped) throw new Error(JSON.stringify({ code: 'not_found', message: '命令不存在' }));
  // The command retains its original reservation identity after ledger cleanup.
  if (!existing && mapped.reservation_id) return mapped.reservation_id;
  const reservation_id = existing?.key ?? ('rsv_' + ulid(at));

  if (!existing) {
    const payload: CommandReservation = { ...reservation, command_id };
    sql.run(`INSERT INTO idempotency(scope,key,fingerprint,status,payload_json,nonce,credential,expires_at)
      VALUES('bus.reserve',?,?,200,?,NULL,NULL,?)`,
      [reservation_id, payload.state, JSON.stringify(payload), iso(at + 30 * 24 * 3600_000)]
    );
  }

  // Reconcile the mapping even when the original reservation already exists.
  sql.run('UPDATE bus_commands SET reservation_id=? WHERE id=? AND reservation_id IS NOT ?',
    [reservation_id, command_id, reservation_id]);
  return reservation_id;
}

/**
 * Read reservation by command_id. Returns null if not found or expired.
 */
export function readCommandReservation(sql: Reader, command_id: string, at: string): CommandReservation | null {
  const row = sql.get<{ payload_json: string }>(`
    SELECT payload_json FROM idempotency
    WHERE scope='bus.reserve' AND json_extract(payload_json,'$.command_id')=? AND expires_at>?
  `, [command_id, at]);
  return row ? JSON.parse(row.payload_json) as CommandReservation : null;
}

/**
 * Recovery window 1: Mapping exists, reservation missing.
 * Create reservation along the original command_id, then continue.
 */
export function recoverMissingReservation(
  sql: Transaction,
  command_id: string,
  reservation: Omit<CommandReservation, 'command_id'>,
  at: number
): string {
  // Check if mapping exists
  const command = sql.get<{ id: string }>('SELECT id FROM bus_commands WHERE id=?', [command_id]);
  if (!command) {
    throw new Error(JSON.stringify({ code: 'not_found', message: '命令不存在' }));
  }

  // Create reservation for the existing command
  return reserveCommand(sql, command_id, reservation, at);
}

/**
 * Recovery window 2: Reservation exists, host not started.
 * Find original reservation: if valid, continue launch; if lapsed, mark failed.
 */
export function recoverUnstartedCommand(
  sql: Reader,
  command_id: string,
  at: string | number
): { status: 'can_launch' | 'lapsed'; reservation?: CommandReservation; reservation_id?: string; reason?: 'reservation_lapsed' } {
  const timestamp = typeof at === 'number' ? iso(at) : at;
  const row = sql.get<{ key: string; payload_json: string; expires_at: string }>(`
    SELECT key, payload_json, expires_at FROM idempotency
    WHERE scope='bus.reserve' AND json_extract(payload_json,'$.command_id')=?
  `, [command_id]);
  if (!row) {
    const mapped = sql.get<{ reservation_id: string | null }>(
      'SELECT reservation_id FROM bus_commands WHERE id=?', [command_id]);
    return { status: 'lapsed', reason: 'reservation_lapsed',
      ...(mapped?.reservation_id && { reservation_id: mapped.reservation_id }) };
  }

  const reservation = JSON.parse(row.payload_json) as CommandReservation;
  if (row.expires_at <= timestamp || reservation.state === 'lapsed' || reservation.state === 'cancelled') {
    return { status: 'lapsed', reservation, reservation_id: row.key, reason: 'reservation_lapsed' };
  }
  return { status: 'can_launch', reservation, reservation_id: row.key };
}

/**
 * Recovery window 3: Host started, receipt not saved.
 * Query instance by (command_id, generation); if found, report starting/running.
 */
export function recoverStartedCommand(
  sql: Reader,
  command_id: string,
  generation: number
): { status: 'starting' | 'running' | 'uncertain' } {
  const result = sql.get<{ status: 'starting' | 'running' }>(`
    SELECT r.status FROM bus_instance_recoveries r JOIN bus_deliveries d ON d.id=r.delivery_id
    WHERE d.command_id=? AND r.generation=? AND r.status IN ('starting','running')
      AND d.stage IN ('queued','edge_received')
      AND NOT EXISTS (SELECT 1 FROM bus_deliveries newer WHERE newer.device_id=d.device_id
        AND newer.command_id=d.command_id AND (newer.stream_gen,newer.stream_seq)>(d.stream_gen,d.stream_seq))
    ORDER BY r.updated_at DESC, r.delivery_id LIMIT 1`, [command_id, generation]);
  return result ?? { status: 'uncertain' };
}
