import type { Context } from 'hono';
import { ApiError } from './api';
import { bearer, hash, iso } from './credentials';
import type { Store } from './store';

export function deviceActor(store: Store, c: Context, at: number) {
  const token = bearer(c.req.header('Authorization'));
  if (!token) throw new ApiError('unauthenticated');
  const digest = hash(token);
  const scope = store.system.get<{tenant_id:string}>(`SELECT tenant_id FROM device_directory d JOIN tenants t ON t.id=d.tenant_id
    WHERE d.token_hash=? AND t.status='active'`, [digest]);
  if (!scope) throw new ApiError('unauthenticated');
  const device = store.tenant(scope.tenant_id).get<{user_id:string; id:string}>(`SELECT d.id,d.user_id FROM devices d JOIN members m ON m.user_id=d.user_id
    WHERE d.token_hash=? AND d.status='active' AND d.token_expires_at>? AND m.status='active'`, [digest, iso(at)]);
  if (!device) throw new ApiError('unauthenticated');
  return {tenant:scope.tenant_id, user:device.user_id, device:device.id};
}
