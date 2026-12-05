import type { Hono } from 'hono';
import { ApiError, field, json } from './api';
import { deviceActor } from './device-actor';
import { progressWorkspace } from './lntn/work-attribution';
import { lntnTool } from './lntn/tooth';
import { isDraftSkill, isProgressSkill, type IssuedSkill } from './cave-package';
import type { ManagementOptions } from './management';
import { readPolicyHot } from './policy-data';
import { strictObject } from './routing-http';
import { readScopedDraft } from './lntn/drafts';
import { iso } from './credentials';
import type { Store, Transaction } from './store';
import { hasToolArtifact } from './tool-releases';

function authorizeCaveTool(store: Store, dataDir: string, db: Pick<Transaction, 'get'>, device: string,
  user: string, sessionId: string, releaseId: string, caveId: string, draft: boolean) {
  const session = db.get<{agent:string; workspace_id:string|null}>(`SELECT agent,workspace_id FROM agent_sessions
    WHERE id=? AND device_id=? AND user_id=? AND ended_at IS NULL`, [sessionId,device,user]);
  if (!session?.workspace_id) throw new ApiError('not_found');
  const policy = readPolicyHot(db,user);
  if (!policy || !JSON.parse(policy.tool_release_ids_json).includes(releaseId)
    || !JSON.parse(policy.allowed_agents_json).includes(session.agent)) throw new ApiError('forbidden');
  const release = store.system.get<IssuedSkill>(`SELECT name,version,sha256,size,delivery,agents_json FROM tool_releases
    WHERE id=? AND kind='skill' AND status='published' AND delivery IS NOT NULL
      AND ? IN (SELECT value FROM json_each(agents_json))`,
  [releaseId,session.agent]);
  if (!release || !(draft ? isDraftSkill(release) : isProgressSkill(release,session.agent)) || !hasToolArtifact(store,dataDir,release)) throw new ApiError('forbidden');
  const workspace = release.name === lntnTool.name
    ? progressWorkspace(db,sessionId,caveId,user)
    : session.workspace_id;
  if (!workspace) throw new ApiError('not_found');
  const cave = db.get<{revision:number}>(`SELECT c.revision FROM caves c
    JOIN cave_members m ON m.cave_id=c.id
    JOIN cave_workspace_bindings b ON b.user_id=m.user_id AND b.cave_id=c.id
    WHERE c.id=? AND m.user_id=? AND m.status IN ('member','creator') AND b.device_id=? AND b.workspace_id=?`,
  [caveId,user,device,workspace]);
  if (!cave) throw new ApiError('not_found');
  return cave;
}

export function caveProgressRoute(app: Hono, store: Store, opts: ManagementOptions) {
  app.post('/v1/edge/cave-progress', async c => {
    const body = strictObject(await json(c),'body',['session_id','release_id','cave_id']);
    const sessionId = field(body.session_id,'session_id');
    const releaseId = field(body.release_id,'release_id');
    const caveId = field(body.cave_id,'cave_id');
    const {tenant,device,user} = deviceActor(store,c,opts.now());
    const db = store.tenant(tenant);
    const cave = authorizeCaveTool(store,opts.dataDir,db,device,user,sessionId,releaseId,caveId,false);
    const counts = db.all<{status:string;count:number}>(`SELECT status,count(*) AS count FROM member_tasks
      WHERE cave_id=? AND (issuer_id=? OR assignee_id=?) GROUP BY status`, [caveId,user,user]);
    c.header('Cache-Control','no-store');
    return c.json({cave_id:caveId, revision:cave.revision, task_counts:Object.fromEntries(counts.map(r=>[r.status,r.count]))});
  });

  app.post('/v1/edge/lntn/draft-inspect', async c => {
    const body = strictObject(await json(c), 'body', ['session_id','release_id','cave_id','draft_id']);
    const session = field(body.session_id, 'session_id');
    const release = field(body.release_id, 'release_id');
    const cave = field(body.cave_id, 'cave_id');
    const draft = field(body.draft_id, 'draft_id');
    const actor = deviceActor(store,c,opts.now());
    const detail = await store.tenant(actor.tenant).write(sql => {
      const at = opts.now();
      const current = deviceActor(store,c,at);
      if (current.tenant !== actor.tenant || current.device !== actor.device || current.user !== actor.user) throw new ApiError('forbidden');
      authorizeCaveTool(store,opts.dataDir,sql,current.device,current.user,session,release,cave,true);
      return readScopedDraft(sql,current.user,cave,session,draft,iso(at));
    });
    c.header('Cache-Control','no-store');
    return c.json(detail);
  });

}
