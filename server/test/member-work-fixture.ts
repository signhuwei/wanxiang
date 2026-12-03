import { ensureUser } from '../src/seed';
import { indexMember, type Store } from '../src/store';
import { hashLoginPassword } from '../src/tenant-passwords';

// Tests sign in through the production password endpoint. Only account setup is seeded.
export async function seedWorkMember(store: Store, tenantId: string, username: string) {
  const password = crypto.randomUUID();
  const passwordHash = await hashLoginPassword(password);
  const user = await store.system.write(sql => {
    const account = ensureUser(sql, { kind: 'email', value: username + '@work.test' }, Date.now());
    sql.run('INSERT INTO tenant_login_accounts (tenant_id, username, username_key, user_id, password_hash) VALUES (?,?,?,?,?)',
      [tenantId, username, username, account.id, passwordHash]);
    indexMember(sql, tenantId, { user_id: account.id, role: 'member', status: 'active' });
    return account;
  });
  await store.tenant(tenantId).write(sql =>
    sql.run("INSERT INTO members (user_id,role,status) VALUES (?,'member','active')", [user.id]));
  return { id: user.id, tenant: tenantId, username, password };
}
