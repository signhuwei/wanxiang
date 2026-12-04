import type { MiddlewareHandler } from 'hono';
import { ApiError } from './api';
import { caveTool, issuedCaveSkillSha, legacyCaveTool, progressArtifactSha, progressTool } from './dongtian/tooth';
import { pagination, tenantActor, type ManagementOptions } from './management';
import { readPolicyHot } from './policy-data';
import type { Store, Transaction } from './store';
import { hasToolArtifact } from './tool-releases';

type Reader = Pick<Transaction, 'get'>;

export function hasCavePackage(store: Store, dataDir: string, sql: Reader, user: string) {
  const policy = readPolicyHot(sql, user);
  if (!policy) return false;
  // A human can use the member web app with no model or Agent assigned.
  // Agent launch still applies the ordinary Tooth device and Agent eligibility checks.
  const releases = store.system.all<{sha256: string; size: number}>(`SELECT sha256,size FROM tool_releases
    WHERE kind=? AND name=? AND ((version IN (?,?) AND sha256=?) OR (version=? AND sha256=?))
      AND status='published' AND delivery IS NOT NULL
      AND id IN (SELECT value FROM json_each(?))`,
  [caveTool.kind,caveTool.name,legacyCaveTool.version,caveTool.version,issuedCaveSkillSha,
    progressTool.version,progressArtifactSha,policy.tool_release_ids_json]);
  return releases.some(release => hasToolArtifact(store,dataDir,release));
}

export function requireCavePackage(store: Store, dataDir: string, sql: Reader, user: string) {
  if (!hasCavePackage(store, dataDir, sql, user)) throw new ApiError('forbidden');
}

export function requireTaskCave(store: Store, dataDir: string, sql: Reader, cave: string | null, user: string) {
  if (!cave) return;
  if (!sql.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('creator','member')", [cave,user])) {
    throw new ApiError('not_found');
  }
  requireCavePackage(store, dataDir, sql, user);
}

export function cavePackageAccess(store: Store, opts: ManagementOptions): MiddlewareHandler {
  return async (c, next) => {
    const { db, userId } = tenantActor(store, c, opts.now());
    if (hasCavePackage(store, opts.dataDir, db, userId)) return next();
    if (c.req.method === 'GET' && c.req.path === '/v1/caves') return c.json(pagination(c).page([], 0));
    throw new ApiError('forbidden');
  };
}
