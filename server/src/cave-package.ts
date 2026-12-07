import type { MiddlewareHandler } from 'hono';
import { ApiError } from './api';
import { caveTool, issuedCaveSkillSha, legacyCaveTool, progressArtifactSha, progressTool } from './dongtian/tooth';
import { lntnArtifactSha, lntnTool, lntnDraftArtifactSha, lntnDraftTool, lntnWorkflowArtifactSha, lntnWorkflowTool } from './lntn/tooth';
import { pagination, tenantActor, type ManagementOptions } from './management';
import { readPolicyHot } from './policy-data';
import type { Store, Transaction } from './store';
import { hasToolArtifact } from './tool-releases';

type Reader = Pick<Transaction, 'get'>;

export type IssuedSkill = { name: string; version: string; sha256: string; size: number; delivery: string; agents_json: string };

function matchesLntn(skill: IssuedSkill, tool: typeof lntnTool, sha: string) {
  return skill.name === tool.name && skill.version === tool.version
    && skill.sha256 === sha && skill.delivery === tool.delivery
    && (JSON.parse(skill.agents_json) as string[]).every(agent => tool.agents.includes(agent));
}

export function isDraftSkill(skill: IssuedSkill) {
  return matchesLntn(skill, lntnDraftTool, lntnDraftArtifactSha) || matchesLntn(skill, lntnWorkflowTool, lntnWorkflowArtifactSha);
}

// The workflow skill is the one that carries the L1 verbs; the older draft-only
// skill can read an inspected draft but must not write work items.
export function isWorkflowSkill(skill: IssuedSkill) {
  return matchesLntn(skill, lntnWorkflowTool, lntnWorkflowArtifactSha);
}

function isLntn(skill: IssuedSkill) {
  return matchesLntn(skill, lntnTool, lntnArtifactSha) || isDraftSkill(skill);
}

function isLegacyCave(skill: IssuedSkill) {
  if (skill.name !== caveTool.name) return false;
  if (skill.version === progressTool.version) return skill.sha256 === progressArtifactSha;
  return (skill.version === legacyCaveTool.version || skill.version === caveTool.version)
    && skill.sha256 === issuedCaveSkillSha;
}

export function isProgressSkill(skill: IssuedSkill, agent: string) {
  if (skill.name === lntnTool.name) return isLntn(skill) && (JSON.parse(skill.agents_json) as string[]).includes(agent);
  return skill.name === progressTool.name && skill.version === progressTool.version
    && skill.sha256 === progressArtifactSha && skill.delivery === progressTool.delivery
    && progressTool.agents.includes(agent);
}

function hasIssuedSkill(store: Store, dataDir: string, sql: Reader, user: string, matches: (skill: IssuedSkill) => boolean) {
  const policy = readPolicyHot(sql, user);
  if (!policy) return false;
  // The member web app can operate without any executable host assigned.
  const releases = store.system.all<IssuedSkill>(`SELECT name,version,sha256,size,delivery,agents_json FROM tool_releases
    WHERE kind='skill' AND status='published' AND delivery IS NOT NULL
      AND id IN (SELECT value FROM json_each(?))`, [policy.tool_release_ids_json]);
  return releases.some(release => matches(release) && hasToolArtifact(store,dataDir,release));
}

export function hasLntnPackage(store: Store, dataDir: string, sql: Reader, user: string) {
  return hasIssuedSkill(store, dataDir, sql, user, isLntn);
}

export function hasCavePackage(store: Store, dataDir: string, sql: Reader, user: string) {
  return hasIssuedSkill(store, dataDir, sql, user, skill => isLntn(skill) || isLegacyCave(skill));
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
