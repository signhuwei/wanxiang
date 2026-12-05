import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { cavePackageAccess, hasLntnPackage, requireCavePackage } from './cave-package';
import { visibleSubcaves } from './lntn/workspace-hierarchy';
import { caveProgressRoute } from './cave-progress';
import { hash, iso } from './credentials';
import { caveTemplates } from './dongtian/tooth';
import { enumField, expectRevision, int, pagination, tenantActor, type ManagementOptions } from './management';
import { workspaceId, workspaceName } from './observe-workspaces';
import { strictObject, utcTime } from './routing-http';
import { purgeExpiredContent, sessionPermissions } from './session-governance';
import type { Store, Transaction } from './store';

type Template = 'discussion' | 'personal' | 'review';
type Membership = 'creator' | 'member' | 'invited';
type Source = { session_id: string; seq: number; excerpt: string };
type Summary = { id: string; title: string; template: Template; template_version: number; revision: number;
  creator_id: string; occurred_at: string; created_at: string; membership: Membership; has_excerpt: number };
type Workspace = { id: string; device_id: string; display_name: string };
type Create = { owner: string; title: string; template: Template; occurredAt: string; at: string;
  source?: Source | null; keyHash?: string; fingerprint?: string };

const summaryColumns = 'c.id,c.title,c.template,c.template_version,c.revision,c.creator_id,c.occurred_at,c.created_at,m.status AS membership,c.excerpt IS NOT NULL AS has_excerpt';
const caveScope = 'FROM caves c JOIN cave_members m ON m.cave_id=c.id WHERE m.user_id=?';
const workspaceColumns = `w.id,w.device_id,${workspaceName} AS display_name`;
const activeWorkspaces = `FROM workspaces w JOIN devices d ON d.id=w.device_id AND d.user_id=w.user_id AND d.status='active'`;
const templates = Object.keys(caveTemplates) as Template[];

function audit(sql: Transaction, actor: string, action: string, target: string, detail: object, at: string) {
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
    ['aud_' + ulid(), actor, action, target, JSON.stringify(detail), at]);
}

export function insertCave(sql: Transaction, input: Create, id = 'cav_' + ulid()) {
  const { owner, title, template, occurredAt, at, source, keyHash, fingerprint } = input;
  sql.run(`INSERT INTO caves(id,creator_id,title,template,template_version,occurred_at,created_at,
    source_session_id,source_seq,excerpt,create_key_hash,create_fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id,owner,title,template,caveTemplates[template].version,occurredAt,at,source?.session_id ?? null,source?.seq ?? null,
      source?.excerpt ?? null,keyHash ?? null,fingerprint ?? null]);
  sql.run("INSERT INTO cave_members(cave_id,user_id,status,invited_at,joined_at) VALUES (?,?,'creator',?,?)", [id,owner,at,at]);
  audit(sql,owner,'cave.create',id,{ template, template_version: caveTemplates[template].version, occurred_at: occurredAt },at);
  return id;
}

// Both an explicit template change and whole-cave gngn activation publish the
// same revision and audit shape. The caller advances revision in its transaction.
export function applyCaveTemplate(sql: Transaction, user: string,
  current: Pick<Summary, 'id'|'template'|'template_version'|'revision'>, template: Template, at: string) {
  if (current.template === template) return 0;
  const version = caveTemplates[template].version;
  sql.run('UPDATE caves SET template=?,template_version=? WHERE id=?',[template,version,current.id]);
  audit(sql,user,'cave.template.change',current.id,{ previous_template: current.template,
    previous_template_version: current.template_version, template, template_version: version, revision: current.revision+1 },at);
  if (template !== 'review' && sql.run('DELETE FROM gngn_workflows WHERE cave_id=?',[current.id]).changes) {
    audit(sql,user,'gngn.disable',current.id,{template},at);
  }
  return 1;
}

function canExpandAudience(sql: Pick<Transaction,'all'|'get'>, row: Summary) {
  return !row.has_excerpt || (!!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'",[row.creator_id])
    && sessionPermissions(sql,row.creator_id).share);
}

function withActions(sql: Pick<Transaction,'all'|'get'>, full: Summary) {
  const { has_excerpt: _, ...row } = full;
  if (row.membership === 'invited') return { ...row, actions: canExpandAudience(sql,full) ? ['read','accept_invite'] : ['read'] };
  const actions = ['read','bind_workspace','read_tasks',...caveTemplates[row.template].actions];
  if (row.membership === 'creator') {
    actions.push('change_template');
    if (canExpandAudience(sql,full)) actions.push('invite');
  }
  return { ...row, actions };
}

function findCave(sql: Transaction, id: string, user: string) {
  const row = sql.get<Summary>(`SELECT ${summaryColumns} ${caveScope} AND c.id=?`, [user,id]);
  if (!row) throw new ApiError('not_found');
  return row;
}

export function readCaveContext(sql: Transaction, id: string, user: string, at: string, purpose: object) {
  const context = sql.get<{ id: string; template: Template; template_version: number; excerpt: string | null }>(
    'SELECT id,template,template_version,excerpt FROM caves WHERE id=?', [id])!;
  if (context.excerpt !== null) audit(sql,user,'cave.excerpt.read',id,purpose,at);
  const { instructions, purpose: goal } = caveTemplates[context.template];
  return { ...context, rules: { purpose: goal, instructions } };
}

function detail(store: Store, sql: Transaction, row: Summary, user: string, at: string) {
  const summary = withActions(sql,row);
  if (row.membership === 'invited') return summary;
  let parentCave, workflow;
  if (hasLntnPackage(store,store.dir,sql,user)) {
    summary.actions.push('read_work_events');
    workflow = {enabled:!!sql.get('SELECT 1 FROM gngn_workflows WHERE cave_id=?',[row.id])};
    const location = sql.get(`SELECT 1 ${activeWorkspaces}
      JOIN cave_workspace_bindings b ON b.workspace_id=w.id AND b.device_id=w.device_id AND b.user_id=w.user_id
      JOIN workspace_locations l ON l.workspace_id=w.id AND l.root_hash=w.canonical_root_hash
      WHERE b.cave_id=? AND w.user_id=? AND d.token_expires_at>? LIMIT 1`,[row.id,user,at]);
    if (location) {
      summary.actions.push('start_gngn_task');
      if (!workflow.enabled && row.membership==='creator') summary.actions.push('start_gngn_cave');
    }
    parentCave = sql.get<{id:string;title:string}>(`SELECT c.id,c.title ${visibleSubcaves}
      JOIN caves c ON c.id=link.parent_cave_id WHERE link.cave_id=?`,[user,row.id]);
    if (sql.get(`SELECT 1 ${visibleSubcaves} WHERE link.parent_cave_id=? LIMIT 1`,[user,row.id])) {
      summary.actions.push('read_subcaves');
    }
  }
  const { rules, excerpt } = readCaveContext(sql,row.id,user,at,{purpose:'cave.detail'});
  const source = row.membership === 'creator' && row.has_excerpt ? sql.get<{session_id:string;seq:number}>(
    'SELECT source_session_id AS session_id,source_seq AS seq FROM caves WHERE id=?',[row.id]) : null;
  const members = sql.all<{ user_id: string; status: Membership }>(`SELECT m.user_id,m.status FROM cave_members m
    JOIN members t ON t.user_id=m.user_id AND t.status='active'
    WHERE m.cave_id=? ORDER BY m.invited_at,m.user_id`, [row.id]);
  const workspaces = sql.all<Workspace>(`SELECT ${workspaceColumns} ${activeWorkspaces}
    JOIN cave_workspace_bindings b ON b.workspace_id=w.id
    WHERE b.cave_id=? AND w.user_id=? ORDER BY display_name,w.id`, [row.id,user]);
  const profiles = store.system.all<{ id: string; name: string }>(
    'SELECT id,name FROM platform_users WHERE id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(members.map(member => member.user_id))]);
  const names = new Map(profiles.map(profile => [profile.id,profile.name]));
  const origin = row.membership === 'creator' && sql.get<{ task_id: string; rule_revision: number }>(
    'SELECT task_id,rule_revision FROM cave_acceptance_origins WHERE cave_id=?', [row.id]);
  return { ...summary, excerpt, source, rules,
    members: members.map(m => ({ ...m, name: names.get(m.user_id) ?? m.user_id })),
    workspaces, ...(workflow && {gngn:workflow}), ...(parentCave && {parent_cave:{...parentCave,actions:['read']}}),
    ...(origin && { origin: { kind: 'task_accepted', ...origin } }) };
}

function checkedText(value: unknown, name: string, limit: number) {
  const text = field(value,name,limit);
  if (!text.isWellFormed() || text.includes('\0')) invalid(name);
  return text;
}

function parseCreate(body: Record<string, unknown>) {
  strictObject(body,'body',['title','template','occurred_at','invitee_ids','source']);
  const title = checkedText(body.title,'title',200);
  const template = enumField(body.template,'template',templates);
  const occurredAt = body.occurred_at === undefined ? null : utcTime(body.occurred_at,'occurred_at');
  const ids = body.invitee_ids === undefined ? [] : body.invitee_ids;
  if (!Array.isArray(ids) || ids.length > 32) invalid('invitee_ids');
  const invitees = ids.map(id => field(id,'invitee_ids')).sort();
  if (new Set(invitees).size !== invitees.length) invalid('invitee_ids');
  let source: Source | null = null;
  if (body.source !== undefined) {
    const input = strictObject(body.source,'source',['session_id','seq','excerpt']);
    source = { session_id: field(input.session_id,'source.session_id'), seq: int(input.seq,'source.seq',1),
      excerpt: checkedText(input.excerpt,'source.excerpt',2048) };
  }
  return { title, template, occurredAt, invitees, source };
}

// Verify only acknowledged, user-visible message text. The full event never leaves SQLite.
function checkSource(sql: Transaction, owner: string, source: Source, now: number): ApiError | null {
  const id = source.session_id;
  if (!sql.get('SELECT 1 FROM agent_sessions WHERE id=? AND user_id=?', [id,owner])) return new ApiError('not_found');
  if (!sessionPermissions(sql,owner).share) return new ApiError('forbidden');
  purgeExpiredContent(sql,now,id);
  const event = sql.get<{ matches: number }>(`SELECT instr(json_extract(e.payload_json,'$.content'),?) > 0 AS matches
    FROM agent_sessions s JOIN session_events e ON e.session_id=s.id AND e.device_id=s.device_id
    JOIN ingest_cursors i ON i.device_id=e.device_id AND e.seq<=i.ack_seq
    WHERE s.id=? AND s.user_id=? AND s.content_purged_at IS NULL AND e.seq=?
    AND e.kind IN ('user_message','assistant_message') AND json_type(e.payload_json,'$.content')='text'
    AND coalesce(json_extract(e.payload_json,'$.system_injected'),0)=0`, [source.excerpt,id,owner,source.seq]);
  audit(sql,owner,'observe.events.read',id,{ seq: source.seq, count: event ? 1 : 0, purpose: 'cave.excerpt' },iso(now));
  if (!event) return new ApiError('not_found');
  return event.matches ? null : new ApiError('invalid',{ fields: ['source.excerpt'] });
}

function checkInvitee(sql: Transaction, user: string, target: string) {
  if (target === user) invalid('invitee_ids');
  if (!sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [target])) throw new ApiError('not_found');
}

function invite(sql: Transaction, id: string, user: string, target: string, at: string) {
  const result = sql.run(`INSERT INTO cave_members(cave_id,user_id,status,invited_at) VALUES (?,?,'invited',?)
    ON CONFLICT(cave_id,user_id) DO NOTHING`, [id,target,at]);
  if (result.changes) audit(sql,user,'cave.invite',id,{ user_id: target },at);
  return result.changes;
}

export function caveRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  caveProgressRoute(app,store,opts);
  const base = '/v1/caves';
  const access = cavePackageAccess(store,opts);
  app.use(base,access);
  app.use(base + '/*',access);
  async function write(c: Context, run: (sql: Transaction, user: string, now: number) => ReturnType<typeof detail> | ApiError) {
    const initial = tenantActor(store,c,opts.now());
    const result = await initial.db.write(sql => {
      const now = opts.now();
      const actor = tenantActor(store,c,now);
      requireCavePackage(store,opts.dataDir,sql,actor.userId);
      return run(sql,actor.userId,now);
    });
    if (result instanceof ApiError) throw result;
    return result;
  }

  // A retry re-reads currently authorized detail. The key cache stores no excerpt or private source.
  function change(c: Context, sql: Transaction, id: string, user: string, now: number, body: object, apply: () => number) {
    const op = operation(c,opts.codeSecret,now,user,body);
    if (!op.read(sql)) {
      if (apply()) sql.run('UPDATE caves SET revision=revision+1 WHERE id=?',[id]);
      op.complete(sql,{status:200});
    }
    return detail(store,sql,findCave(sql,id,user),user,iso(now));
  }

  app.get(base,c => {
    const { db, userId } = tenantActor(store,c,opts.now());
    const p = pagination(c);
    const from = caveScope + ' AND instr(lower(c.title),lower(?)) > 0';
    const args = [userId,p.query];
    const total = db.get<{ n: number }>(`SELECT count(*) AS n ${from}`,args)!.n;
    const rows = db.all<Summary>(`SELECT ${summaryColumns} ${from} ORDER BY c.created_at DESC,c.id DESC LIMIT ? OFFSET ?`,
      [...args,p.limit,p.offset]);
    return c.json(p.page(rows.map(row => withActions(db,row)),total,['create']));
  });

  app.post(base,async c => {
    const key = c.req.header('Idempotency-Key');
    if (!key || !/^[\x21-\x7e]{1,128}$/.test(key)) invalid('Idempotency-Key');
    const input = parseCreate(await json(c));
    const keyHash = hash(key);
    const fingerprint = hash(JSON.stringify(input));
    const result = await write(c,(sql,user,now) => {
      const at = iso(now);
      const existing = sql.get<{ id: string; create_fingerprint: string }>(
        'SELECT id,create_fingerprint FROM caves WHERE creator_id=? AND create_key_hash=?', [user,keyHash]);
      if (existing) {
        if (existing.create_fingerprint !== fingerprint) throw new ApiError('conflict');
        return detail(store,sql,findCave(sql,existing.id,user),user,at);
      }
      for (const target of input.invitees) checkInvitee(sql,user,target);
      if (input.source) {
        const failure = checkSource(sql,user,input.source,now);
        // Commit the content-read audit and any due purge even when the selection is invalid.
        if (failure) return failure;
      }
      const id = insertCave(sql,{ ...input, owner: user, occurredAt: input.occurredAt ?? at, at, keyHash, fingerprint });
      for (const target of input.invitees) invite(sql,id,user,target,at);
      return detail(store,sql,findCave(sql,id,user),user,at);
    });
    return c.json(result,201);
  });

  app.get(base + '/workspaces',c => {
    const { db, userId } = tenantActor(store,c,opts.now());
    const p = pagination(c);
    const from = `${activeWorkspaces} WHERE w.user_id=? AND instr(lower(${workspaceName} || ' ' || w.id),lower(?)) > 0`;
    const args = [userId,p.query];
    const total = db.get<{ n: number }>(`SELECT count(*) AS n ${from}`,args)!.n;
    const rows = db.all<Workspace>(`SELECT ${workspaceColumns} ${from} ORDER BY display_name,w.id LIMIT ? OFFSET ?`, [...args,p.limit,p.offset]);
    return c.json(p.page(rows,total));
  });

  app.get(base + '/:id',async c => {
    const id = field(c.req.param('id'),'id');
    return c.json(await write(c,(sql,user,now) => detail(store,sql,findCave(sql,id,user),user,iso(now))));
  });

  app.get(base + '/:id/subcaves',c => {
    const {db,userId} = tenantActor(store,c,opts.now());
    if (!hasLntnPackage(store,store.dir,db,userId)) throw new ApiError('forbidden');
    const id = field(c.req.param('id'),'id');
    if (!db.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('member','creator')",[id,userId])) {
      throw new ApiError('not_found');
    }
    const p = pagination(c);
    const from = `${visibleSubcaves} JOIN caves c ON c.id=link.cave_id
      WHERE link.parent_cave_id=? AND instr(lower(c.title),lower(?))>0`;
    const args = [userId,id,p.query];
    const total = db.get<{n:number}>(`SELECT count(*) AS n ${from}`,args)!.n;
    const rows = db.all<{id:string;title:string}>(`SELECT c.id,c.title ${from} ORDER BY c.title,c.id LIMIT ? OFFSET ?`,
      [...args,p.limit,p.offset]);
    return c.json(p.page(rows.map(row=>({...row,actions:['read']})),total));
  });

  app.post(base + '/:id/accept-invite',async c => {
    const id = field(c.req.param('id'),'id');
    if (c.req.raw.body) strictObject(await json(c),'body',[]);
    return c.json(await write(c,(sql,user,now) => {
      const current = findCave(sql,id,user);
      const at = iso(now);
      if (current.membership === 'creator') throw new ApiError('forbidden');
      return change(c,sql,id,user,now,{},() => {
        if (current.membership === 'member') return 0;
        if (!canExpandAudience(sql,current)) throw new ApiError('forbidden');
        sql.run("UPDATE cave_members SET status='member',joined_at=? WHERE cave_id=? AND user_id=?", [at,id,user]);
        audit(sql,user,'cave.invite.accept',id,{},at);
        return 1;
      });
    }));
  });

  app.post(base + '/:id/invitations',async c => {
    const id = field(c.req.param('id'),'id');
    const body = await json(c);
    strictObject(body,'body',['user_id']);
    const target = field(body.user_id,'user_id');
    return c.json(await write(c,(sql,user,now) => {
      const current = findCave(sql,id,user);
      if (current.membership !== 'creator') throw new ApiError('forbidden');
      checkInvitee(sql,user,target);
      const at = iso(now);
      return change(c,sql,id,user,now,body,() => {
        if (sql.get('SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=?',[id,target])) return 0;
        if (!canExpandAudience(sql,current)) throw new ApiError('forbidden');
        return invite(sql,id,user,target,at);
      });
    }));
  });

  app.post(base + '/:id/template',async c => {
    const id = field(c.req.param('id'),'id');
    const body = strictObject(await json(c),'body',['template','revision']);
    const template = enumField(body.template,'template',templates);
    return c.json(await write(c,(sql,user,now) => {
      const current = findCave(sql,id,user);
      if (current.membership !== 'creator') throw new ApiError('forbidden');
      return change(c,sql,id,user,now,body,() => {
        expectRevision(body.revision,current.revision);
        return applyCaveTemplate(sql,user,current,template,iso(now));
      });
    }));
  });

  app.post(base + '/:id/workspaces',async c => {
    const id = field(c.req.param('id'),'id');
    const body = await json(c);
    strictObject(body,'body',['workspace_id']);
    const target = workspaceId(body.workspace_id);
    return c.json(await write(c,(sql,user,now) => {
      const current = findCave(sql,id,user);
      if (current.membership === 'invited') throw new ApiError('forbidden');
      const workspace = sql.get<{ device_id: string }>(`SELECT w.device_id ${activeWorkspaces} WHERE w.id=? AND w.user_id=?`, [target,user]);
      if (!workspace) throw new ApiError('not_found');
      const at = iso(now);
      return change(c,sql,id,user,now,body,() => {
        const result = sql.run(`INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at) VALUES (?,?,?,?,?)
          ON CONFLICT(cave_id,workspace_id) DO NOTHING`, [id,user,target,workspace.device_id,at]);
        if (result.changes) audit(sql,user,'cave.workspace.bind',id,{ workspace_id: target },at);
        return result.changes;
      });
    }));
  });
}
