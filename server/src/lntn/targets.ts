import { ApiError, field, invalid } from '../api';
import { agentDigest, allowedAgentReleases, memberReleaseOffers } from '../agent-catalog';
import { hasLntnPackage, requireTaskCave } from '../cave-package';
import { iso } from '../credentials';
import { readHead, readPolicyHot } from '../policy-data';
import { strictObject } from '../routing-http';
import type { Store, Transaction } from '../store';
import { directoryHash } from '../workspace-binding';
import hosts from './host-qualifications.json';

type Reader = Pick<Transaction, 'get' | 'all'>;
type DirectoryIdentity = {root_hash:string;directory_id:string;cave_id?:string};
export type ReportedRelease = {id:string;version:string;sha256:string};
type Release = ReportedRelease & {agent:'codex'};
type TargetRef = {device_id:string;snapshot_id:string;relative_path:string;cave_id:string};

export function snapshotEpoch(store: Store, sql: Reader, user: string) {
  if (!hasLntnPackage(store,store.dir,sql,user)) throw new ApiError('forbidden');
  const head = readHead(sql)!;
  return head.platform_revision + '/' + head.policy_revision;
}

export function parseRelease(value: unknown): ReportedRelease | null {
  if (value == null) return null;
  const row = strictObject(value,'codex_release',['id','version','sha256']);
  const id = field(row.id,'id'), version = field(row.version,'version');
  if (typeof row.sha256 !== 'string' || !agentDigest.test(row.sha256)) invalid('sha256');
  return {id,version,sha256:row.sha256};
}

export function parseRoots(names: string[], value: unknown) {
  if (value === undefined) return {};
  const entries = strictObject(value,'root_hashes',names);
  const paths = new Set<string>(), inodes = new Set<string>();
  return Object.fromEntries(Object.entries(entries).map(([name,raw]) => {
    const row = strictObject(raw,'root_hashes',['root_hash','directory_id','cave_id']);
    const root = directoryHash(row.root_hash), directory = directoryHash(row.directory_id);
    if (!root || root !== row.root_hash || paths.has(root)) invalid('root_hash');
    if (!directory || directory !== row.directory_id || inodes.has(directory)) invalid('directory_id');
    paths.add(root);
    inodes.add(directory);
    const cave = row.cave_id;
    if (cave != null && (typeof cave !== 'string' || !/^cav_[0-9A-HJKMNP-TV-Z]{26}$/.test(cave))) invalid('cave_id');
    return [name,{root_hash:root,directory_id:directory,...(cave && {cave_id:cave})}];
  }));
}

export function currentTargetRelease(store: Store, sql: Reader, user: string, deviceId: string, at: number,
  expected?: ReportedRelease): Release | null {
  if (!hasLntnPackage(store,store.dir,sql,user)) return null;
  const dev = sql.get<{os:string;arch:string;codex_json:string|null}>(`SELECT d.os,d.arch,s.codex_json FROM devices d
    LEFT JOIN lntn_directory_snapshots s ON s.device_id=d.id AND s.user_id=d.user_id
    WHERE d.user_id=? AND d.id=? AND d.status='active' AND d.token_expires_at>?`,[user,deviceId,iso(at)]);
  if (!dev) return null;
  const claim: ReportedRelease | null = expected ?? JSON.parse(dev.codex_json ?? 'null');
  if (!claim || !hosts.some(host=>host.delegation && host.agent==='codex' && host.os===dev.os && host.arch===dev.arch &&
    host.version===claim.version && host.sha256===claim.sha256)) return null;
  const policy = readPolicyHot(sql,user);
  const releases = allowedAgentReleases(store,store.dir,policy,dev.os,dev.arch,true,{},memberReleaseOffers(sql,user));
  const match = releases.find(r=>r.agent==='codex' && r.id===claim.id && r.version===claim.version && r.sha256===claim.sha256);
  return match ? {id:match.id,agent:'codex',sha256:match.sha256,version:match.version} : null;
}

// The same selection logic serves the member picker and the write transaction.
export function executionCandidates(store: Store, sql: Reader, user: string, deviceId: string, snapshot: string,
  cave: string, at: number) {
  const epoch = snapshotEpoch(store,sql,user);
  requireTaskCave(store,store.dir,sql,cave,user);
  const dev = sql.get<{name:string}>(`SELECT name FROM devices WHERE id=? AND user_id=? AND status='active' AND token_expires_at>?`,
    [deviceId,user,iso(at)]);
  if (!dev) throw new ApiError('not_found');
  const row = sql.get<{root_name:string;roots_json:string;names_json:string}>(`SELECT root_name,roots_json,names_json FROM lntn_directory_snapshots
    WHERE device_id=? AND user_id=? AND snapshot_id=? AND policy_epoch=? AND expires_at>? AND root_name IS NOT NULL`,
    [deviceId,user,snapshot,epoch,iso(at)]);
  if (!row) throw new ApiError('conflict',{reason:'directory_snapshot_changed'});
  const release = currentTargetRelease(store,sql,user,deviceId,at);
  const roots:Record<string,DirectoryIdentity> = JSON.parse(row.roots_json);
  const names:string[] = JSON.parse(row.names_json);
  const spaces = sql.all<{root_hash:string; canonical_root_hash:string|null; workspace_id:string; bound:number; other:number}>(`SELECT l.root_hash,w.canonical_root_hash,w.id AS workspace_id,
    EXISTS(SELECT 1 FROM cave_workspace_bindings b WHERE b.workspace_id=w.id AND b.cave_id=?) AS bound,
    EXISTS(SELECT 1 FROM cave_workspace_bindings b WHERE b.workspace_id=w.id AND b.cave_id<>?) AS other
    FROM workspace_locations l JOIN workspaces w ON w.id=l.workspace_id
    WHERE l.device_id=? AND l.user_id=? AND l.root_hash IN
    (SELECT json_extract(value,'$.root_hash') FROM json_each(?))`,[cave,cave,deviceId,user,row.roots_json]);
  const byRoot = new Map(spaces.map(w=>[w.root_hash,w]));
  return {device_name:dev.name,root_name:row.root_name,agent_release:release,items:names.map(name=>{
    const entry = Object.hasOwn(roots,name) ? roots[name] : undefined;
    const space = entry && byRoot.get(entry.root_hash);
    const incompatible = (entry?.cave_id && entry.cave_id !== cave) || (space && (space.canonical_root_hash !== entry?.root_hash || (space.other && !space.bound)));
    const selectable = !!release && !!entry && !incompatible;
    const binding:'unavailable'|'bound'|'needs_binding' = !selectable ? 'unavailable' : space?.bound && entry.cave_id===cave ? 'bound' : 'needs_binding';
    return {name,relative_path:name,workspace_id:space?.workspace_id ?? null,...(entry && {
      root_hash:entry.root_hash,directory_id:entry.directory_id}),binding,actions:selectable ? ['select'] : []};
  })};
}

export function resolveExecutionTarget(store: Store, sql: Reader, user: string, ref: TargetRef, at: number) {
  const page = executionCandidates(store,sql,user,ref.device_id,ref.snapshot_id,ref.cave_id,at);
  const candidate = page.items.find(item=>item.relative_path===ref.relative_path);
  if (!candidate) throw new ApiError('conflict',{reason:'directory_snapshot_changed'});
  if (!candidate.actions.includes('select') || !page.agent_release || !candidate.root_hash || !candidate.directory_id) {
    throw new ApiError('forbidden',{reason:'target_unavailable'});
  }
  return {device_id:ref.device_id,snapshot_id:ref.snapshot_id,cave_id:ref.cave_id,relative_path:ref.relative_path,
    device_name:page.device_name,root_name:page.root_name,root_hash:candidate.root_hash,directory_id:candidate.directory_id,workspace_id:candidate.workspace_id,
    binding:candidate.binding,agent_release:page.agent_release};
}
