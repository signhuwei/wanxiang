import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { readContract } from './capability-data';
import { hmac, iso } from './credentials';
import { enumField, expectRevision, pagination, platformActor, tenantActor, type ManagementOptions } from './management';
import { readHead, refreshPolicyForOrganization } from './policy-data';
import { assertOrganizationAliases, loginKey, memberLoginKeys, organizationAliases, organizationFields,
  organizationProfile, personFields, registrationPassword, type RegistrationPerson } from './registration-fields';
import { indexMember, type Store, type Transaction } from './store';
import { hashLoginPassword, passwordLoginLimiter } from './tenant-passwords';

type RequestRow = {
  id: string; tenant_id: string; owner_user_id: string; organization_name: string; login_id: string;
  organization_json: string; owner_json: string; password_hash: string | null;
  status: 'pending' | 'approved' | 'rejected'; revision: number; created_at: string;
  decided_at: string | null; decided_by: string | null; decision_note: string | null;
};
type Reader = Pick<Transaction, 'get' | 'all'>;
const requestPath = '/v1/tenant-registrations';
const platformPath = '/v1/platform/tenant-registrations';

function object(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(key);
  return value as Record<string, unknown>;
}

function request(sql: Reader, id: string) {
  const row = sql.get<RequestRow>('SELECT * FROM tenant_registrations WHERE id=?', [id]);
  if (!row) throw new ApiError('not_found');
  return row;
}

function operator(sql: Reader, user: string) {
  if (!sql.get('SELECT 1 FROM platform_admins WHERE user_id=?', [user])) throw new ApiError('forbidden');
}

function view(row: RequestRow) {
  return { id: row.id, status: row.status, revision: row.revision, created_at: row.created_at,
    decided_at: row.decided_at, decision_note: row.decision_note,
    tenant_id: row.status === 'approved' ? row.tenant_id : null,
    organization: { name: row.organization_name, login_id: row.login_id, ...JSON.parse(row.organization_json) },
    owner: JSON.parse(row.owner_json), actions: row.status === 'pending' ? ['read', 'approve', 'reject'] : ['read'] };
}

function assertAvailablePerson(sql: Reader, tenant: string, keys: string[]) {
  const used = sql.all<{ name: string; email: string | null; phone: string | null; username: string | null }>(`
    SELECT u.name,u.email,u.phone,a.username FROM memberships m JOIN platform_users u ON u.id=m.user_id
    LEFT JOIN tenant_login_accounts a ON a.tenant_id=m.tenant_id AND a.user_id=m.user_id WHERE m.tenant_id=?
  `, [tenant]).flatMap(row => Object.values(row).flatMap(memberLoginKeys));
  const reserved = keys.some(key => sql.get('SELECT 1 FROM tenant_member_login_names WHERE tenant_id=? AND login_key=?', [tenant,key]) ||
    sql.get('SELECT 1 FROM tenant_login_accounts WHERE tenant_id=? AND username_key=?', [tenant,key]));
  if (reserved || keys.some(key => used.includes(key))) throw new ApiError('conflict', { reason: 'member_login_name_in_use' });
}

function insertPerson(sql: Transaction, user: string, person: RegistrationPerson, at: string) {
  sql.run('INSERT INTO platform_users(id,name,email,phone,created_at) VALUES(?,?,?,?,?)',
    [user,person.name,person.email,person.phone,at]);
}

function registerPassword(sql: Transaction, tenant: string, user: string, person: RegistrationPerson, digest: string,
  command?: { key: string; fingerprint: string }) {
  const keys = [...new Set([person.name, person.login_id, person.email, person.phone].flatMap(memberLoginKeys))];
  assertAvailablePerson(sql, tenant, keys);
  sql.run('INSERT INTO tenant_login_accounts(tenant_id,username,username_key,user_id,password_hash) VALUES(?,?,?,?,?)',
    [tenant,person.login_id,person.login_id.toLowerCase(),user,digest]);
  sql.run(`INSERT INTO tenant_member_registrations
    (tenant_id,user_id,display_key,occupation,age,gender,command_key,command_fingerprint) VALUES(?,?,?,?,?,?,?,?)`,
    [tenant,user,loginKey(person.name)!.key,person.occupation,person.age,person.gender,command?.key ?? null,command?.fingerprint ?? null]);
  for (const key of keys) {
    sql.run('INSERT INTO tenant_member_login_names(tenant_id,login_key,user_id) VALUES(?,?,?)', [tenant,key,user]);
  }
}

function audit(sql: Transaction, table: 'audit' | 'platform_audit', actor: string, action: string, target: string,
  at: string, detail: Record<string, unknown>) {
  sql.run(`INSERT INTO ${table}(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)`,
    ['aud_'+ulid(),actor,action,target,JSON.stringify(detail),at]);
}

export function registrationRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const limit = passwordLoginLimiter();
  const pending = new Map<string, Promise<unknown>>();
  async function serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
    while (pending.has(key)) await pending.get(key)!.catch(() => {});
    const result = run();
    pending.set(key, result);
    try { return await result; } finally { pending.delete(key); }
  }

  async function applyForTenant(c: Context, principal: string) {
    const body = await json(c);
    const organization = organizationFields(object(body.organization, 'organization'));
    const ownerBody = object(body.owner, 'owner');
    const owner = personFields(ownerBody);
    const password = registrationPassword(ownerBody.password);
    const at = opts.now();
    const op = operation(c,opts.codeSecret,at,principal,body);
    if (!op.key) invalid('Idempotency-Key');
    const cached = op.read(store.system);
    if (cached) return cached;
    const server = c.env as Pick<Bun.Server<unknown>, 'requestIP'> | undefined;
    const release = limit(at,server?.requestIP(c.req.raw)?.address ?? '',organization.login_id.toLowerCase());
    try {
      const aliases = organizationAliases(organization.name,organization.login_id);
      assertOrganizationAliases(store.system,aliases);
      const digest = await hashLoginPassword(password);
      return store.system.write(sql => {
        const existing = op.read(sql);
        if (existing) return existing;
        assertOrganizationAliases(sql,aliases);
        const id = 'reg_'+ulid();
        sql.run(`INSERT INTO tenant_registrations(id,tenant_id,owner_user_id,organization_name,login_id,
          organization_json,owner_json,password_hash,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
          [id,'ten_'+ulid(),'usr_'+ulid(),organization.name,organization.login_id,
            JSON.stringify(organizationProfile(organization)),JSON.stringify(owner),digest,'pending',iso(at)]);
        for (const key of aliases) sql.run('INSERT INTO tenant_registration_names VALUES(?,?)',[key,id]);
        return op.complete(sql,{status:202,payload:{id,status:'pending'}});
      });
    } finally { release(); }
  }
  app.post(requestPath,c=>applyForTenant(c,'public-tenant-registration'));
  app.post(platformPath,c=>applyForTenant(c,platformActor(store,c,opts.now())));


  app.get(requestPath+'/:id/status', c => {
    const row = request(store.system,field(c.req.param('id'),'id',48));
    return c.json({ id:row.id,status:row.status,...(row.status==='approved' && {tenant_login_id:row.login_id}) },
      200,{'Cache-Control':'no-store'});
  });

  app.get(platformPath, c => {
    platformActor(store,c,opts.now());
    const page = pagination(c);
    const status = c.req.query('status');
    if (status !== undefined) enumField(status,'status',['pending','approved','rejected'] as const);
    const where = 'WHERE (? IS NULL OR status=?) AND instr(lower(organization_name || \' \' || login_id),lower(?))>0';
    const params = [status ?? null,status ?? null,page.query];
    const total = store.system.get<{ n: number }>('SELECT count(*) AS n FROM tenant_registrations '+where,params)!.n;
    const items = store.system.all<RequestRow>(`SELECT * FROM tenant_registrations ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params,page.limit,page.offset]).map(row => ({
        id:row.id, name:row.organization_name, login_id:row.login_id,status:row.status,created_at:row.created_at,actions:['read']
      }));
    return c.json(page.page(items,total,['read','create']));
  });

  app.get(platformPath+'/:id', c => {
    platformActor(store,c,opts.now());
    return c.json(view(request(store.system,field(c.req.param('id'),'id',48))),200,{'Cache-Control':'no-store'});
  });

  app.post(platformPath+'/:id/decision', async c => {
    const at = opts.now(), actor = platformActor(store,c,at), body = await json(c);
    const decision = enumField(body.decision,'decision',['approved','rejected'] as const);
    const note = body.note == null ? null : loginKey(body.note,256)?.display;
    if (note === undefined) invalid('note');
    const id = field(c.req.param('id'),'id',48);
    const op = operation(c,opts.codeSecret,at,actor,body);
    if (!op.key) invalid('Idempotency-Key');
    return serialize(id,async () => {
      const cached = op.read(store.system);
      if (cached) return cached;
      const row = request(store.system,id);
      expectRevision(body.revision,row.revision);
      if (row.status !== 'pending') throw new ApiError('conflict', { reason:'registration_already_decided' });
      const aliases = organizationAliases(row.organization_name,row.login_id);
      const when = iso(at);
      if (decision === 'approved') {
        assertOrganizationAliases(store.system,aliases,id);
        const owner = { user_id:row.owner_user_id, role:'owner',status:'active' };
        // The unpublished tenant is inaccessible until the system transaction below commits.
        // On retry, use the same tenant and owner IDs left by the earlier attempt.
        await store.tenant(row.tenant_id,true).write(sql => sql.run(
          "INSERT INTO members(user_id,role,status) VALUES(?,'owner','active') ON CONFLICT(user_id) DO NOTHING",[owner.user_id]));
      }
      return store.system.write(sql => {
        operator(sql,actor);
        const replay = op.read(sql);
        if (replay) return replay;
        const current = request(sql,id);
        if (current.status !== 'pending' || current.revision !== row.revision) throw new ApiError('conflict');
        if (decision === 'approved') {
          assertOrganizationAliases(sql,aliases,id);
          const person: RegistrationPerson = JSON.parse(row.owner_json);
          insertPerson(sql,row.owner_user_id,person,when);
          sql.run(`INSERT INTO tenants(id,name,short_name,short_name_key,owner_user_id,status,db_file,created_at)
            VALUES(?,?,?,?,?,'active',?,?)`,[row.tenant_id,row.organization_name,row.login_id,row.login_id.toLowerCase(),
            row.owner_user_id,`tenant-${row.tenant_id}.sqlite`,when]);
          sql.run('INSERT INTO tenant_organization_profiles VALUES(?,?,1)',[row.tenant_id,row.organization_json]);
          registerPassword(sql,row.tenant_id,row.owner_user_id,person,row.password_hash!);
          indexMember(sql,row.tenant_id,{user_id:row.owner_user_id,role:'owner',status:'active'});
        } else {
          sql.run('DELETE FROM tenant_registration_names WHERE registration_id=?',[id]);
        }
        sql.run(`UPDATE tenant_registrations SET status=?,decided_at=?,decided_by=?,decision_note=?,revision=revision+1,
          password_hash=NULL WHERE id=?`,[decision,when,actor,note,id]);
        audit(sql,'platform_audit',actor,'tenant.registration.'+decision,id,when,
          decision==='approved'?{tenant_id:row.tenant_id}:{});
        return op.complete(sql,{status:200,payload:view(request(sql,id))});
      });
    });
  });

  app.post('/v1/members/registrations', async c => {
    const at = opts.now(), actor = tenantActor(store,c,at), body = await json(c);
    if (!['owner','admin'].includes(actor.role)) throw new ApiError('forbidden');
    if (!readHead(actor.db)) throw new ApiError('conflict',{reason:'platform_contract_required'});
    const person = personFields(body), password = registrationPassword(body.password);
    const role = enumField(body.role ?? 'member','role',['admin','group_admin','member'] as const);
    if (actor.role !== 'owner' && role !== 'member') throw new ApiError('forbidden');
    const group = body.group_id == null ? null : field(body.group_id,'group_id');
    if (role === 'group_admin' && group === null) invalid('group_id');
    const op = operation(c,opts.codeSecret,at,actor.id+':'+actor.userId,body);
    if (!op.key) invalid('Idempotency-Key');
    // A browser reload can lose the HTTP key after a partial commit. The creator can resume
    // with the same normalized registration data without assigning a second platform user ID.
    const command = { key:hmac(opts.codeSecret,[actor.id,actor.userId,person.login_id.toLowerCase()]),
      fingerprint:hmac(opts.codeSecret,[person,password,role,group]) };
    return serialize(command.key,async () => {
      const cached = op.read(store.system);
      if (cached) return cached;
      const now = iso(at);
      const staged = (sql: Reader) => sql.get<{ user_id:string; command_fingerprint:string }>(
        'SELECT user_id,command_fingerprint FROM tenant_member_registrations WHERE tenant_id=? AND command_key=?',[actor.id,command.key]);
      const assertCommand = (row: NonNullable<ReturnType<typeof staged>>) => {
        if (row.command_fingerprint !== command.fingerprint) throw new ApiError('conflict');
        return row.user_id;
      };
      const previous = staged(store.system);
      const digest = previous ? null : await hashLoginPassword(password);
      const user = await store.system.write(sql => {
        const row = staged(sql);
        if (row) return assertCommand(row);
        if (!sql.get("SELECT 1 FROM tenants WHERE id=? AND status='active'",[actor.id])) throw new ApiError('forbidden');
        const user = 'usr_'+ulid();
        insertPerson(sql,user,person,now);
        registerPassword(sql,actor.id,user,person,digest!,command);
        return user;
      });
      const member = await actor.db.write(sql => {
        // A prior attempt may have committed membership before recording the system index.
        const existing = sql.get<{user_id:string;role:string;status:string}>(
          'SELECT user_id,role,status FROM members WHERE user_id=?',[user]);
        if (existing) return existing;
        const currentActor = sql.get<{role:string}>("SELECT role FROM members WHERE user_id=? AND status='active'",[actor.userId]);
        if (currentActor?.role !== 'owner' && !(currentActor?.role === 'admin' && role === 'member')) throw new ApiError('forbidden');
        if (!store.system.get("SELECT 1 FROM tenants WHERE id=? AND status='active'",[actor.id])) throw new ApiError('forbidden');
        if (group && !sql.get('SELECT 1 FROM groups WHERE id=?',[group])) invalid('group_id');
        const n = sql.get<{n:number}>("SELECT count(*) AS n FROM members WHERE status='active'")!.n;
        if (n >= (readContract(sql)?.seat_limit ?? 0)) throw new ApiError('seat_limit');
        sql.run("INSERT INTO members(user_id,role,status,group_id) VALUES(?,?,'active',?)",[user,role,group]);
        refreshPolicyForOrganization(sql,actor.id,actor.userId,at);
        audit(sql,'audit',actor.userId,'member.registration',user,now,{role,group_id:group});
        return { user_id:user,role,status:'active' };
      }).catch(async error => {
        // Known validation failures cannot have committed membership.
        if (error instanceof ApiError) await store.system.write(sql => {
          sql.run('DELETE FROM tenant_member_registrations WHERE tenant_id=? AND user_id=?',[actor.id,user]);
          sql.run('DELETE FROM tenant_login_accounts WHERE tenant_id=? AND user_id=?',[actor.id,user]);
          sql.run('DELETE FROM platform_users WHERE id=?',[user]);
        });
        throw error;
      });
      const res = await store.system.write(sql => {
        const replay = op.read(sql);
        if (replay) return replay;
        indexMember(sql,actor.id,member);
        return op.complete(sql,{status:201,payload:{user_id:user,...person,role:member.role,status:member.status,actions:['read']}});
      });
      opts.onConfigChange?.(actor.id);
      return res;
    });
  });

  const profilePath = '/v1/tenant/registration-profile';
  function profile(sql: Reader, id: string) {
    const tenant = sql.get<{ name: string; login_id: string | null; profile_json: string | null; revision: number }>(`
      SELECT t.name,t.short_name AS login_id,p.profile_json,COALESCE(p.revision,0) AS revision
      FROM tenants t LEFT JOIN tenant_organization_profiles p ON p.tenant_id=t.id
      WHERE t.id=? AND t.status='active'`,[id]);
    if (!tenant) throw new ApiError('not_found');
    return { name:tenant.name,login_id:tenant.login_id,...organizationProfile(
      tenant.profile_json ? JSON.parse(tenant.profile_json) : {}),revision:tenant.revision,actions:['read','update'] };
  }
  function profileActor(c: Context, at: number) {
    const actor = tenantActor(store,c,at);
    if (!['owner','admin'].includes(actor.role)) throw new ApiError('forbidden');
    return actor;
  }
  app.get(profilePath,c => c.json(profile(store.system,profileActor(c,opts.now()).id),200,{'Cache-Control':'no-store'}));
  app.patch(profilePath,async c => {
    const at = opts.now(), actor = profileActor(c,at), body = await json(c);
    const op = operation(c,opts.codeSecret,at,actor.userId+':'+actor.id,body);
    if (!op.key) invalid('Idempotency-Key');
    if (Object.keys(body).some(key => !['revision','address','tax_id','bank_account'].includes(key))) invalid('body');
    return store.system.write(sql => {
      profileActor(c,at);
      const cached = op.read(sql);
      if (cached) return cached;
      const current = profile(sql,actor.id);
      expectRevision(body.revision,current.revision,0);
      const values = organizationProfile({...current,...body});
      const revision = current.revision+1;
      sql.run(`INSERT INTO tenant_organization_profiles VALUES (?,?,?)
        ON CONFLICT(tenant_id) DO UPDATE SET profile_json=excluded.profile_json,revision=excluded.revision`,
        [actor.id,JSON.stringify(values),revision]);
      audit(sql,'platform_audit',actor.userId,'tenant.registration_profile.update',actor.id,iso(at),{revision});
      return op.complete(sql,{status:200,payload:profile(sql,actor.id)});
    });
  });
}
