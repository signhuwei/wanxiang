import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { readContract } from './capability-data';
import { hasLntnPackage, requireTaskCave } from './cave-package';
import { readCaveContext } from './caves';
import { hash, iso } from './credentials';
import { deviceActor } from './device-actor';
import { expectRevision, int, pagination, tenantActor, type ManagementOptions } from './management';
import { readPolicyHot } from './policy-data';
import type { Store, Transaction } from './store';
import { bindSelfWorkspace, checkDeviceTarget, ownRequest, requireSelfExecution, type SelfRequest } from './lntn/self-requests';
import { hasReservation, leaseRemaining, readReservation, reservationAmounts, usageStarted, writeReservation } from './task-reservations';
import { bindDeviceWorkspace, directoryHash } from './workspace-binding';
import { memberTaskWorkItemId, mirrorMemberTaskRevision, workItemWriteMode } from './work-item-write';

type Reader = Pick<Transaction, 'get' | 'all'>;
type Work = { id: string; issuer_id: string; assignee_id: string; status: string; revision: number;
  title: string; description: string; both_active: number; cave_id: string | null };
type Grant = { id: string; task_id: string|null; self_request_id:string|null; agent: string; budget_milli: number; device_id: string | null;
  session_id: string | null; native_session_id: string | null; workspace_id: string | null; work_item_id: string | null;
  created_at: string; stopped_at: string | null };
const base = '/v1/member-tasks/:id/delegations';
const deviceBase = '/v1/edge/task-delegations/:id';

function work(sql: Reader, id: string, user: string) {
  const row = sql.get<Work>(`SELECT t.*, (i.status='active' AND a.status='active') AS both_active
    FROM member_tasks t JOIN members i ON i.user_id=t.issuer_id JOIN members a ON a.user_id=t.assignee_id
    WHERE t.id=? AND ? IN (t.issuer_id,t.assignee_id)`, [id,user]);
  if (!row) throw new ApiError('not_found');
  return row;
}

// Both origins share the same grant, budget and usage records. Personal execution
// grants belong exclusively to the request owner and do not appear in member inboxes.
function grantWork(sql:Transaction,grant:Grant,user:string):{task:Work;self:SelfRequest|null} {
  if (grant.task_id) return {task:work(sql,grant.task_id,user),self:null};
  const self = ownRequest(sql,grant.self_request_id!,user);
  const active = sql.get("SELECT 1 FROM members WHERE user_id=? AND status='active'",[user]);
  return {task:{id:self.id,title:self.title,description:self.description,revision:self.revision,cave_id:self.cave_id,
    status:'working',assignee_id:user,issuer_id:user,both_active:active?1:0},self};
}

function wire(sql: Reader, grant: Grant, task: Work, user: string, canLaunch: boolean) {
  const totals = reservationAmounts(sql, grant);
  const active = !grant.stopped_at;
  const actions = [];
  if (active && task.both_active) {
    actions.push('stop');
    if (canLaunch && !grant.device_id) actions.push('launch');
  }
  const result = sql.get<{sha256:string;created_at:string}>('SELECT sha256,created_at FROM task_delegation_results WHERE delegation_id=?',[grant.id]);
  if (result) actions.push('read_result');
  const { workspace_id, self_request_id: _self, ...metadata } = grant;
  return { ...metadata, ...(task.assignee_id === user && workspace_id && { workspace_id }), ...totals,
    result, actions, overage_milli: Math.max(0, totals.used_milli - grant.budget_milli) };
}

function scope(sql: Reader, user: string) {
  return readPolicyHot(sql,user) ?? readContract(sql);
}


function grantById(sql: Reader, id: string) {
  const grant = sql.get<Grant>('SELECT * FROM task_delegations WHERE id=?', [id]);
  if (!grant) throw new ApiError('not_found');
  return grant;
}

function sessionId(value: unknown, name: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) invalid(name);
  return value;
}

function requireBoundWorkspace(sql: Reader, cave: string | null, grant: Grant, user: string, device: string) {
  if (cave && !sql.get(`SELECT 1 FROM cave_workspace_bindings
    WHERE cave_id=? AND workspace_id=? AND user_id=? AND device_id=?`, [cave,grant.workspace_id,user,device])) {
    throw new ApiError('forbidden',{ reason: 'cave_workspace_required' });
  }
}

export function taskDelegationRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  function mayDelegate(sql: Reader, task: Work, user: string) {
    const contract = scope(sql,user);
    return task.both_active && task.assignee_id === user && task.status === 'working' && contract
      && JSON.parse(contract.allowed_agents_json).includes('codex')
      && hasLntnPackage(store,opts.dataDir,sql,user);
  }
  app.get(base, c => {
    const actor = tenantActor(store,c,opts.now());
    const task = work(actor.db,c.req.param('id'),actor.userId);
    requireTaskCave(store,opts.dataDir,actor.db,task.cave_id,actor.userId);
    const p = pagination(c);
    const total = actor.db.get<{n:number}>('SELECT count(*) n FROM task_delegations WHERE task_id=?',[task.id])!.n;
    const rows = actor.db.all<Grant>('SELECT * FROM task_delegations WHERE task_id=? ORDER BY id DESC LIMIT ? OFFSET ?',
      [task.id,p.limit,p.offset]);
    const canLaunch = !!mayDelegate(actor.db,task,actor.userId);
    const canCreate = canLaunch
      && !actor.db.get('SELECT 1 FROM task_delegations WHERE task_id=? AND stopped_at IS NULL',[task.id]);
    return c.json({...p.page(rows.map(row => wire(actor.db,row,task,actor.userId,canLaunch)),total,canCreate ? ['delegate'] : []), revision:task.revision});
  });

  function memberCommand(stop: boolean) {
    return async (c: Context) => {
      const actor = tenantActor(store,c,opts.now());
      const body = await json(c);
      const op = operation(c,opts.codeSecret,opts.now(),actor.userId,body);
      return actor.db.write(sql => {
        const at = opts.now();
        const { userId } = tenantActor(store,c,at);
        const task = work(sql,c.req.param('id')!,userId);
        requireTaskCave(store,opts.dataDir,sql,task.cave_id,userId);
        if (!task.both_active) throw new ApiError('forbidden');
        const stamp = iso(at);
        let grant: Grant;
        if (stop) {
          grant = grantById(sql,c.req.param('grant')!);
          if (grant.task_id !== task.id) throw new ApiError('not_found');
          const cached = op.read(sql);
          if (cached) return cached;
          expectRevision(body.revision,task.revision);
          if (grant.stopped_at) throw new ApiError('conflict');
          sql.run('UPDATE task_delegations SET stopped_at=? WHERE id=?',[stamp,grant.id]);
        } else {
          if (!mayDelegate(sql,task,userId)) throw new ApiError('forbidden');
          const cached = op.read(sql);
          if (cached) return cached;
          expectRevision(body.revision,task.revision);
          if (body.agent !== 'codex') invalid('agent');
          const budget = int(body.budget_milli,'budget_milli',1);
          if (sql.get('SELECT 1 FROM task_delegations WHERE task_id=? AND stopped_at IS NULL',[task.id])) throw new ApiError('conflict');
          const id = 'dlg_'+ulid();
          const workItemId = memberTaskWorkItemId(sql, task.id);
          sql.run('INSERT INTO task_delegations(id,task_id,agent,budget_milli,created_at,work_item_id) VALUES(?,?,?,?,?,?)',
            [id,task.id,body.agent,budget,stamp,workItemId]);
          grant = grantById(sql,id);
        }
        sql.run('UPDATE member_tasks SET revision=revision+1,updated_at=? WHERE id=?',[stamp,task.id]);
        if (workItemWriteMode(sql) === 'v2') mirrorMemberTaskRevision(sql, task.id, task.status, task.revision + 1, stamp,
          stop ? 'member_task.delegation.stop' : 'member_task.delegation.create');
        sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
          ['aud_'+ulid(),userId,stop?'member_task.delegation.stop':'member_task.delegation.create',task.id,
            JSON.stringify({delegation_id:grant.id,budget_milli:grant.budget_milli}),stamp]);
        return op.complete(sql,{status:stop?200:201,payload:wire(sql,grantById(sql,grant.id),task,userId,!stop)});
      });
    };
  }
  app.post(base,memberCommand(false));
  app.post(base+'/:grant/stop',memberCommand(true));

  app.get(base+'/:grant/result', async c => {
    const actor = tenantActor(store,c,opts.now());
    return actor.db.write(sql => {
      const { userId } = tenantActor(store,c,opts.now());
      const task = work(sql,c.req.param('id')!,userId);
      requireTaskCave(store,opts.dataDir,sql,task.cave_id,userId);
      const grant = grantById(sql,c.req.param('grant')!);
      if (grant.task_id !== task.id) throw new ApiError('not_found');
      const result = sql.get<{content:string;sha256:string;created_at:string}>(
        'SELECT content,sha256,created_at FROM task_delegation_results WHERE delegation_id=?',[grant.id]);
      if (!result) throw new ApiError('not_found');
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_'+ulid(),userId,'member_task.delegation.read_result',task.id,JSON.stringify({delegation_id:grant.id}),iso(opts.now())]);
      return c.json(result);
    });
  });

  function deviceCommand(action: 'prepare'|'bind'|'reserve') {
    return async (c: Context) => {
      const actor = deviceActor(store,c,opts.now());
      const body = await json(c);
      const sid = sessionId(body.session_id,'session_id');
      return store.tenant(actor.tenant).write(sql => {
        const at = opts.now();
        const { user,device } = deviceActor(store,c,at);
        const grant = grantById(sql,c.req.param('id')!);
        const { task,self } = grantWork(sql,grant,user);
        if (self) requireSelfExecution(store,sql,self,device,at,grant.workspace_id);
        requireTaskCave(store,opts.dataDir,sql,task.cave_id,user);
        if (!mayDelegate(sql,task,user) || grant.stopped_at) throw new ApiError('forbidden');
        if (grant.device_id && (grant.device_id !== device || grant.session_id !== sid)) throw new ApiError('forbidden');
        if (action==='prepare') {
          if (!self) throw new ApiError('not_found');
          checkDeviceTarget(store,sql,self,body,at,!!grant.device_id);
          if (!grant.device_id) sql.run('UPDATE lntn_self_requests SET launch_attempt=? WHERE id=?',
            [field(body.attempt_id,'attempt_id'),self.id]);
          return c.json({cave_id:self.cave_id,bind_if_missing:!!self.bind_if_missing});
        }
        if (action==='bind') {
          if (body.agent !== grant.agent) throw new ApiError('forbidden');
          let workspace: string | null = null;
          if (self) {
            if (body.cave_id!==self.cave_id) throw new ApiError('forbidden');
            checkDeviceTarget(store,sql,self,body,at,!!grant.device_id);
            if (self.launch_attempt!==body.attempt_id) throw new ApiError('conflict',{reason:'prepare_required'});
            if (grant.device_id) {
              requireBoundWorkspace(sql,task.cave_id,grant,user,device);
              workspace = grant.workspace_id;
            } else workspace = bindSelfWorkspace(sql,self,iso(at));
          } else if (task.cave_id) {
            const root = directoryHash(body.root_hash);
            const bound = root && sql.get<{ workspace_id: string }>(`SELECT b.workspace_id FROM cave_workspace_bindings b
              JOIN workspaces w ON w.id=b.workspace_id WHERE b.cave_id=? AND b.user_id=? AND b.device_id=?
              AND w.canonical_root_hash=?`, [task.cave_id,user,device,root]);
            if (!bound || (grant.device_id && grant.workspace_id !== bound.workspace_id)) {
              throw new ApiError('forbidden',{ reason: 'cave_workspace_required' });
            }
            workspace = bound.workspace_id;
          } else {
            // No cave, but the directory is still a workspace (rework-v2 §3.1).
            // Without a root hash the usage could never be attributed, so the
            // bind is refused instead of accepting an unbillable grant.
            const root = directoryHash(body.root_hash);
            if (!root) throw new ApiError('forbidden',{ reason: 'workspace_required' });
            const bound = bindDeviceWorkspace(sql,device,user,root);
            if (grant.workspace_id && grant.workspace_id !== bound) throw new ApiError('forbidden',{ reason: 'workspace_mismatch' });
            workspace = grant.workspace_id ?? bound;
          }
          const suppliedWorkItem = body.work_item_id === undefined ? null : field(body.work_item_id, 'work_item_id');
          const mappedWorkItem = !self ? memberTaskWorkItemId(sql, task.id) : null;
          const boundWorkItem = mappedWorkItem ?? grant.work_item_id;
          if (suppliedWorkItem && boundWorkItem && suppliedWorkItem !== boundWorkItem) {
            if (!sql.get('SELECT 1 FROM work_items WHERE id=?', [suppliedWorkItem])) throw new ApiError('not_found');
            throw new ApiError('forbidden', { reason: 'work_item_mismatch' });
          }
          if (grant.work_item_id && boundWorkItem && grant.work_item_id !== boundWorkItem) {
            throw new ApiError('forbidden', { reason: 'work_item_mismatch' });
          }
          const workItem = boundWorkItem ?? suppliedWorkItem;
          if (workItem) {
            const item = sql.get<{ owner_id: string; executor_id: string | null; cave_id: string | null }>(
              'SELECT owner_id,executor_id,cave_id FROM work_items WHERE id=?', [workItem]);
            if (!item) throw new ApiError('not_found');
            const claim = sql.get<{ user_id: string }>(
              'SELECT user_id FROM work_item_locations WHERE work_item_id=? AND released_at IS NULL', [workItem]);
            if (item.owner_id !== user && item.executor_id !== user && claim?.user_id !== user) throw new ApiError('forbidden');
            if (task.cave_id && item.cave_id !== task.cave_id) throw new ApiError('forbidden', { reason: 'work_item_cave_mismatch' });
            if (grant.work_item_id && grant.work_item_id !== workItem) throw new ApiError('forbidden', { reason: 'work_item_mismatch' });
          }
          if (!grant.device_id) {
            if (sql.get('SELECT 1 FROM task_delegations WHERE device_id=? AND session_id=?',[device,sid])) throw new ApiError('conflict');
            sql.run('UPDATE task_delegations SET device_id=?,session_id=?,workspace_id=?,work_item_id=? WHERE id=?',
              [device,sid,workspace,workItem,grant.id]);
            if (self) {
              sql.run('UPDATE lntn_self_requests SET revision=revision+1,updated_at=?,launch_attempt=? WHERE id=?',[iso(at),field(body.attempt_id,'attempt_id'),self.id]);
              sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
                ['aud_'+ulid(),user,'lntn.self.bound',self.id,JSON.stringify({delegation_id:grant.id,workspace_id:workspace}),iso(at)]);
            }
          }
          const boundItem = grant.work_item_id ?? workItem;
          if (boundItem && !grant.work_item_id) {
            sql.run('UPDATE task_delegations SET work_item_id=? WHERE id=?', [boundItem, grant.id]);
          }
          return c.json({id:grant.id,...(self ? {self_request_id:task.id} : {task_id:task.id}),title:task.title,description:task.description,
            session_id:sid,agent:grant.agent,device_id:device,...(boundItem && {work_item_id:boundItem}),
            ...(workspace && task.cave_id && { workspace_id: workspace,
              cave: readCaveContext(sql,task.cave_id,user,iso(at),{ purpose:'delegation.bind',delegation_id:grant.id }) })});
        }
        if (!grant.device_id) throw new ApiError('forbidden');
        requireBoundWorkspace(sql,task.cave_id,grant,user,device);
        const native = sessionId(body.native_session_id,'native_session_id');
        if (grant.native_session_id && grant.native_session_id !== native) throw new ApiError('forbidden');
        const model = field(body.model_id,'model_id');
        if (!JSON.parse(scope(sql,user)!.allowed_models_json).includes(model)) throw new ApiError('forbidden');
        const request = field(body.request_id,'request_id');
        const nonce = sessionId(body.reservation_nonce,'reservation_nonce');
        const lease = field(body.lease_id,'lease_id');
        const held = int(body.reserved_milli,'reserved_milli',1);
        const liveLease = sql.get(`SELECT 1 FROM leases WHERE id=? AND device_id=? AND user_id=?
          AND status='active' AND expires_at>?`,[lease,device,user,iso(at)]);
        if (!liveLease) throw new ApiError('forbidden',{reason:'inactive_lease'});
        const stamp = iso(at);
        if (readReservation(sql,device,request,stamp)) throw new ApiError('conflict');
        const { used_milli,reserved_milli } = reservationAmounts(sql,grant);
        if (held > grant.budget_milli-used_milli-reserved_milli) throw new ApiError('forbidden',{reason:'task_budget_exhausted'});
        // The lease's per-model allocation is the hard ceiling the contract
        // moves the task budget into; a request may not claim more of it than
        // the lease itself still has.
        const remaining = leaseRemaining(sql,lease,model);
        if (remaining !== null && held > remaining) throw new ApiError('forbidden',{reason:'task_budget_exhausted'});
        if (!grant.native_session_id) {
          if (sql.get('SELECT 1 FROM task_delegations WHERE device_id=? AND native_session_id=?',[device,native])) throw new ApiError('conflict');
          sql.run('UPDATE task_delegations SET native_session_id=? WHERE id=?',[native,grant.id]);
        }
        writeReservation(sql,device,request,{delegation_id:grant.id,device_id:device,native_session_id:native,
          model_id:model,lease_id:lease,reserved_milli:held,nonce,state:'held'},at);
        return c.json({request_id:request});
      });
    };
  }
  app.post(deviceBase+'/cancel-unstarted', async c => {
    const actor = deviceActor(store,c,opts.now());
    const body = await json(c);
    const sid = sessionId(body.session_id,'session_id');
    const nonce = sessionId(body.reservation_nonce,'reservation_nonce');
    const request = field(body.request_id,'request_id');
    return store.tenant(actor.tenant).write(sql => {
      const at = opts.now();
      const stamp = iso(at);
      const {user,device} = deviceActor(store,c,at);
      const grant = grantById(sql,c.req.param('id')!);
      const { task,self } = grantWork(sql,grant,user);
      if (task.assignee_id !== user || grant.device_id !== device || grant.session_id !== sid)
        throw new ApiError('forbidden');
      const existing = readReservation(sql,device,request,stamp);
      if (existing) {
        if (existing.delegation_id !== grant.id || existing.nonce !== nonce) throw new ApiError('conflict');
        if (usageStarted(sql,device,request)) throw new ApiError('conflict');
        if (existing.state === 'cancelled') return c.json({request_id:request});
        writeReservation(sql,device,request,{...existing,state:'cancelled'},at);
        return c.json({request_id:request});
      }
      // A retracted cave grant may release its own existing hold. Only a live grant can
      // create a new tombstone for a reservation that hasn't arrived yet.
      if (task.cave_id) {
        if (self) requireSelfExecution(store,sql,self,device,at,grant.workspace_id);
        requireTaskCave(store,opts.dataDir,sql,task.cave_id,user);
        requireBoundWorkspace(sql,task.cave_id,grant,user,device);
        if (grant.stopped_at || !mayDelegate(sql,task,user)) throw new ApiError('forbidden');
      }
      if (usageStarted(sql,device,request)) throw new ApiError('conflict');
      // The tombstone is the idempotency key itself: a reserve that arrives
      // after its cancellation finds this row and is refused.
      writeReservation(sql,device,request,{delegation_id:grant.id,device_id:device,
        native_session_id:grant.native_session_id ?? '',model_id:'',lease_id:'',reserved_milli:0,
        nonce,state:'cancelled'},at);
      return c.json({request_id:request});
    });
  });
  app.post(deviceBase+'/result', async c => {
    const actor = deviceActor(store,c,opts.now());
    const body = await json(c);
    const sid = sessionId(body.session_id,'session_id');
    const content = field(body.content,'content',16_384);
    if (!content.isWellFormed() || content.includes('\0')) invalid('content');
    const sha256 = hash(content);
    return store.tenant(actor.tenant).write(sql => {
      const at = opts.now();
      const { user,device } = deviceActor(store,c,at);
      const grant = grantById(sql,c.req.param('id')!);
      const { task,self } = grantWork(sql,grant,user);
      if (!task.both_active || task.assignee_id !== user || grant.device_id !== device || grant.session_id !== sid)
        throw new ApiError('forbidden');
      if (self) requireSelfExecution(store,sql,self,device,at,grant.workspace_id);
      requireTaskCave(store,opts.dataDir,sql,task.cave_id,user);
      requireBoundWorkspace(sql,task.cave_id,grant,user,device);
      const prior = sql.get<{sha256:string}>('SELECT sha256 FROM task_delegation_results WHERE delegation_id=?',[grant.id]);
      if (prior) {
        if (prior.sha256 !== sha256) throw new ApiError('conflict');
        return c.json({sha256});
      }
      if (!mayDelegate(sql,task,user) || grant.stopped_at || !hasReservation(sql,grant))
        throw new ApiError('forbidden');
      sql.run('INSERT INTO task_delegation_results(delegation_id,content,sha256,created_at) VALUES(?,?,?,?)',[grant.id,content,sha256,iso(at)]);
      sql.run('UPDATE task_delegations SET stopped_at=? WHERE id=?',[iso(at),grant.id]);
      if (self) sql.run('UPDATE lntn_self_requests SET revision=revision+1,updated_at=? WHERE id=?',[iso(at),task.id]);
      else {
        sql.run('UPDATE member_tasks SET revision=revision+1,updated_at=? WHERE id=?',[iso(at),task.id]);
        if (workItemWriteMode(sql) === 'v2') mirrorMemberTaskRevision(sql, task.id, task.status, task.revision + 1, iso(at), 'member_task.delegation.result');
      }
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_'+ulid(),user,self ? 'lntn.self.result' : 'member_task.delegation.result',task.id,JSON.stringify({delegation_id:grant.id,sha256}),iso(at)]);
      return c.json({sha256});
    });
  });
  app.post(deviceBase+'/prepare',deviceCommand('prepare'));
  app.post(deviceBase+'/bind',deviceCommand('bind'));
  app.post(deviceBase+'/reserve',deviceCommand('reserve'));
}
