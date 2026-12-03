import { ApiError, invalid } from './api';
import { normalizedTarget } from './credentials';
import { normalizeLoginName, validLoginPassword } from './tenant-passwords';
import type { Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;

export function loginKey(value: unknown, max = 254) {
  if (typeof value !== 'string' || value.length > max * 4) return null;
  const original = value.trim();
  if (!original || Array.from(original).length > max || /\p{C}/u.test(original)) return null;
  const display = original.normalize('NFKC');
  if (Array.from(display).length > max) return null;
  return { display, key: display.toLowerCase() };
}

export function contact(value: unknown, kind: 'email' | 'phone') {
  if (typeof value !== 'string' || value.length > 254) return null;
  const text = value.trim().normalize('NFKC');
  // Accept mainland mobile numbers without the country code as well as E.164 numbers.
  const normalized = normalizedTarget(kind === 'phone' && /^1[3-9]\d{9}$/.test(text) ? '+86' + text : text);
  return normalized?.kind === kind ? normalized.value : null;
}

export function memberLoginKeys(value: unknown) {
  const normalized = loginKey(value);
  if (!normalized) return [];
  return [...new Set([normalized.key, contact(value, 'email'), contact(value, 'phone')].filter((key): key is string => key !== null))];
}

function text(value: unknown, field: string, max: number, required = false) {
  if (!required && (value == null || value === '')) return null;
  if (!loginKey(value, max)) invalid(field);
  return (value as string).trim();
}

function identifier(value: unknown, field: string) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(value.trim())) invalid(field);
  return value.trim();
}

function requiredContact(value: unknown, field: 'email' | 'phone') {
  const normalized = contact(value, field);
  if (!normalized) invalid(field);
  return normalized;
}

export function registrationPassword(password: unknown) {
  if (!validLoginPassword(password) || Array.from(password).length < 12) invalid('password');
  return password;
}

export function personFields(body: Record<string, unknown>) {
  const name = text(body.name, 'name', 32, true)!;
  const login_id = identifier(body.login_id, 'login_id');
  const email = requiredContact(body.email, 'email');
  const phone = requiredContact(body.phone, 'phone');
  const age = body.age ?? null;
  if (age !== null && (typeof age !== 'number' || !Number.isInteger(age) || age < 0 || age > 150)) invalid('age');
  return { name, login_id, email, phone, occupation: text(body.occupation, 'occupation', 64),
    age: age as number | null, gender: text(body.gender, 'gender', 32) };
}
export type RegistrationPerson = ReturnType<typeof personFields>;

export function organizationProfile(body: Record<string, unknown>) {
  return { address: text(body.address, 'address', 256), tax_id: text(body.tax_id, 'tax_id', 64),
    bank_account: text(body.bank_account, 'bank_account', 64) };
}

export function organizationLoginId(value: unknown, field = 'organization.login_id') {
  const loginId = identifier(value, field);
  if (/^ten_[0-9A-HJKMNP-TV-Z]{26}$/i.test(loginId)) invalid(field);
  return loginId;
}

export function organizationFields(body: Record<string, unknown>) {
  const name = text(body.name, 'organization.name', 128, true)!;
  if (!/\p{Script=Han}/u.test(name)) invalid('organization.name');
  const login_id = organizationLoginId(body.login_id);
  return { name, login_id, ...organizationProfile(body) };
}

export function organizationAliases(name: string, id: string) { return [...new Set([loginKey(name)!.key, id.toLowerCase()])]; }

export function assertOrganizationAliases(sql: Reader, aliases: string[], registrationId?: string, invitationId?: string) {
  const existing = new Set(sql.all<{ name: string; short_name: string | null }>('SELECT name,short_name FROM tenants')
    .flatMap(({ name, short_name }) => [loginKey(name)?.key, loginKey(short_name)?.key]));
  assertOrganizationReservations(sql, aliases, registrationId, invitationId);
  if (aliases.some(key => existing.has(key))) throw new ApiError('conflict', { reason: 'tenant_login_name_in_use' });
}

export function assertOrganizationReservations(sql: Reader, aliases: string[], registrationId?: string, invitationId?: string) {
  if (aliases.some(key => {
    const claim = sql.get<{ registration_id: string }>('SELECT registration_id FROM tenant_registration_names WHERE login_key=?', [key]);
    const invitation = sql.get<{ id: string }>('SELECT id FROM tenant_registration_invitations WHERE login_key=?', [key]);
    return (claim && claim.registration_id !== registrationId) || (invitation && invitation.id !== invitationId);
  })) throw new ApiError('conflict', { reason: 'tenant_login_name_in_use' });
}

export function loginCandidates(sql: Reader, tenantRef: { display: string; key: string }, username: unknown, byId: boolean) {
  type Candidate = { tenant_id: string; user_id: string; password_hash: string };
  const keys = memberLoginKeys(username);
  const legacy = normalizeLoginName(username)?.key ?? null;
  const slots = keys.map(() => '?').join(',');
  const lookup = (match: string, values: string[]) => sql.all<Candidate>(`SELECT a.tenant_id,a.user_id,a.password_hash FROM tenant_login_accounts a
    JOIN tenants t ON t.id=a.tenant_id
    WHERE t.status='active' AND (${match})
    AND (a.username_key=? OR EXISTS(SELECT 1 FROM tenant_member_login_names n
      WHERE n.tenant_id=a.tenant_id AND n.user_id=a.user_id AND n.login_key IN (${slots})))
    ORDER BY a.tenant_id,a.user_id LIMIT 17`, [...values,legacy,...keys]);
  if (byId) return lookup('t.id=?', [tenantRef.display]);
  const registered = lookup(`t.short_name_key=? OR EXISTS(
    SELECT 1 FROM tenant_registration_names n JOIN tenant_registrations r ON r.id=n.registration_id
    WHERE n.login_key=? AND r.tenant_id=t.id AND r.status='approved')`, [tenantRef.key,tenantRef.key]);
  // Keep existing code and registered alias matches ahead of legacy display names.
  return registered.length ? registered : lookup('onex_login_key(t.name)=?', [tenantRef.key]);
}

// Existing code-based invitations and user-ID attachment still use the same tenant namespace.
export function assertLegacyMembershipAliases(sql: Reader, tenantId: string, userId: string) {
  const user = sql.get<{ name: string; email: string | null; phone: string | null }>(
    'SELECT name,email,phone FROM platform_users WHERE id=?',[userId]);
  if (!user) return;
  const keys = new Set(Object.values(user).flatMap(memberLoginKeys));
  if ([...keys].some(key => sql.get(
    'SELECT 1 FROM tenant_member_login_names WHERE tenant_id=? AND login_key=? AND user_id<>?', [tenantId,key,userId]))) {
    throw new ApiError('conflict',{reason:'member_login_name_in_use'});
  }
}
