import { ulid } from 'ulid';
import { ApiError, invalid } from './api';
import { iso } from './credentials';
import type { QueuedDatabase } from './store';

export const BUS_V1 = 'bus_v1';
type Query = { delivery_id: string; command_id: string; generation: number };
type Outcome = 'starting' | 'running' | 'uncertain';

export async function queueInstanceRecovery(db: QueuedDatabase, tenant: string, device: string,
  command: string, generation: number, at: number) {
  if (!Number.isSafeInteger(generation) || generation < 1) invalid('generation');
  await db.write(sql => {
    const delivery = sql.get<{ id: string; stage: string }>(`SELECT d.id,d.stage FROM bus_deliveries d
      JOIN bus_commands c ON c.id=d.command_id
      WHERE c.tenant_id=? AND c.id=? AND c.action='run.request' AND d.device_id=?
      ORDER BY d.stream_gen DESC,d.stream_seq DESC LIMIT 1`, [tenant, command, device]);
    if (!delivery) throw new ApiError('not_found');
    if (delivery.stage !== 'queued' && delivery.stage !== 'edge_received') return;
    sql.run(`INSERT INTO bus_instance_recoveries(delivery_id,generation,status,updated_at) VALUES(?,?,'pending',?)
      ON CONFLICT(delivery_id,generation) DO NOTHING`, [delivery.id, generation, iso(at)]);
  });
}

export function instanceRecoverySession(opts: {
  db: () => QueuedDatabase;
  device: string;
  now: () => number;
  timeoutMs: number;
  authorized: () => boolean;
  send: (msg: Record<string, unknown>) => void;
  onTimeout: (job: Promise<void>) => void;
}) {
  let current: (Query & { id: string; timer: ReturnType<typeof setTimeout> }) | undefined;
  let busy = false;

  function pump() {
    if (busy || current || !opts.authorized()) return;
    const row = opts.db().get<Query>(`SELECT r.delivery_id,d.command_id,r.generation
      FROM bus_instance_recoveries r JOIN bus_deliveries d ON d.id=r.delivery_id
      WHERE d.device_id=? AND r.status='pending' AND d.stage IN ('queued','edge_received')
        AND NOT EXISTS (SELECT 1 FROM bus_deliveries newer WHERE newer.device_id=d.device_id
          AND newer.command_id=d.command_id AND (newer.stream_gen,newer.stream_seq)>(d.stream_gen,d.stream_seq))
      ORDER BY r.updated_at,r.delivery_id,r.generation LIMIT 1`, [opts.device]);
    if (!row) return;
    const id = 'msg_' + ulid();
    const timer = setTimeout(() => opts.onTimeout(finish(id, 'uncertain', 'instance_query_timeout')), opts.timeoutMs);
    current = { ...row, id, timer };
    opts.send({ type: 'instance.query', id, command_id: row.command_id, generation: row.generation });
  }

  function close() {
    if (current) clearTimeout(current.timer);
    current = undefined;
  }

  async function finish(id: unknown, status: Outcome, reason?: string) {
    if (!current || current.id !== id || !opts.authorized()) return;
    const query = current;
    close();
    busy = true;
    try {
      await opts.db().write(sql => {
        if (!opts.authorized()) return;
        const stamp = iso(opts.now());
        const updated = sql.run(`UPDATE bus_instance_recoveries SET status=?,updated_at=?
          WHERE delivery_id=? AND generation=? AND status='pending'
            AND EXISTS (SELECT 1 FROM bus_deliveries d WHERE d.id=delivery_id
              AND d.stage IN ('queued','edge_received') AND NOT EXISTS (
                SELECT 1 FROM bus_deliveries newer WHERE newer.device_id=d.device_id AND newer.command_id=d.command_id
                  AND (newer.stream_gen,newer.stream_seq)>(d.stream_gen,d.stream_seq)))`,
        [status, stamp, query.delivery_id, query.generation]);
        if (updated.changes && status === 'uncertain') {
          sql.run(`UPDATE bus_deliveries SET attempt_outcome='uncertain',uncertain_reason=?,updated_at=? WHERE id=?`,
            [reason ?? 'instance_not_found', stamp, query.delivery_id]);
        }
      });
    } finally { busy = false; }
    pump();
  }

  return { pump, close, async receive(re: unknown, status: unknown) {
    if (status === 'starting' || status === 'running') await finish(re, status);
    else if (status === 'not_found') await finish(re, 'uncertain');
  } };
}
