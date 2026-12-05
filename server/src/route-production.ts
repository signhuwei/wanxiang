import { isIP } from 'node:net';
import { memberReleaseOffers, allowedAgentReleases, hasReleaseArtifacts, type AgentRelease } from './agent-catalog';
import { latestProtocolProbes } from './model-probe';
import { readHead, readSignature } from './policy-data';
import { decryptProviderSecret } from './provider-secret';
import type { RoutePoolNativeCapabilities, RoutingProjectionInputs } from './route-projection';
import { digest } from './routing-http';
import { readSignedPools } from './signed-routing-pools';
import type { Store } from './store';

export type RoutePoolDevice = { tenantId: string; deviceId: string };

export function configuredRoutePoolDevices(value: string | undefined): RoutePoolDevice[] {
  if (!value?.trim()) return [];
  const devices = new Map<string, RoutePoolDevice>();
  for (const entry of value.split(',')) {
    const match = /^(ten_[0-9A-HJKMNP-TV-Z]{26}):(dev_[0-9A-HJKMNP-TV-Z]{26})$/.exec(entry.trim());
    if (!match) throw new Error('ONEX_ROUTE_POOL_DEVICES must contain tenant ID and device ID pairs');
    const tenantId = match[1]!, deviceId = match[2]!;
    if (devices.has(deviceId)) throw new Error('ONEX_ROUTE_POOL_DEVICES includes a duplicate device');
    devices.set(deviceId, { tenantId, deviceId });
  }
  if (devices.size > 100) throw new Error('ONEX_ROUTE_POOL_DEVICES supports up to 100 devices');
  return [...devices.values()];
}

function publicHttpsOrigin(raw: string) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  // DNS answers are validated and pinned at the Edge before any request leaves the device.
  if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /\.(?:localhost|local|internal)\.?$/.test(host)) return null;
  return url.origin;
}

type Source = { provider_id: string; revision: number; base_url: string; auth: string; protocol: string; credential_scope: string };

// Mirrors the native launch adapters in onexd. Desktop eligibility is additionally checked per device.
const agentIngress = new Map<string, readonly string[]>([
  ['claude-code', ['anthropic']],
  ['claude-desktop', ['anthropic']],
  ['kimi-code', ['anthropic']],
  ['codex', ['openai_responses']],
  ['codex-desktop', ['openai_responses']],
  ['workbuddy', ['openai_chat']],
  ['deepseek-desktop', ['openai_chat', 'anthropic']],
]);

export function productionRouting(store: Store, dataDir: string, key: Uint8Array, devices: readonly RoutePoolDevice[]): RoutingProjectionInputs {
  const cohort = new Map(devices.map(({ tenantId, deviceId }) => [deviceId, tenantId]));
  function deviceCapabilities(tenant: string, device: string): RoutePoolNativeCapabilities | null {
    if (cohort.get(device) !== tenant) return null;
    const row = store.tenant(tenant).get<{ route_pool_native_capabilities_json: string | null }>(
      "SELECT route_pool_native_capabilities_json FROM devices WHERE id=? AND status='active'", [device]);
    return row?.route_pool_native_capabilities_json ? JSON.parse(row.route_pool_native_capabilities_json) as RoutePoolNativeCapabilities : null;
  }
  return {
    productionExecution: true, leaseGate: true,
    selectRoutePool: (tenant, device) => cohort.get(device) === tenant,
    async setDevicePoolCapabilities(tenant, device, capabilities, live) {
      if (cohort.get(device) !== tenant) return false;
      const encoded = capabilities ? JSON.stringify(capabilities) : null;
      return store.tenant(tenant).write(sql => live() && sql.run(`UPDATE devices SET route_pool_native_capabilities_json=?
        WHERE id=? AND status='active' AND route_pool_native_capabilities_json IS NOT ?`, [encoded, device, encoded]).changes > 0);
    },
    grants(tenant, device) {
      if (!devices.some(device => device.tenantId === tenant)) return [];
      const db = store.tenant(tenant);
      const head = readHead(db);
      const signature = head && readSignature(db, head.platform_revision);
      if (!signature) return [];
      const signedAccess = (name: string) => signature.entries.find(entry => entry.definition.binding?.adapter === name)?.signed_value;
      const releaseIds = signedAccess('access.releases');
      const models = signedAccess('access.models');
      const agents = signedAccess('access.agents');
      if (!Array.isArray(releaseIds) || !Array.isArray(models) || !Array.isArray(agents)) return [];
      const extended = device === undefined || deviceCapabilities(tenant, device) !== null;
      const releases = store.system.all<AgentRelease>(`SELECT * FROM agent_releases
        WHERE status='active' AND id IN (SELECT value FROM json_each(?)) ORDER BY id`, [JSON.stringify(releaseIds)]);
      const ready = releases.filter(release => agents.includes(release.agent)
        && (extended || release.agent === 'codex') && hasReleaseArtifacts(store, dataDir, release));
      const pools = readSignedPools(db, signature.revision).filter(pool => pool.mode === 'pinned' && models.includes(pool.model_id));
      // The vendor's Claude Desktop gateway rejects opaque OneX IDs in inferenceModels.
      const desktopNames = new Map(store.system.all<{ id: string; name: string }>(`SELECT id, coalesce(route_model, upstream_name) name
        FROM models WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify(pools.map(pool => pool.model_id))])
        .filter(row => /^(?:anthropic\/)?claude-[a-z0-9][a-z0-9.-]*$/i.test(row.name)).map(row => [row.id, row.name]));
      const nameCounts = new Map<string, number>();
      for (const name of desktopNames.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      return pools.flatMap(pool => ready.flatMap(release => {
        const desktopName = desktopNames.get(pool.model_id);
        const aliases = release.agent === 'claude-desktop' && desktopName && nameCounts.get(desktopName) === 1
          ? [desktopName] : [pool.model_id];
        return (agentIngress.get(release.agent) ?? []).map(ingress_protocol => ({
          binding_id: `bnd_${digest(ingress_protocol === 'openai_responses' ? [pool.model_id, release.id] : [pool.model_id, release.id, ingress_protocol])}`,
          binding_revision: signature.revision, agent_release_id: release.id, model_id: pool.model_id, ingress_protocol,
          aliases, platform_revision: signature.revision, pool: { mode: 'pinned' as const, pool_revision: pool.pool_revision },
        }));
      }));
    },
    deviceReleases(tenant, device, policy, os, arch) {
      const db = store.tenant(tenant);
      const member = db.get<{user_id:string}>('SELECT user_id FROM devices WHERE id=?',[device]);
      return new Set(allowedAgentReleases(store, dataDir, policy, os, arch, true, deviceCapabilities(tenant, device) ?? undefined,
        member ? memberReleaseOffers(db, member.user_id) : undefined).map(release => release.id));
    },
    lntnToolTargets(tenant, device) { return deviceCapabilities(tenant, device)?.lntnToolTargets; },
    supportsVerifiedProtocols(tenant, device) { return deviceCapabilities(tenant, device) !== null; },
    supportsProtocolAuth(tenant, device) { return deviceCapabilities(tenant, device)?.perProtocolAuth === true; },
    verifiedProtocol(provider, model, protocol, requiredAuth) {
      const evidence = latestProtocolProbes(store.system, provider, model, requiredAuth).find(test => test.protocol === protocol);
      if (evidence?.status !== 'succeeded') return null;
      const features = evidence.agentVerified ? ['text', 'stream', 'function_tools'] : ['text'];
      if (evidence.reasoningVerified) features.push('reasoning');
      return { auth: evidence.auth, features };
    },
    productionCandidate(deployment, revision, sourceRate, protocol) {
      const quote = store.system.get(`SELECT 1 FROM platform_rate_channels c
        JOIN model_deployments d ON d.deployment_id=c.deployment_id AND d.current_revision=c.deployment_revision
        JOIN procurement_quotes q ON q.quote_id=c.quote_id AND q.quote_revision=c.quote_revision AND q.deployment_id=c.deployment_id
          AND q.deployment_revision=c.deployment_revision AND q.provider_id=d.provider_id AND q.account_id=d.account_id
        JOIN provider_accounts a ON a.account_id=q.account_id AND a.provider_id=q.provider_id
        JOIN channel_wallets w ON w.funding_id=coalesce(a.funding_id,a.account_id) AND w.currency=q.currency
        JOIN procurement_quote_items i ON i.quote_id=q.quote_id AND i.quote_revision=q.quote_revision AND i.dimension='input'
        JOIN procurement_quote_items o ON o.quote_id=q.quote_id AND o.quote_revision=q.quote_revision AND o.dimension='output'
        JOIN procurement_quote_items r ON r.quote_id=q.quote_id AND r.quote_revision=q.quote_revision AND r.dimension='cache_read'
        WHERE c.source_rate_key=? AND c.deployment_id=? AND c.deployment_revision=? AND c.reason_code IS NULL`, [sourceRate, deployment, revision]);
      return !!quote;
    },
    credentialRef(deployment, revision) {
      const row = store.system.get<Source>(`SELECT p.id provider_id,p.revision,p.base_url,coalesce(p.auth,CASE p.protocol WHEN 'anthropic' THEN 'x_api_key' ELSE 'bearer' END) auth,p.protocol,
          s.credential_scope
        FROM model_deployment_revisions r JOIN model_deployments d ON d.deployment_id=r.deployment_id AND d.current_revision=r.deployment_revision
        JOIN provider_channel_defaults s ON s.provider_id=d.provider_id AND s.account_id=d.account_id AND s.endpoint_id=r.endpoint_id
        JOIN provider_endpoints e ON e.endpoint_id=r.endpoint_id AND e.current_revision=r.endpoint_revision AND e.status='active'
        JOIN provider_endpoint_revisions v ON v.endpoint_id=e.endpoint_id AND v.endpoint_revision=e.current_revision
        JOIN providers p ON p.id=d.provider_id AND p.status='active' AND p.base_url=v.base_url AND p.protocol=v.protocol
          AND v.auth_adapter=coalesce(p.auth,CASE p.protocol WHEN 'anthropic' THEN 'x_api_key' ELSE 'bearer' END)
        WHERE r.deployment_id=? AND r.deployment_revision=?
          AND coalesce(p.proxy,'none')='none'`, [deployment, revision]);
      if (!row || !matchesScope(row)) return null;
      return { credential_id: row.provider_id, credential_version: row.revision };
    },
    credentialMaterial(id, revision) {
      const row = store.system.get<Source & { secret_ciphertext: Uint8Array }>(`SELECT p.id provider_id,p.revision,p.base_url,coalesce(p.auth,CASE p.protocol WHEN 'anthropic' THEN 'x_api_key' ELSE 'bearer' END) auth,p.protocol,
          s.credential_scope,p.secret_ciphertext FROM providers p JOIN provider_channel_defaults s ON s.provider_id=p.id
        WHERE p.id=? AND p.revision=? AND p.status='active' AND coalesce(p.proxy,'none')='none'`, [id, revision]);
      if (!row || !matchesScope(row)) return null;
      try {
        const plaintext = decryptProviderSecret(key, id, row.secret_ciphertext);
        if (!plaintext.length || plaintext.some(byte => byte < 0x21 || byte > 0x7e)) { plaintext.fill(0); return null; }
        return { purpose: 'inference', material_class: 'inference', plaintext, dispose: () => { plaintext.fill(0); } };
      } catch { return null; }
    },
  };
}

function matchesScope(row: Source) {
  const origin = publicHttpsOrigin(row.base_url);
  return origin && JSON.stringify([origin, row.protocol, row.auth]) === row.credential_scope;
}
