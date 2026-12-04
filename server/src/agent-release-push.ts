import type { Hono } from 'hono';
import { ulid } from 'ulid';
import {
  agentTarget, hasReleaseArtifacts, qualifiedDesktopRelease, requiresDesktopQualification,
  type AgentPin, type AgentPolicy, type AgentRelease,
} from './agent-catalog';
import { ApiError, invalid, json, operation } from './api';
import { readContract } from './capability-data';
import { iso } from './credentials';
import { expectRevision, platformActor, type ManagementOptions } from './management';
import { calculatePolicy, publishProjection, readHead, readProfile, readSignature, saveProfile, type Effective } from './policy-data';
import { resourceDisplay, valueFor, type PolicyReader } from './policy-types';
import { insertSalesRateSnapshots, readSalesRateSnapshots } from './sales-rate-snapshots';
import { readSignedPools, writeSignedPools } from './signed-routing-pools';
import type { Store, Transaction } from './store';

function readyRelease(store: Store, dataDir: string, id: string) {
  const row = store.system.get<AgentRelease>('SELECT * FROM agent_releases WHERE id = ?', [id]);
  if (!row) throw new ApiError('not_found');
  if (row.status !== 'active' || (requiresDesktopQualification(row.agent) && !qualifiedDesktopRelease(row))
    || !hasReleaseArtifacts(store, dataDir, row)) {
    throw new ApiError('conflict', { reason: 'release_not_ready' });
  }
  return row;
}

// Vendor versions include four-part builds as well as SemVer. Unknown formats may be assigned manually.
function versionOrder(left: string, right: string): number | null {
  const pattern = /^(\d+(?:\.\d+)*)(?:-([a-zA-Z0-9.-]+))?(?:\+[a-zA-Z0-9.-]+)?$/;
  const a = pattern.exec(left);
  const b = pattern.exec(right);
  if (!a || !b) return null;

  function compareFields(left: string, right: string) {
    const first = left.split('.'), second = right.split('.');
    for (let index = 0; index < Math.min(first.length, second.length); index++) {
      const x = first[index]!, y = second[index]!;
      if (x === y) continue;
      const numericX = /^\d+$/.test(x), numericY = /^\d+$/.test(y);
      if (numericX && numericY) {
        const numberX = BigInt(x), numberY = BigInt(y);
        if (numberX !== numberY) return numberX > numberY ? 1 : -1;
      } else if (numericX !== numericY) {
        return numericX ? -1 : 1;
      } else {
        return x > y ? 1 : -1;
      }
    }
    return first.length - second.length;
  }

  const core = compareFields(a[1]!, b[1]!);
  if (core) return core;
  if (a[2] && b[2]) return compareFields(a[2], b[2]);
  return Number(!a[2]) - Number(!b[2]);
}

type FamilyRelease = { id: string; version: string; status: string; manual: number };
type Recipient = { userId: string; exact: boolean; sourcePin: string };

function releaseFamily(store: Store, release: AgentRelease) {
  const rows = store.system.all<FamilyRelease>(`SELECT r.id, r.version, r.status, m.release_id IS NOT NULL AS manual
    FROM agent_releases r LEFT JOIN manual_agent_releases m ON m.release_id = r.id
    WHERE r.agent = ? AND r.os = ? AND r.arch = ?`, [release.agent, release.os, release.arch]);
  return rows.map(row => ({ ...row, order: versionOrder(row.version, release.version) }));
}

function recipients(db: PolicyReader, release: AgentRelease, family: ReturnType<typeof releaseFamily>) {
  const head = readHead(db);
  const legacyContract = head ? null : readContract(db);
  const members = db.all<{ user_id: string; hot: string | null }>(`SELECT m.user_id, json_extract(p.document_json, '$.hot') hot
    FROM members m LEFT JOIN policy_effective p ON p.scope = 'member' AND p.subject_id = m.user_id
    WHERE m.status = 'active'`);
  const offers = db.all<{ member_id: string; release_id: string; source_pin: string }>(`SELECT member_id, release_id, source_pin
    FROM agent_release_offers WHERE release_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(family.map(row => row.id))]);
  const offersByMemberAndPin = new Map<string, Set<string>>();
  for (const offer of offers) {
    const key = offer.member_id + '/' + offer.source_pin;
    const ids = offersByMemberAndPin.get(key) ?? new Set<string>();
    ids.add(offer.release_id);
    offersByMemberAndPin.set(key, ids);
  }

  const pending: Recipient[] = [];
  const predecessors = new Set<string>();
  const target = agentTarget(release);
  for (const member of members) {
    const policy: AgentPolicy | null = head ? (member.hot ? JSON.parse(member.hot) : null) : legacyContract;
    if (!policy || policy.lease_budget_milli <= 0) continue;
    const agents: string[] = JSON.parse(policy.allowed_agents_json);
    if (!agents.includes(release.agent)) continue;

    const pins: AgentPin[] = JSON.parse(policy.agent_release_pins_json);
    const pin = pins.find(row => agentTarget(row) === target);
    const offered = offersByMemberAndPin.get(member.user_id + '/' + (pin?.id ?? ''));
    const exact: Set<string> | null = policy.release_ids_json == null ? null : new Set(JSON.parse(policy.release_ids_json));
    // Disabled or evicted predecessors still identify the release signed for this member.
    const prior = family.filter(row => {
      if (exact && !exact.has(row.id)) return false;
      if (pin) return pin.id === row.id || offered?.has(row.id);
      return exact !== null || offered?.has(row.id) || (!row.manual && row.status === 'active');
    });
    if (prior.some(row => row.id === release.id || row.order === null || row.order >= 0)) continue;
    if (!prior.length && (exact || pin)) continue;

    for (const row of prior) predecessors.add(row.id);
    pending.push({ userId: member.user_id, exact: exact !== null, sourcePin: pin?.id ?? '' });
  }
  return { pending, predecessors };
}

function extendReleaseSelections(
  store: Store, sql: Transaction, tenant: string, release: AgentRelease, predecessors: Set<string>,
  users: Set<string>, actor: string, at: number,
) {
  const head = readHead(sql);
  const signature = head && readSignature(sql, head.platform_revision);
  const clause = signature?.entries.find(entry => entry.definition.binding?.adapter === 'access.releases');
  if (!head || !signature || !clause || !Array.isArray(clause.signed_value)) {
    throw new ApiError('conflict', { reason: 'release_signature_missing' });
  }
  let platformRevision = head.platform_revision;
  if (!clause.signed_value.includes(release.id)) {
    const value = valueFor(clause.definition.schema, [...clause.signed_value, release.id], 'access.releases');
    platformRevision = sql.get<{ next: number }>('SELECT max(revision) + 1 AS next FROM policy_signatures')!.next;
    signature.revision = platformRevision;
    signature.reason = 'Agent update: ' + release.agent + ' ' + release.version;
    signature.issued_by = actor;
    signature.issued_at = iso(at);
    clause.adjustment = value;
    clause.signed_value = value;
    clause.display = resourceDisplay(store.system, clause.definition, clause.base_value, value);
    sql.run('INSERT INTO policy_signatures (revision, reason, issued_by, issued_at, entries_json) VALUES (?, ?, ?, ?, ?)',
      [platformRevision, signature.reason, actor, signature.issued_at, JSON.stringify(signature.entries)]);
    insertSalesRateSnapshots(sql, platformRevision, signature.issued_at, readSalesRateSnapshots(sql, head.platform_revision));
    writeSignedPools(sql, platformRevision, readSignedPools(sql, head.platform_revision));
  }

  // Add the new version to explicit selections along an eligible employee's tenant/group/member lineage.
  const eligibleGroups = new Set<string>();
  const effectiveRows = sql.all<{ document_json: string }>('SELECT document_json FROM policy_effective')
    .map(row => JSON.parse(row.document_json) as Effective);
  for (const row of effectiveRows) {
    if (row.scope !== 'member' || !users.has(row.subject_id)) continue;
    for (const group of row.groups) eligibleGroups.add(group.id);
  }
  const ref = clause.clause_ref;
  for (const row of effectiveRows) {
    if (row.scope === 'member' && !users.has(row.subject_id)) continue;
    if (row.scope === 'group' && !eligibleGroups.has(row.subject_id)) continue;
    const entry = row.entries.find(entry => entry.clause_ref.id === ref.id);
    if (!entry || entry.source.scope !== row.scope || entry.source.subject_id !== row.subject_id) continue;
    const releases = entry.effective_value;
    if (!Array.isArray(releases) || releases.includes(release.id) || !releases.some(id => predecessors.has(id))) continue;

    const profile = readProfile(sql, row.scope, row.subject_id);
    const value = valueFor(clause.definition.schema, [...releases, release.id], 'access.releases');
    profile.selections = [...profile.selections.filter(choice => choice.clause_ref.id !== ref.id), { clause_ref: ref, value }];
    // Extend a revoked selection from its retained effective slice, preserving earlier revocations.
    const selectionKey = 'selection:' + ref.id;
    if (profile.revoked.includes(selectionKey)) profile.retained[selectionKey] = value;
    profile.revision++;
    saveProfile(sql, profile, platformRevision, actor, at);
  }
  publishProjection(sql, calculatePolicy(sql, tenant, signature), {
    platform_revision: platformRevision, policy_revision: Math.max(platformRevision, head.policy_revision + 1),
  }, actor, at);
}

function grantUpdates(store: Store, sql: Transaction, tenant: string, release: AgentRelease, actor: string, at: number) {
  const { pending, predecessors } = recipients(sql, release, releaseFamily(store, release));
  if (!pending.length) return 0;
  const exactUsers = new Set(pending.filter(member => member.exact).map(member => member.userId));
  if (exactUsers.size) extendReleaseSelections(store, sql, tenant, release, predecessors, exactUsers, actor, at);
  for (const member of pending) {
    if (member.exact) continue;
    sql.run('INSERT OR IGNORE INTO agent_release_offers (member_id, release_id, source_pin) VALUES (?, ?, ?)',
      [member.userId, release.id, member.sourcePin]);
  }
  const head = readHead(sql);
  if (head) {
    sql.run(`INSERT INTO policy_notices (id, policy_revision, kind, title, at, user_ids_json)
      VALUES (?, ?, 'policy_changed', ?, ?, ?)`, ['pch_' + ulid(), head.policy_revision,
      'Agent 更新可用 ' + release.agent + ' ' + release.version, iso(at), JSON.stringify(pending.map(member => member.userId))]);
  }
  sql.run('INSERT INTO audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
    ['aud_' + ulid(), actor, 'agent_release.push', release.id, JSON.stringify({ members: pending.length, revision: release.revision }), iso(at)]);
  return pending.length;
}

export function agentReleasePushRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const path = '/v1/platform/agent-releases/:id';
  const activeTenants = () => store.system.all<{ id: string }>("SELECT id FROM tenants WHERE status = 'active' ORDER BY id");

  app.get(path + '/push-preview', async c => {
    platformActor(store, c, opts.now());
    const release = readyRelease(store, opts.dataDir, c.req.param('id')!);
    const family = releaseFamily(store, release);
    let eligibleMembers = 0, eligibleTenants = 0;
    for (const tenant of activeTenants()) {
      const count = recipients(store.tenant(tenant.id), release, family).pending.length;
      eligibleMembers += count;
      if (count) eligibleTenants++;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return c.json({ release_id: release.id, revision: release.revision, eligible_members: eligibleMembers, eligible_tenants: eligibleTenants });
  });

  app.post(path + '/push', async c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const body = await json(c);
    const id = c.req.param('id')!;
    const op = operation(c, opts.codeSecret, at, actor, body);
    if (!op.key) invalid('Idempotency-Key');
    const cached = op.read(store.system);
    if (cached) return cached;
    function checkRelease() {
      if (!store.system.get('SELECT 1 FROM platform_admins WHERE user_id = ?', [actor])) throw new ApiError('forbidden');
      const release = readyRelease(store, opts.dataDir, id);
      expectRevision(body.revision, release.revision);
      return release;
    }

    const release = checkRelease();
    let affectedMembers = 0, affectedTenants = 0;
    // Commit grants and their receipt together per tenant. A retry can finish a partially completed rollout.
    for (const tenant of activeTenants()) {
      const receipt = await store.tenant(tenant.id).write(sql => {
        const saved = op.read(sql);
        if (saved) return saved;
        checkRelease();
        const active = store.system.get("SELECT 1 FROM tenants WHERE id = ? AND status = 'active'", [tenant.id]);
        const affected = active ? grantUpdates(store, sql, tenant.id, release, actor, at) : 0;
        return op.complete(sql, { status: 200, payload: { affected } });
      });
      const { affected } = await receipt.json() as { affected: number };
      if (affected) {
        affectedMembers += affected;
        affectedTenants++;
        opts.onConfigChange?.(tenant.id);
      }
    }

    return store.system.write(sql => {
      if (!sql.get('SELECT 1 FROM platform_admins WHERE user_id = ?', [actor])) throw new ApiError('forbidden');
      const saved = op.read(sql);
      if (saved) return saved;
      const result = {
        release_id: id, revision: release.revision, eligible_members: affectedMembers,
        eligible_tenants: affectedTenants, affected_members: affectedMembers, affected_tenants: affectedTenants,
      };
      sql.run('INSERT INTO platform_audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
        ['aud_' + ulid(), actor, 'agent_release.push', id, JSON.stringify(result), iso(at)]);
      return op.complete(sql, { status: 200, payload: result });
    });
  });
}
