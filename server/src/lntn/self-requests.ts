import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json } from '../api';
import { hasLntnPackage, requireTaskCave } from '../cave-package';
import { readCaveContext } from '../caves';
import { hash, iso } from '../credentials';
import { caveTemplates } from '../dongtian/tooth';
import { expectRevision, int, pagination, tenantActor, type ManagementOptions } from '../management';
import { taskText } from '../member-tasks';
import { strictObject } from '../routing-http';
import type { Store, Transaction } from '../store';
import { currentTargetRelease, resolveExecutionTarget } from './targets';

type Target = ReturnType<typeof resolveExecutionTarget>;
type CaveContext = ReturnType<typeof readCaveContext>;
export type SelfRequest = {
  id:string; owner_id:string; revision:number; title:string; description:string; cave_id:string; device_id:string;
  target_json:string; context_json:string; bind_if_missing:number; budget_milli:number; confirmed_revision:number|null;
  launch_attempt:string|null; created_at:string; updated_at:string;
};
type Reader = Pick<Transaction,'get'|'all'>;
const base = '/v1/lntn/self-requests';
const fields = ['title','description','cave_id','device_id','snapshot_id','relative_path','agent','release_id','root_hash',
  'directory_id','budget_milli','bind_if_missing'];
export const savedTarget = (r:SelfRequest):Target => JSON.parse(r.target_json);
export function ownRequest(sql:Reader,id:string,user:string) {
  const row = sql.get<SelfRequest>('SELECT * FROM lntn_self_requests WHERE id=? AND owner_id=?',[id,user]);
  if (!row) throw new ApiError('not_found');
  return row;
}

function audit(sql:Transaction,user:string,id:string,action:string,at:string,detail:object) {
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
    ['aud_'+ulid(),user,'lntn.self.'+action,id,JSON.stringify(detail),at]);
}

function input(body:Record<string,unknown>) {
  if (body.agent!=='codex') invalid('agent');
  if (typeof body.bind_if_missing!=='boolean') invalid('bind_if_missing');
  return {title:taskText(body.title,'title',160),description:taskText(body.description ?? '','description',4096,true),
    agent:'codex',cave_id:field(body.cave_id,'cave_id'),device_id:field(body.device_id,'device_id'),
    snapshot_id:field(body.snapshot_id,'snapshot_id'),relative_path:field(body.relative_path,'relative_path',255),
    release_id:field(body.release_id,'release_id'),root_hash:field(body.root_hash,'root_hash'),
    directory_id:field(body.directory_id,'directory_id'),budget_milli:int(body.budget_milli,'budget_milli',1),
    bind_if_missing:body.bind_if_missing as boolean};
}

function reviewedInput(row:SelfRequest) {
  const t = savedTarget(row);
  return {title:row.title,description:row.description,agent:'codex',cave_id:row.cave_id,device_id:row.device_id,
    snapshot_id:t.snapshot_id,relative_path:t.relative_path,release_id:t.agent_release.id,root_hash:t.root_hash,
    directory_id:t.directory_id,budget_milli:row.budget_milli,bind_if_missing:!!row.bind_if_missing};
}

function snapshotTarget(store:Store,sql:Transaction,user:string,data:ReturnType<typeof input>,now:number) {
  const t = resolveExecutionTarget(store,sql,user,data,now);
  if (t.root_hash!==data.root_hash || t.directory_id!==data.directory_id || t.agent_release.id!==data.release_id) {
    throw new ApiError('conflict',{reason:'target_changed'});
  }
  return t;
}

export function checkSelfContext(sql:Reader,row:SelfRequest) {
  const saved:CaveContext = JSON.parse(row.context_json);
  const rules = caveTemplates[saved.template];
  if (!rules || JSON.stringify(saved.rules)!==JSON.stringify({purpose:rules.purpose,instructions:rules.instructions}) ||
      !sql.get('SELECT 1 FROM caves WHERE id=? AND template=? AND template_version=? AND excerpt IS ?',
        [row.cave_id,saved.template,saved.template_version,saved.excerpt])) throw new ApiError('conflict',{reason:'cave_material_changed'});
}

function checkTarget(store:Store,sql:Transaction,row:SelfRequest,now:number) {
  const target = savedTarget(row);
  const fresh = snapshotTarget(store,sql,row.owner_id,reviewedInput(row),now);
  if (fresh.workspace_id!==target.workspace_id || fresh.binding!==target.binding ||
      fresh.agent_release.sha256!==target.agent_release.sha256 || fresh.agent_release.version!==target.agent_release.version) {
    throw new ApiError('conflict',{reason:'target_changed'});
  }
  if (fresh.binding==='needs_binding' && !row.bind_if_missing) throw new ApiError('conflict',{reason:'binding_confirmation_required'});
  checkSelfContext(sql,row);
  return fresh;
}

function canConfirm(store:Store,sql:Transaction,row:SelfRequest,now:number) {
  try { checkTarget(store,sql,row,now); return true; }
  catch (e) { if (e instanceof ApiError) return false; throw e; }
}

// Repeat the pin checks at the device boundary, before disclosing material or opening a paid request.
export function requireSelfExecution(store:Store,sql:Transaction,row:SelfRequest,device:string,now:number,workspace:string|null) {
  if (row.device_id!==device) throw new ApiError('not_found');
  requireTaskCave(store,store.dir,sql,row.cave_id,row.owner_id);
  const target = savedTarget(row);
  if (workspace && !sql.get('SELECT 1 FROM workspaces WHERE id=? AND device_id=? AND user_id=? AND canonical_root_hash=?',
    [workspace,device,row.owner_id,target.root_hash])) throw new ApiError('forbidden',{reason:'target_mismatch'});
  if (!hasLntnPackage(store,store.dir,sql,row.owner_id) ||
      !currentTargetRelease(store,sql,row.owner_id,device,now,target.agent_release)) throw new ApiError('forbidden');
  checkSelfContext(sql,row);
}

export function checkDeviceTarget(store:Store,sql:Transaction,row:SelfRequest,body:Record<string,unknown>,now:number,bound:boolean) {
  const target = savedTarget(row);
  const attempt = field(body.attempt_id,'attempt_id');
  if (bound && row.launch_attempt!==attempt) throw new ApiError('conflict',{reason:'grant_already_launched'});
  if (body.root_hash!==target.root_hash || body.directory_id!==target.directory_id ||
      body.release_id!==target.agent_release.id || body.agent!=='codex') throw new ApiError('forbidden',{reason:'target_mismatch'});
  if (!bound) checkTarget(store,sql,row,now);
}

export function bindSelfWorkspace(sql:Transaction,row:SelfRequest,at:string) {
  const target = savedTarget(row);
  const params = [row.device_id,row.owner_id,target.root_hash];
  const location = sql.get<{id:string;canonical_root_hash:string|null}>(`SELECT w.id,w.canonical_root_hash FROM workspace_locations l
    JOIN workspaces w ON w.id=l.workspace_id WHERE l.device_id=? AND l.user_id=? AND l.root_hash=?`,params);
  if (location?.canonical_root_hash && location.canonical_root_hash!==target.root_hash) throw new ApiError('conflict');
  if (location && target.workspace_id && target.workspace_id!==location.id) throw new ApiError('conflict');
  const id = target.workspace_id ?? location?.id ?? 'wsp_'+crypto.randomUUID().replaceAll('-','');
  if (!target.workspace_id && !location) {
    if (!row.bind_if_missing) throw new ApiError('forbidden');
    sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
      [id,row.device_id,row.owner_id,target.relative_path,target.root_hash]);
  }
  if (location && !location.canonical_root_hash) {
    if (!row.bind_if_missing) throw new ApiError('forbidden');
    sql.run('UPDATE workspaces SET canonical_root_hash=? WHERE id=?',[target.root_hash,id]);
  }
  if (!location) sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',[...params,id]);
  const binding = sql.get('SELECT 1 FROM cave_workspace_bindings WHERE cave_id=? AND workspace_id=? AND device_id=? AND user_id=?',
    [row.cave_id,id,row.device_id,row.owner_id]);
  if (!binding) {
    if (!row.bind_if_missing || sql.get('SELECT 1 FROM cave_workspace_bindings WHERE workspace_id=?',[id])) throw new ApiError('conflict');
    sql.run('INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at) VALUES(?,?,?,?,?)',
      [row.cave_id,row.owner_id,id,row.device_id,at]);
    sql.run('UPDATE caves SET revision=revision+1 WHERE id=?',[row.cave_id]);
    audit(sql,row.owner_id,row.id,'bind_workspace',at,{cave_id:row.cave_id,workspace_id:id});
  }
  return id;
}

export function selfRequestRoutes(app:Hono,store:Store,opts:ManagementOptions) {
  function write<T>(c:Context,fn:(sql:Transaction,user:string,now:number)=>T extends PromiseLike<unknown>? never:T) {
    const first = tenantActor(store,c,opts.now());
    c.header('Cache-Control','no-store');
    return first.db.write<T>(sql=>{
      const now = opts.now(), current = tenantActor(store,c,now);
      if (first.id!==current.id || first.userId!==current.userId || !hasLntnPackage(store,opts.dataDir,sql,current.userId)) throw new ApiError('forbidden');
      return fn(sql,current.userId,now);
    });
  }
  function view(sql:Transaction,row:SelfRequest,user:string,now:number) {
    const grant = sql.get<{id:string;device_id:string|null;stopped_at:string|null;workspace_id:string|null}>(
      'SELECT id,device_id,stopped_at,workspace_id FROM task_delegations WHERE self_request_id=?',[row.id]);
    const result = grant && sql.get<{sha256:string;created_at:string}>(
      'SELECT sha256,created_at FROM task_delegation_results WHERE delegation_id=?',[grant.id]);
    const hasRun = grant?.device_id && sql.get('SELECT 1 FROM task_request_holds WHERE delegation_id=? AND cancelled=0 LIMIT 1',[grant.id]);
    const status = result ? 'completed' : grant?.stopped_at ? 'stopped' : hasRun ? 'running' : grant?.device_id ? 'bound' : grant ? 'confirmed' : 'draft';
    const summary = {id:row.id,title:row.title,revision:row.revision,cave_id:row.cave_id,device_id:row.device_id,
      agent:'codex',created_at:row.created_at,updated_at:row.updated_at,status,actions:['read']};
    requireTaskCave(store,opts.dataDir,sql,row.cave_id,user);
    audit(sql,user,row.id,'read',iso(now),{revision:row.revision});
    if (!grant) summary.actions.push('edit');
    if (!grant && canConfirm(store,sql,row,now)) summary.actions.push('confirm');
    if (grant && !grant.stopped_at) summary.actions.push('stop');
    if (grant && !grant.stopped_at && !grant.device_id && canConfirm(store,sql,row,now)) summary.actions.push('launch');
    if (result) summary.actions.push('read_result');
    const amounts = sql.get<{used_milli:number;reserved_milli:number}>(`SELECT coalesce(sum(actual_milli),0) AS used_milli,
      coalesce(sum(CASE WHEN cancelled=0 AND actual_milli IS NULL THEN reserved_milli END),0) AS reserved_milli
      FROM task_request_holds WHERE delegation_id=?`,[grant?.id ?? null])!;
    return {...summary,...reviewedInput(row),target:savedTarget(row),cave_context:JSON.parse(row.context_json),
      delegation_id:grant?.id ?? null,workspace_id:grant?.workspace_id ?? savedTarget(row).workspace_id,...amounts,result:result ?? null};
  }
  app.get(base,async c=>{
    const p = pagination(c), cave = c.req.query('cave_id');
    return c.json(await write(c,(sql,user)=>{
      const where = 'WHERE r.owner_id=? AND instr(lower(r.title),lower(?))>0' + (cave?' AND r.cave_id=?':'');
      const args = cave?[user,p.query,cave]:[user,p.query];
      const total = sql.get<{n:number}>(`SELECT count(*) n FROM lntn_self_requests r ${where}`,args)!.n;
      const rows = sql.all<Pick<SelfRequest,'id'|'title'|'revision'|'cave_id'|'device_id'|'created_at'|'updated_at'> & {status:string}>(
        `SELECT r.id,r.title,r.revision,r.cave_id,r.device_id,r.created_at,r.updated_at,
          CASE WHEN a.delegation_id IS NOT NULL THEN 'completed' WHEN g.stopped_at IS NOT NULL THEN 'stopped'
            WHEN EXISTS (SELECT 1 FROM task_request_holds h WHERE h.delegation_id=g.id AND h.cancelled=0) THEN 'running'
            WHEN g.device_id IS NOT NULL THEN 'bound' WHEN g.id IS NOT NULL THEN 'confirmed' ELSE 'draft' END AS status
         FROM lntn_self_requests r LEFT JOIN task_delegations g ON g.self_request_id=r.id
         LEFT JOIN task_delegation_results a ON a.delegation_id=g.id ${where} ORDER BY r.updated_at DESC,r.id LIMIT ? OFFSET ?`,
        [...args,p.limit,p.offset]);
      return p.page(rows.map(row=>({...row,agent:'codex',actions:['read']})),total,['create']);
    }));
  });
  app.get(base+'/:id',async c=>c.json(await write(c,(sql,user,now)=>view(sql,ownRequest(sql,c.req.param('id')!,user),user,now))));
  app.post(base,async c=>{
    const raw = strictObject(await json(c),'body',fields);
    const data = input(raw);
    const key = c.req.header('Idempotency-Key');
    if (key!==undefined && !/^[\x21-\x7e]{1,128}$/.test(key)) invalid('Idempotency-Key');
    return c.json(await write(c,(sql,user,now)=>{
      const at = iso(now), fingerprint = hash(JSON.stringify(data));
      if (key) {
        const old = sql.get<SelfRequest & {create_fingerprint:string}>(
          'SELECT * FROM lntn_self_requests WHERE owner_id=? AND create_key_hash=?',[user,hash(key)]);
        if (old) {
          if (old.create_fingerprint!==fingerprint) throw new ApiError('conflict');
          return view(sql,old,user,now);
        }
      }
      const target = snapshotTarget(store,sql,user,data,now);
      const id = 'self_'+ulid();
      const context = readCaveContext(sql,data.cave_id,user,at,{purpose:'self_request.review',self_request_id:id});
      sql.run(`INSERT INTO lntn_self_requests(id,owner_id,title,description,cave_id,device_id,target_json,context_json,
        bind_if_missing,budget_milli,created_at,updated_at,create_key_hash,create_fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id,user,data.title,data.description,data.cave_id,data.device_id,JSON.stringify(target),JSON.stringify(context),Number(data.bind_if_missing),
          data.budget_milli,at,at,key?hash(key):null,key?fingerprint:null]);
      audit(sql,user,id,'create',at,{revision:1});
      return view(sql,ownRequest(sql,id,user),user,now);
    }),201);
  });
  app.patch(base+'/:id',async c=>{
    const body = strictObject(await json(c),'body',['revision',...fields]);
    return c.json(await write(c,(sql,user,now)=>{
      const row = ownRequest(sql,c.req.param('id')!,user);
      if (row.confirmed_revision!==null) throw new ApiError('conflict');
      expectRevision(body.revision,row.revision);
      const data = input({...reviewedInput(row),...body});
      const target = snapshotTarget(store,sql,user,data,now), at=iso(now);
      const context = readCaveContext(sql,data.cave_id,user,at,{purpose:'self_request.review',self_request_id:row.id});
      sql.run(`UPDATE lntn_self_requests SET title=?,description=?,cave_id=?,device_id=?,target_json=?,context_json=?,
        bind_if_missing=?,budget_milli=?,revision=revision+1,updated_at=? WHERE id=?`,
        [data.title,data.description,data.cave_id,data.device_id,JSON.stringify(target),JSON.stringify(context),
          Number(data.bind_if_missing),data.budget_milli,at,row.id]);
      audit(sql,user,row.id,'edit',at,{revision:row.revision+1});
      return view(sql,ownRequest(sql,row.id,user),user,now);
    }));
  });
  app.post(base+'/:id/confirm',async c=>{
    const body = strictObject(await json(c),'body',['revision']);
    return c.json(await write(c,(sql,user,now)=>{
      const row = ownRequest(sql,c.req.param('id')!,user), revision=int(body.revision,'revision',1);
      if (row.confirmed_revision!==null) {
        expectRevision(revision,row.confirmed_revision);
        return view(sql,row,user,now);
      }
      expectRevision(revision,row.revision);
      checkTarget(store,sql,row,now);
      const id = 'sdg_'+ulid(), at = iso(now);
      sql.run('INSERT INTO task_delegations(id,self_request_id,agent,budget_milli,created_at) VALUES(?,?,?,?,?)',
        [id,row.id,'codex',row.budget_milli,at]);
      sql.run('UPDATE lntn_self_requests SET confirmed_revision=revision,revision=revision+1,updated_at=? WHERE id=?',[at,row.id]);
      audit(sql,user,row.id,'confirm',at,{revision,delegation_id:id,budget_milli:row.budget_milli});
      return view(sql,ownRequest(sql,row.id,user),user,now);
    }));
  });
  app.post(base+'/:id/stop',async c=>{
    const body = strictObject(await json(c),'body',['revision']);
    return c.json(await write(c,(sql,user,now)=>{
      const row = ownRequest(sql,c.req.param('id')!,user);
      const reviewed = int(body.revision,'revision',1);
      // A confirmed request has exactly one immutable grant. A concurrent bind
      // advances the observation revision without changing the work being stopped.
      if (row.confirmed_revision===null || reviewed<=row.confirmed_revision || reviewed>row.revision) {
        throw new ApiError('conflict',{revision:row.revision});
      }
      const at=iso(now);
      const changed=sql.run('UPDATE task_delegations SET stopped_at=? WHERE self_request_id=? AND stopped_at IS NULL',[at,row.id]);
      if (changed.changes) {
        sql.run('UPDATE lntn_self_requests SET revision=revision+1,updated_at=? WHERE id=?',[at,row.id]);
        audit(sql,user,row.id,'stop',at,{revision:row.revision+1});
      }
      return view(sql,ownRequest(sql,row.id,user),user,now);
    }));
  });
  app.get(base+'/:id/result',async c=>c.json(await write(c,(sql,user,now)=>{
    const row = ownRequest(sql,c.req.param('id')!,user);
    requireTaskCave(store,opts.dataDir,sql,row.cave_id,user);
    const answer = sql.get<{content:string;sha256:string;created_at:string}>(`SELECT r.content,r.sha256,r.created_at FROM task_delegation_results r
      JOIN task_delegations g ON g.id=r.delegation_id WHERE g.self_request_id=?`,[row.id]);
    if (!answer) throw new ApiError('not_found');
    audit(sql,user,row.id,'read_result',iso(now),{sha256:answer.sha256});
    return answer;
  })));
}
