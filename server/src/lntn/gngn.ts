import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json } from '../api';
import { hasLntnPackage } from '../cave-package';
import { applyCaveTemplate, insertCave } from '../caves';
import { iso } from '../credentials';
import { deviceActor } from '../device-actor';
import type { ManagementOptions } from '../management';
import { strictObject } from '../routing-http';
import type { Store, Transaction } from '../store';
import { directoryHash } from '../workspace-binding';

type Device = ReturnType<typeof deviceActor>;
type Parent = {workspace_id: string; membership: string; directory_changed: number};
type Child = {parent_cave_id:string; parent_workspace_id:string; parent_directory_id:string; child_root_hash:string; child_name:string; cave_id:string};
type ActiveChild = Child & {workspace_id:string; directory_id:string};

function mismatch(reason: string): never { throw new ApiError('conflict', {reason}); }

function digest(value:unknown, name:string) {
  const hash = directoryHash(value);
  if (!hash || hash !== value) invalid(name);
  return hash;
}

function childName(value:unknown) {
  const name = field(value,'child_name',120);
  const stem = name.split('.',1)[0]!.trimEnd();
  if (!name.isWellFormed() || name !== name.trim() || name.startsWith('.') || name.endsWith('.') ||
      /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem)) invalid('child_name');
  return name;
}

function parentWorkspace(sql:Transaction, actor:Device, cave:string, root:string, object:string) {
  const row = sql.get<Parent>(`SELECT w.id AS workspace_id, m.status AS membership,
    ((s.directory_id IS NOT NULL AND s.directory_id<>?) OR EXISTS (
      SELECT 1 FROM lntn_subcaves child WHERE child.parent_workspace_id=w.id AND child.parent_directory_id<>?
    )) AS directory_changed
    FROM workspaces w JOIN workspace_locations l ON l.workspace_id=w.id AND l.root_hash=w.canonical_root_hash
    JOIN cave_workspace_bindings b ON b.workspace_id=w.id AND b.user_id=w.user_id AND b.device_id=w.device_id
    JOIN cave_members m ON m.cave_id=b.cave_id AND m.user_id=b.user_id
    LEFT JOIN lntn_subcaves s ON s.workspace_id=w.id
    WHERE b.cave_id=? AND l.device_id=? AND l.user_id=? AND l.root_hash=? AND m.status IN ('creator','member')`,
    [object,object,cave,actor.device,actor.user,root]);
  if (!row) throw new ApiError('not_found', {reason:'bound_parent_cave_required'});
  if (row.directory_changed) mismatch('parent_directory_changed');
  return row;
}

function enable(sql:Transaction, actor:Device, cave:string, at:string) {
  const current = sql.get<Parameters<typeof applyCaveTemplate>[2]>(
    'SELECT id,template,template_version,revision FROM caves WHERE id=?',[cave])!;
  if (applyCaveTemplate(sql,actor.user,current,'review',at)) {
    sql.run('UPDATE caves SET revision=revision+1 WHERE id=?',[cave]);
  }
  const first = sql.run('INSERT INTO gngn_workflows(cave_id,enabled_by,enabled_at) VALUES(?,?,?) ON CONFLICT(cave_id) DO NOTHING',
    [cave,actor.user,at]);
  if (first.changes) sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
    ['aud_'+ulid(),actor.user,'gngn.enable',cave,JSON.stringify({device_id:actor.device}),at]);
}

// Native ingestion can create a workspace between writing the marker and committing /start.
// Accept that exact, otherwise unbound location; never adopt an existing bound workspace or alias.
function unboundLocation(sql:Transaction, actor:Device, root:string) {
  const row = sql.get<{id:string; canonical_root_hash:string|null; bound:number}>(`SELECT w.id,w.canonical_root_hash,
    EXISTS(SELECT 1 FROM cave_workspace_bindings b WHERE b.workspace_id=w.id) AS bound
    FROM workspace_locations l JOIN workspaces w ON w.id=l.workspace_id
    WHERE l.device_id=? AND l.user_id=? AND l.root_hash=?`, [actor.device,actor.user,root]);
  if (row && (row.canonical_root_hash!==root || row.bound)) mismatch('child_location_in_use');
  return row?.id;
}

function task(sql:Transaction, actor:Device, cave:string, parent:string, parentObject:string, name:string, root:string,
  activation:{id:string;object:string} | null, at:string) {
  const location = [parent,name,actor.device,actor.user,root];
  const active = sql.get<ActiveChild>(`SELECT * FROM lntn_subcaves WHERE
    (parent_workspace_id=? AND child_name=?) OR (device_id=? AND user_id=? AND child_root_hash=?)`,location);
  if (active) {
    if (active.parent_cave_id!==cave || active.parent_workspace_id!==parent || active.child_root_hash!==root ||
        active.child_name!==name || active.parent_directory_id!==parentObject || (activation && (active.cave_id!==activation.id || active.directory_id!==activation.object))) {
      mismatch('child_location_in_use');
    }
    if (!sql.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('creator','member')",
      [active.cave_id,actor.user])) throw new ApiError('not_found');
    if (!sql.get('SELECT 1 FROM gngn_workflows WHERE cave_id=?',[active.cave_id])) mismatch('workflow_disabled');
    return {cave_id:active.cave_id,parent_cave_id:cave,parent_workspace_id:parent,workspace_id:active.workspace_id,enabled:true};
  }
  const known = unboundLocation(sql,actor,root);
  const intent = sql.get<{cave_id:string}>(`SELECT cave_id FROM lntn_subcave_intents WHERE
    parent_cave_id=? AND parent_workspace_id=? AND parent_directory_id=? AND child_name=? AND child_root_hash=?`,[cave,parent,parentObject,name,root]);
  if (!activation) {
    const id = intent?.cave_id ?? 'cav_'+ulid();
    if (!intent) sql.run(`INSERT INTO lntn_subcave_intents
      (cave_id,parent_cave_id,parent_workspace_id,device_id,user_id,parent_directory_id,child_name,child_root_hash) VALUES(?,?,?,?,?,?,?,?)`,
      [id,cave,parent,actor.device,actor.user,parentObject,name,root]);
    return {cave_id:id,parent_cave_id:cave,parent_workspace_id:parent,enabled:false};
  }

  if (!intent || intent.cave_id!==activation.id) mismatch('prepare_required');
  if (sql.get('SELECT 1 FROM lntn_subcaves WHERE device_id=? AND user_id=? AND directory_id=?',
    [actor.device,actor.user,activation.object])) mismatch('child_location_in_use');
  const workspace = known ?? 'wsp_'+crypto.randomUUID().replaceAll('-','');
  if (!known) {
    sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
      [workspace,actor.device,actor.user,name,root]);
    sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',
      [actor.device,actor.user,root,workspace]);
  }
  const id = insertCave(sql,{owner:actor.user,title:name,template:'review',occurredAt:at,at},intent.cave_id);
  sql.run('INSERT INTO cave_workspace_bindings(cave_id,user_id,workspace_id,device_id,created_at) VALUES(?,?,?,?,?)',
    [id,actor.user,workspace,actor.device,at]);
  enable(sql,actor,id,at);
  sql.run(`INSERT INTO lntn_subcaves(cave_id,parent_cave_id,parent_workspace_id,workspace_id,device_id,user_id,
    parent_directory_id,child_name,child_root_hash,directory_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [id,cave,parent,workspace,actor.device,actor.user,parentObject,name,root,activation.object,at]);
  sql.run('DELETE FROM lntn_subcave_intents WHERE cave_id=?',[id]);
  return {cave_id:id,parent_cave_id:cave,parent_workspace_id:parent,workspace_id:workspace,enabled:true};
}

export function gngnRoutes(app:Hono, store:Store, opts:ManagementOptions) {
  function device(c:Context, at:number) {
    const actor = deviceActor(store,c,at);
    if (c.req.header('X-OneX-Device-Id')!==actor.device) mismatch('device_mismatch');
    return actor;
  }

  for (const phase of ['prepare','start'] as const) {
    app.post('/v1/edge/lntn/gngn/'+phase, async c => {
      const initial = device(c,opts.now());
      const body = await json(c);
      const scope = body.scope;
      if (scope!=='cave' && scope!=='task') invalid('scope');
      strictObject(body,'body',['scope','parent_cave_id','parent_root_hash','parent_directory_id',
        ...(scope==='task'?['child_name','child_root_hash',...(phase==='start'?['cave_id','directory_id']:[])]:[])]);
      const cave = field(body.parent_cave_id,'parent_cave_id');
      const root = digest(body.parent_root_hash,'parent_root_hash'), object = digest(body.parent_directory_id,'parent_directory_id');
      const receipt = await store.tenant(initial.tenant).write(sql => {
        const now = opts.now(), actor = device(c,now), at = iso(now);
        if (!hasLntnPackage(store,store.dir,sql,actor.user)) throw new ApiError('forbidden');
        const parent = parentWorkspace(sql,actor,cave,root,object);
        if (scope==='cave') {
          if (parent.membership!=='creator') throw new ApiError('forbidden');
          if (phase==='start') enable(sql,actor,cave,at);
          const ancestor = sql.get<{parent_cave_id:string}>(`SELECT s.parent_cave_id FROM lntn_subcaves s
            JOIN cave_members m ON m.cave_id=s.parent_cave_id
            WHERE s.cave_id=? AND m.user_id=? AND m.status IN ('creator','member')`,[cave,actor.user]);
          const enabled = !!sql.get('SELECT 1 FROM gngn_workflows WHERE cave_id=?',[cave]);
          return {cave_id:cave,parent_cave_id:ancestor?.parent_cave_id ?? null,workspace_id:parent.workspace_id,enabled};
        }
        const name = childName(body.child_name), childRoot = digest(body.child_root_hash,'child_root_hash');
        if (root===childRoot) invalid('child_root_hash');
        const activation = phase==='start' ? {id:field(body.cave_id,'cave_id'),object:digest(body.directory_id,'directory_id')} : null;
        if (activation?.object===object) invalid('directory_id');
        return task(sql,actor,cave,parent.workspace_id,object,name,childRoot,activation,at);
      });
      c.header('Cache-Control','no-store');
      return c.json(receipt);
    });
  }
}
