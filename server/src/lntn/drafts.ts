import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json } from '../api';
import { hasLntnPackage } from '../cave-package';
import { hash, iso } from '../credentials';
import { deviceActor } from '../device-actor';
import { expectRevision, int, pagination, tenantActor, type ManagementOptions } from '../management';
import { canCreateInCave, dispatchInput, insertMemberDispatch, requireDispatch, type DispatchInput } from '../member-tasks';
import { authorizeManagedSession } from '../edge-managed-session';
import { createV2MemberDispatch, workItemWriteMode } from '../work-item-write';
import { strictObject } from '../routing-http';
import type { Store, Transaction } from '../store';
import { progressWorkspace } from './work-attribution';

const fields = ['assignee_id','title','description','cave_id','inspect_session_id'];
const columns = 'id,revision,assignee_id,title,description,cave_id,inspect_session_id,task_id';
type Draft = DispatchInput & { id: string; revision: number; inspect_session_id: string | null; task_id: string | null };

function audit(sql: Transaction, user: string, draft: string, action: string, at: string, detail: object) {
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
    ['aud_'+ulid(),user,'lntn.draft.'+action,draft,JSON.stringify(detail),at]);
}

function view<T extends Pick<Draft,'task_id'>>(draft: T, inspect = false, canSubmit = true) {
  return {...draft,status:draft.task_id ? 'submitted' : 'draft',
    actions:draft.task_id || inspect ? ['read'] : canSubmit ? ['read','edit','submit'] : ['read','edit']};
}

function readDetail(sql: Transaction, user: string, row: Draft, at: string, session?: string, canSubmit = true) {
  audit(sql,user,row.id,'read',at,{revision:row.revision,...(session && {session_id:session})});
  return view(row,!!session,canSubmit);
}

// Called only after the managed host's live device, release, cave and session have
// been authenticated. A draft is readable by precisely the session its owner selected.
export function readScopedDraft(sql: Transaction, user: string, cave: string, session: string, id: string, at: string) {
  const row = sql.get<Draft>(`SELECT ${columns} FROM lntn_drafts
    WHERE owner_id=? AND cave_id=? AND inspect_session_id=? AND id=?`,[user,cave,session,id]);
  if (!row) throw new ApiError('not_found');
  return readDetail(sql,user,row,at,session);
}

function ownerDraft(sql: Transaction, user: string, id: string) {
  const row = sql.get<Draft>(`SELECT ${columns} FROM lntn_drafts WHERE owner_id=? AND id=?`,[user,id]);
  if (!row) throw new ApiError('not_found');
  return row;
}

function inspectSession(sql: Transaction, user: string, cave: string | null, value: unknown) {
  if (value === undefined || value === null) return null;
  const session = field(value,'inspect_session_id');
  if (!cave) invalid('cave_id');
  const workspace = progressWorkspace(sql,session,cave,user);
  if (!workspace || !sql.get(`SELECT 1 FROM agent_sessions s JOIN devices d ON d.id=s.device_id AND d.status='active'
    JOIN cave_workspace_bindings b ON b.device_id=d.id AND b.user_id=s.user_id
    WHERE s.id=? AND s.user_id=? AND s.ended_at IS NULL AND b.cave_id=? AND b.workspace_id=?`,
    [session,user,cave,workspace])) throw new ApiError('not_found');
  return session;
}

export function lntnDraftRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  function maySubmit(sql: Transaction, user: string, row: Pick<Draft,'task_id'|'assignee_id'|'cave_id'>) {
    if (row.task_id) return false;
    try { requireDispatch(store,opts.dataDir,sql,user,row); return true; }
    catch (error) {
      if (error instanceof ApiError && (error.code === 'forbidden' || error.code === 'not_found')) return false;
      throw error;
    }
  }

  for (const device of [false,true]) {
    const base = device ? '/v1/edge/lntn/drafts' : '/v1/lntn/drafts';
    function actor(c: Context) {
      if (!device) return tenantActor(store,c,opts.now());
      // This is the signed-in user's CLI surface. Managed host traffic uses a
      // separate operation with a fixed session capability injected by onexd.
      if (c.req.header('OneX-Session-Id') !== undefined || c.req.header('OneX-Release-Id') !== undefined) {
        throw new ApiError('forbidden');
      }
      const subject = deviceActor(store,c,opts.now());
      const expectedDevice = c.req.header('X-OneX-Device-Id');
      if (expectedDevice !== undefined && expectedDevice !== subject.device) throw new ApiError('forbidden');
      return {db:store.tenant(subject.tenant),id:subject.tenant,userId:subject.user};
    }
    function write<T>(c: Context, fn: (sql: Transaction, user: string, at: string) => T extends PromiseLike<unknown> ? never : T) {
      const initial = actor(c);
      c.header('Cache-Control','no-store');
      return initial.db.write<T>(sql => {
        const active = actor(c);
        if (active.id !== initial.id || active.userId !== initial.userId ||
          !hasLntnPackage(store,opts.dataDir,sql,active.userId)) throw new ApiError('forbidden');
        return fn(sql,active.userId,iso(opts.now()));
      });
    }

    app.get(base, async c => {
      const p = pagination(c);
      const cave = c.req.query('cave_id');
      const params = cave === undefined ? [] : [field(cave,'cave_id')];
      return c.json(await write(c,(sql,user) => {
        const where = "WHERE owner_id=? AND instr(lower(title),lower(?))>0" + (params.length ? ' AND cave_id=?' : '');
        const args = [user,p.query,...params];
        const total = sql.get<{n:number}>(`SELECT count(*) AS n FROM lntn_drafts ${where}`,args)!.n;
        const rows = sql.all<Omit<Draft,'description'>>(`SELECT id,revision,assignee_id,title,cave_id,inspect_session_id,task_id
          FROM lntn_drafts ${where} ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`,[...args,p.limit,p.offset]);
        const actions = !params.length || canCreateInCave(sql,params[0],user) ? ['create'] : [];
        return p.page(rows.map(row => view(row,false,maySubmit(sql,user,row))),total,actions);
      }));
    });
    app.get(base+'/:id', async c => c.json(await write(c,(sql,user,at) => {
      const row = ownerDraft(sql,user,c.req.param('id')!);
      return readDetail(sql,user,row,at,undefined,maySubmit(sql,user,row));
    })));

    app.post(base, async c => {
      const body = strictObject(await json(c),'body',fields);
      const input = dispatchInput({...body,cave_id:body.cave_id ?? undefined});
      const rawKey = c.req.header('Idempotency-Key');
      if (rawKey !== undefined && !/^[\x21-\x7e]{1,128}$/.test(rawKey)) invalid('Idempotency-Key');
      const key = rawKey ? hash(rawKey) : null;
      const fingerprint = key && hash(JSON.stringify([input,body.inspect_session_id ?? null]));
      return c.json(await write(c,(sql,user,at) => {
        if (key) {
          const prior = sql.get<{id:string;create_fingerprint:string}>(
            'SELECT id,create_fingerprint FROM lntn_drafts WHERE owner_id=? AND create_key_hash=?',[user,key]);
          if (prior) {
            if (prior.create_fingerprint !== fingerprint) throw new ApiError('conflict');
            const row = ownerDraft(sql,user,prior.id);
            return readDetail(sql,user,row,at,undefined,maySubmit(sql,user,row));
          }
        }
        requireDispatch(store,opts.dataDir,sql,user,input);
        const session = inspectSession(sql,user,input.cave_id,body.inspect_session_id);
        const id = 'draft_'+ulid();
        sql.run(`INSERT INTO lntn_drafts(id,owner_id,assignee_id,title,description,cave_id,inspect_session_id,
          create_key_hash,create_fingerprint,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [id,user,input.assignee_id,input.title,input.description,input.cave_id,session,key,fingerprint,at,at]);
        audit(sql,user,id,'create',at,{revision:1});
        return readDetail(sql,user,ownerDraft(sql,user,id),at);
      }),201);
    });

    app.patch(base+'/:id', async c => {
      const body = strictObject(await json(c),'body',['revision',...fields]);
      const revision = int(body.revision,'revision',1);
      if (!fields.some(key => Object.hasOwn(body,key))) invalid('body');
      return c.json(await write(c,(sql,user,at) => {
        const draft = ownerDraft(sql,user,c.req.param('id')!);
        if (draft.task_id) throw new ApiError('conflict');
        const update = {...draft,...body};
        const input = dispatchInput({...update,cave_id:update.cave_id ?? undefined});
        requireDispatch(store,opts.dataDir,sql,user,input);
        const changed = input.assignee_id!==draft.assignee_id || input.cave_id!==draft.cave_id ||
          input.title!==draft.title || input.description!==draft.description;
        // An existing permission to inspect one version cannot silently expand to new material.
        const session = inspectSession(sql,user,input.cave_id,Object.hasOwn(body,'inspect_session_id')
          ? body.inspect_session_id : changed ? null : draft.inspect_session_id);
        if (revision !== draft.revision && !(revision===draft.revision-1 && !changed && session===draft.inspect_session_id)) {
          expectRevision(revision,draft.revision);
        }
        if (changed || session!==draft.inspect_session_id) {
          sql.run(`UPDATE lntn_drafts SET assignee_id=?,title=?,description=?,cave_id=?,inspect_session_id=?,
            revision=revision+1,updated_at=? WHERE id=?`,
            [input.assignee_id,input.title,input.description,input.cave_id,session,at,draft.id]);
          audit(sql,user,draft.id,'edit',at,{revision:draft.revision+1});
        }
        return readDetail(sql,user,ownerDraft(sql,user,draft.id),at);
      }));
    });

    app.post(base+'/:id/submit', async c => {
      const body = strictObject(await json(c),'body',['revision']);
      const revision = int(body.revision,'revision',1);
      return c.json(await write(c,(sql,user,at) => {
        const draft = ownerDraft(sql,user,c.req.param('id')!);
        requireDispatch(store,opts.dataDir,sql,user,draft);
        if (draft.task_id) {
          expectRevision(revision,draft.revision-1);
          return readDetail(sql,user,draft,at);
        }
        expectRevision(revision,draft.revision);
        const task = workItemWriteMode(sql) === 'v2'
          ? createV2MemberDispatch(store, opts, sql, user, Date.parse(at), draft).id
          : insertMemberDispatch(sql,user,draft,at);
        sql.run('UPDATE lntn_drafts SET task_id=?,revision=revision+1,updated_at=? WHERE id=?',[task,at,draft.id]);
        audit(sql,user,draft.id,'submit',at,{revision:revision+1,task_id:task});
        return readDetail(sql,user,ownerDraft(sql,user,draft.id),at);
      }));
    });
  }

  // L1 managed-agent path: create a cross-member draft only. Submission is a
  // separate user-confirmed operation and revalidates the saved target.
  app.post('/v1/edge/lntn/draft-create', async c => {
    const body = strictObject(await json(c), 'body', ['session_id','release_id','recipient','title','body','cave_id']);
    const session = field(body.session_id, 'session_id');
    const release = field(body.release_id, 'release_id');
    const recipient = field(body.recipient, 'recipient');
    const cave = field(body.cave_id, 'cave_id');
    const input = dispatchInput({ assignee_id: recipient, title: body.title, description: body.body ?? '', cave_id: cave });
    const rawKey = c.req.header('Idempotency-Key');
    if (rawKey !== undefined && !/^[\x21-\x7e]{1,128}$/.test(rawKey)) invalid('Idempotency-Key');
    const key = rawKey ? hash(rawKey) : null;
    const fingerprint = key && hash(JSON.stringify([session, release, input]));
    const actor = deviceActor(store, c, opts.now());
    const created = await store.tenant(actor.tenant).write(sql => {
      const at = opts.now();
      const current = deviceActor(store, c, at);
      if (current.tenant !== actor.tenant || current.device !== actor.device || current.user !== actor.user) throw new ApiError('forbidden');
      authorizeManagedSession(store, opts, sql, current.device, current.user, session, release);
      if (key) {
        const prior = sql.get<{id:string;create_fingerprint:string}>('SELECT id,create_fingerprint FROM lntn_drafts WHERE owner_id=? AND create_key_hash=?',
          [current.user, key]);
        if (prior) {
          if (prior.create_fingerprint !== fingerprint) throw new ApiError('conflict');
          const row = ownerDraft(sql, current.user, prior.id);
          return { draft_id: row.id, recipient: row.assignee_id, revision: row.revision };
        }
      }
      requireDispatch(store, opts.dataDir, sql, current.user, input);
      const inspect = inspectSession(sql, current.user, cave, session);
      const id = 'draft_' + ulid();
      const stamp = iso(at);
      sql.run(`INSERT INTO lntn_drafts(id,owner_id,assignee_id,title,description,cave_id,inspect_session_id,create_key_hash,create_fingerprint,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [id, current.user, input.assignee_id, input.title, input.description, input.cave_id, inspect, key, fingerprint, stamp, stamp]);
      audit(sql, current.user, id, 'create', stamp, { revision: 1, managed_session_id: session, recipient: input.assignee_id });
      return { draft_id: id, recipient: input.assignee_id, revision: 1 };
    });
    c.header('Cache-Control', 'no-store');
    return c.json(created, 201);
  });
}
