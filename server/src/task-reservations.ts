import { iso } from './credentials';
import type { Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;

/**
 * A task reservation is the idempotency key for one paid request
 * (contracts/work-item.md §6: `task_request_holds` and
 * `task_unstarted_requests` fold into the lease reservation and the
 * idempotency key).
 *
 * The lease's `commerce_model_allocations` row is the hard budget; this row
 * only records how much of it an unsent request has claimed, so a cancelled
 * request releases exactly its own share. Usage stays the single settled
 * ledger — nothing here is charged.
 */
export type Reservation = {
  delegation_id: string; device_id: string; native_session_id: string;
  model_id: string; lease_id: string; reserved_milli: number;
  nonce: string; state: 'held' | 'cancelled';
};

export type ReservationAmounts = { used_milli: number; reserved_milli: number };

const ttlMs = 30 * 24 * 3600_000;

export const reservationScope = (device: string) => 'task.reserve:' + device;

export function readReservation(sql: Reader, device: string, request: string, at: string): Reservation | null {
  const row = sql.get<{ payload_json: string }>(`SELECT payload_json FROM idempotency
    WHERE scope=? AND key=? AND expires_at>?`, [reservationScope(device), request, at]);
  return row ? JSON.parse(row.payload_json) as Reservation : null;
}

export function writeReservation(sql: Transaction, device: string, request: string, value: Reservation, at: number) {
  const stamp = iso(at);
  sql.run('DELETE FROM idempotency WHERE expires_at <= ?', [stamp]);
  sql.run(`INSERT INTO idempotency(scope,key,fingerprint,status,payload_json,nonce,credential,expires_at)
    VALUES(?,?,?,200,?,NULL,NULL,?)
    ON CONFLICT(scope,key) DO UPDATE SET payload_json=excluded.payload_json,expires_at=excluded.expires_at`,
    [reservationScope(device), request, value.state, JSON.stringify(value), iso(at + ttlMs)]);
}

/**
 * Settled usage plus reservations still in flight for one delegation. A
 * reservation stops counting when a complete usage receipt names its request;
 * an incomplete or unrelated receipt keeps it held, exactly like the old
 * settle trigger. Cancelled reservations never count.
 */
export function reservationAmounts(sql: Reader, grant: { id: string; device_id: string | null; native_session_id: string | null }): ReservationAmounts {
  if (!grant.device_id || !grant.native_session_id) return { used_milli: 0, reserved_milli: 0 };
  const used = sql.get<{ n: number }>(`SELECT coalesce(sum(cost_milli),0) AS n FROM usage
    WHERE device_id=? AND session_id=? AND complete=1`, [grant.device_id, grant.native_session_id])!.n;
  const reserved = sql.get<{ n: number }>(`SELECT coalesce(sum(json_extract(payload_json,'$.reserved_milli')),0) AS n
    FROM idempotency WHERE scope=? AND json_extract(payload_json,'$.delegation_id')=?
      AND json_extract(payload_json,'$.state')='held'
      AND NOT EXISTS (SELECT 1 FROM usage u WHERE u.device_id=? AND u.request_id=idempotency.key AND u.complete=1)`,
    [reservationScope(grant.device_id), grant.id, grant.device_id])!.n;
  return { used_milli: used, reserved_milli: reserved };
}

/** Reservations in flight against one lease/model allocation. */
export function leaseInFlight(sql: Reader, lease: string, model: string): number {
  return sql.get<{ n: number }>(`SELECT coalesce(sum(json_extract(payload_json,'$.reserved_milli')),0) AS n
    FROM idempotency WHERE json_extract(payload_json,'$.lease_id')=? AND json_extract(payload_json,'$.model_id')=?
      AND json_extract(payload_json,'$.state')='held'
      AND NOT EXISTS (SELECT 1 FROM usage u WHERE u.device_id=json_extract(idempotency.payload_json,'$.device_id')
        AND u.request_id=idempotency.key AND u.complete=1)`, [lease, model])!.n;
}

/**
 * What the lease still allows for this model. Null means the lease predates
 * per-model allocations (or was issued without a commerce plan), so only the
 * lease's own budget applies; settlement enforces that.
 */
export function leaseRemaining(sql: Reader, lease: string, model: string): number | null {
  const row = sql.get<{ reserved: number; used: number }>(
    'SELECT reserved,used FROM commerce_model_allocations WHERE lease_id=? AND model_id=?', [lease, model]);
  return row ? row.reserved - row.used - leaseInFlight(sql, lease, model) : null;
}

/** Whether this delegation ever reserved a request that was not cancelled. */
export function hasReservation(sql: Reader, grant: { id: string; device_id: string | null }): boolean {
  if (!grant.device_id) return false;
  return !!sql.get(`SELECT 1 FROM idempotency WHERE scope=? AND json_extract(payload_json,'$.delegation_id')=?
    AND json_extract(payload_json,'$.state')='held' LIMIT 1`, [reservationScope(grant.device_id), grant.id]);
}

export function usageStarted(sql: Reader, device: string, request: string) {
  return !!sql.get('SELECT 1 FROM usage WHERE device_id=? AND request_id=?', [device, request]);
}
