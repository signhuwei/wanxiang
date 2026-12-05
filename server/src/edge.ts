import type { Hono } from 'hono';
import { upgradeWebSocket } from 'hono/bun';
import type { WSContext } from 'hono/ws';
import { ulid } from 'ulid';
import { ApiError } from './api';
import { deviceTtl } from './auth';
import { initialLease, renewLease, requestLease } from './billing';
import { parseRenew, renewRouteLease, requestRouteLease } from './route-lease';
import { postRouteExpense } from './channel-ledger';
import { ingestRouteUsage } from './route-runtime-usage';
import type { DiagChannel } from './diag';
import { ackCursor, eventItems, ingestEvents, ingestUsage, usageItems, type PublishSummary } from './ingest';
import { int } from './management';
import type { PendingWork } from './pending';
import { bearer, hash, iso, randomToken } from './credentials';
import { readPolicyHot } from './policy-data';
import { requiresPolicyRuntime, type ConfigPublisher } from './edge-config';
import type { Presence } from './presence';
import { applyReceipt, observeUnsupported, parseReceipt, ROUTE_POOL_CAPABILITY, ROUTE_POOL_EXECUTION_CAPABILITY, ROUTE_POOL_NATIVE_PROTOCOLS_CAPABILITY,
  ROUTE_POOL_PROTOCOL_AUTH_CAPABILITY, routePoolLeasePending, selectsRoutePool,
  sendCurrentTarget, unsupportedRoutePool } from './route-pool-session';
import { meteredRouteExecution, ProjectionFailure, type RoutingProjector } from './route-projection';
import type { Device, Store } from './store';
import { parseDesktopToolTargets, type DesktopToolTargets } from './tool-releases';
import { agentDigest } from './agent-catalog';

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const isText = (value: unknown, max = 128): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function edgeGateway(app: Hono, store: Store, presence: Presence, now: () => number, heartbeatMs: number,
  config: ConfigPublisher, pending: PendingWork, publish: PublishSummary, diag: DiagChannel, projector?: RoutingProjector) {
  const current = new Map<string, { socket: WSContext; tokenHash: string; stop: (code: number, reason: string) => void }>();
  const sockets = new Set<WSContext>();
  // A newly persisted target is delivered to online route_pool.v1 sessions.
  const routeSessions = new Map<string, { live: () => boolean; resend: () => Promise<void> }>();
  projector?.subscribe((_tenant, device) => {
    const session = routeSessions.get(device);
    if (session?.live()) void pending.track(session.resend().catch(() => {
      console.error('OneX could not send a device projection', { device_id: device });
    }));
  });
  let closing = false;
  let allClosed: (() => void) | undefined;
  const ttl = heartbeatMs * 4;
  const activeTenant = (id: string) => store.system.get("SELECT 1 FROM tenants WHERE id = ? AND status = 'active'", [id]);
  const deviceQuery = `SELECT d.id, d.user_id, d.token_hash, d.token_expires_at, d.status FROM devices d JOIN members m ON m.user_id = d.user_id
    WHERE d.token_hash = ? AND d.status = 'active' AND d.token_expires_at > ? AND m.status = 'active'`;

  app.get('/v1/edge/ws', async (c, next) => {
    const token = bearer(c.req.header('Authorization'));
    if (!token) throw new ApiError('unauthenticated');
    const tokenHash = hash(token);
    const version = c.req.header('OneX-Edge-Version');
    const parsed = version && version.length <= 64 ? semver.exec(version) : null;
    if (!parsed || parsed[4]?.split('.').some((part) => /^0\d+$/.test(part))) throw new ApiError('invalid', { fields: ['OneX-Edge-Version'] });
    if (c.req.header('OneX-Protocol') !== '0') throw new ApiError('invalid', { fields: ['OneX-Protocol'] });
    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') throw new ApiError('invalid', { fields: ['Upgrade'] });
    const match = await store.device(tokenHash);
    if (!match || !activeTenant(match.id)) throw new ApiError('unauthenticated');
    const tenantId = match.id;
    const device = store.tenant(tenantId).get<Device>(deviceQuery, [tokenHash, iso(now())]);
    if (!device) throw new ApiError('unauthenticated');
    const { id: deviceId, user_id: userId } = device;
    const connectionId = randomToken();
    let state: 'hello' | 'starting' | 'ready' | 'closed' = 'hello';
    let timer: ReturnType<typeof setTimeout>;
    let socket: WSContext;
    let lastRenewal = 0;
    const awaiting = new Set<string>();
    let heartbeatBusy = false;
    let routePoolSelected = false;
    let routePoolGated = false;
    let awaitingConfig: { id: string; revision: number } | undefined;

    const live = () => state !== 'closed' && current.get(deviceId)?.socket === socket;
    // A queued write can run in the same tenant batch as a token rotation before socket invalidation runs.
    const canWrite = () => live() && !!store.tenant(tenantId).get('SELECT 1 FROM devices WHERE id = ? AND token_hash = ?', [deviceId, tokenHash]);
    const send = (msg: Record<string, unknown>) => {
      if (!live()) return;
      socket.send(JSON.stringify(msg));
      if (msg.type === 'config' && isText(msg.id) && isSeq(msg.revision)) {
        awaitingConfig = { id: msg.id, revision: msg.revision };
      }
    };
    const subscription = { tenant: tenantId, agentCache: false, macDesktop: false, windowsDeepseekDesktop: false, windowsWorkbuddyDesktop: false, codexDesktop: false, claudeDesktop: false, supportsCapabilityContract: false, supportsCapabilityPolicy: false, supportsPolicyRuntime:false,
      linuxMcpX64: false, lntnDesktopSkill: false, desktopToolTargets: {} as DesktopToolTargets, desktopReleaseSha256: undefined as string[] | undefined, live: canWrite, send };
    const policyCap = () => subscription.supportsCapabilityPolicy && (subscription.supportsPolicyRuntime ||
      !requiresPolicyRuntime(store,readPolicyHot(store.tenant(tenantId),userId)));
    const stop = (code: number, reason: string) => {
      state = 'closed';
      clearTimeout(timer);
      socket.close(code, reason);
    };
    async function renew() {
      return store.tenant(tenantId).write((sql) => {
        if (!live() || !activeTenant(tenantId)) return false;
        const at = now();
        if (!sql.get(deviceQuery, [tokenHash, iso(at)])) return false;
        sql.run('UPDATE devices SET last_seen_at = ?, token_expires_at = ?, edge_version = ? WHERE id = ?',
          [iso(at), iso(at + deviceTtl), version!, deviceId]);
        lastRenewal = at;
        return true;
      });
    }
    const tick = () => {
      if (!live()) return;
      if (awaiting.size >= 3) { stop(1008, 'heartbeat timeout'); return; }
      const id = `msg_${ulid()}`;
      awaiting.add(id);
      send({ type: 'ping', id });
      timer = setTimeout(tick, heartbeatMs);
    };

    if (closing) throw new ApiError('forbidden');
    return upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        socket = ws;
        sockets.add(ws);
        if (closing) { ws.close(1001, 'server shutdown'); return; }
        if (!activeTenant(tenantId) || !store.tenant(tenantId).get(deviceQuery, [tokenHash, iso(now())])) {
          stop(1008, 'device unavailable'); return;
        }
        const old = current.get(deviceId);
        current.set(deviceId, { socket, tokenHash, stop });
        old?.stop(4001, 'replaced');
        timer = setTimeout(() => stop(1008, 'hello timeout'), ttl);
      },
      onMessage(event) { return pending.track(onMessage(event.data)); },
      onClose() {
        state = 'closed';
        if (routeSessions.get(deviceId)?.live === live) routeSessions.delete(deviceId);
        config.disconnect(deviceId, subscription);
        diag.disconnect(deviceId, send);
        clearTimeout(timer);
        if (current.get(deviceId)?.socket === socket) current.delete(deviceId);
        void pending.track(presence.release(deviceId, connectionId).catch(() => {}));
        sockets.delete(socket);
        if (sockets.size === 0) allClosed?.();
      },
    }))(c, next);

    async function onMessage(data: unknown) {
        if (!live()) return;
        let msg: Record<string, unknown> | null = null;
        try {
          if (typeof data === 'string') {
            try { msg = JSON.parse(data); } catch { /* Bad frame. */ }
          }
          if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { stop(1007, 'invalid JSON frame'); return; }
          if (state === 'hello') {
            const desktopToolTargets = parseDesktopToolTargets(msg.desktop_tool_targets);
            const desktopDigests = msg.desktop_release_sha256;
            if (msg.type !== 'hello' || !isText(msg.id) || msg.edge_version !== version || !isText(msg.os, 32) || !isText(msg.arch, 32)
              || (msg.agent_cache !== undefined && typeof msg.agent_cache !== 'boolean')
              || (msg.capability_contract_v1 !== undefined && typeof msg.capability_contract_v1 !== 'boolean')
              || (msg.policy_runtime_v1 !== undefined && typeof msg.policy_runtime_v1 !== 'boolean')
              || (msg.capability_policy_v2 !== undefined && typeof msg.capability_policy_v2 !== 'boolean')
              || (msg.mac_desktop_v1 !== undefined && typeof msg.mac_desktop_v1 !== 'boolean')
              || (msg.windows_deepseek_desktop_v1 !== undefined && typeof msg.windows_deepseek_desktop_v1 !== 'boolean')
              || (msg.windows_workbuddy_desktop_v1 !== undefined && typeof msg.windows_workbuddy_desktop_v1 !== 'boolean')
              || (msg.codex_desktop_v1 !== undefined && typeof msg.codex_desktop_v1 !== 'boolean')
              || (msg.claude_desktop_v1 !== undefined && typeof msg.claude_desktop_v1 !== 'boolean')
              || (desktopDigests !== undefined && (!Array.isArray(desktopDigests)
                || desktopDigests.length > 256 || !desktopDigests.every(value => typeof value === 'string' && agentDigest.test(value))))
              || (msg.linux_mcp_x64_v1 !== undefined && typeof msg.linux_mcp_x64_v1 !== 'boolean')
              || (msg.lntn_desktop_skill_v1 !== undefined && typeof msg.lntn_desktop_skill_v1 !== 'boolean')
              || (msg.tooth_v1 !== undefined && typeof msg.tooth_v1 !== 'boolean') || desktopToolTargets === null
              || !isSeq(msg.config_revision) || !isSeq(msg.outbox_last_seq) || (msg.lease_id != null && !isText(msg.lease_id))) {
              stop(1008, 'hello required'); return;
            }
            subscription.agentCache = msg.agent_cache === true;
            subscription.supportsCapabilityContract = subscription.agentCache && msg.capability_contract_v1 === true;
            subscription.supportsCapabilityPolicy = subscription.agentCache && msg.capability_policy_v2 === true;
            subscription.supportsPolicyRuntime = msg.policy_runtime_v1 === true;
            subscription.macDesktop = msg.mac_desktop_v1 === true;
            subscription.windowsDeepseekDesktop = msg.windows_deepseek_desktop_v1 === true;
            subscription.windowsWorkbuddyDesktop = msg.windows_workbuddy_desktop_v1 === true;
            subscription.codexDesktop = msg.codex_desktop_v1 === true;
            subscription.claudeDesktop = msg.claude_desktop_v1 === true;
            subscription.desktopReleaseSha256 = desktopDigests === undefined ? undefined : [...new Set<string>(desktopDigests)].sort();
            subscription.linuxMcpX64 = msg.linux_mcp_x64_v1 === true;
            subscription.lntnDesktopSkill = msg.tooth_v1 === true && msg.lntn_desktop_skill_v1 === true;
            subscription.desktopToolTargets = msg.tooth_v1 === true ? desktopToolTargets : {};
            const routePool = selectsRoutePool(projector, tenantId, deviceId, msg);
            routePoolSelected = routePool.selected;
            state = 'starting';
            if (!await renew()) { if (live()) stop(1008, 'device unavailable'); return; }
            if (!live()) return;
            await presence.claim(deviceId, connectionId, ttl);
            if (!live()) { await presence.release(deviceId, connectionId); return; }
            const offered = Array.isArray(msg.capabilities) ? msg.capabilities : [];
            const nativeProtocols = routePoolSelected && routePool.productionExecution && offered.includes(ROUTE_POOL_NATIVE_PROTOCOLS_CAPABILITY);
            const perProtocolAuth = nativeProtocols && offered.includes(ROUTE_POOL_PROTOCOL_AUTH_CAPABILITY);
            const poolCapabilitiesChanged = await projector?.inputs.setDevicePoolCapabilities?.(tenantId, deviceId, nativeProtocols ? {
              macDesktop: subscription.macDesktop, windowsDeepseekDesktop: subscription.windowsDeepseekDesktop,
              desktopReleaseSha256: subscription.desktopReleaseSha256,
              windowsWorkbuddyDesktop: subscription.windowsWorkbuddyDesktop, codexDesktop: subscription.codexDesktop,
              claudeDesktop: subscription.claudeDesktop,
              ...(perProtocolAuth && { perProtocolAuth }),
              ...(subscription.lntnDesktopSkill && { lntnToolTargets: subscription.desktopToolTargets }),
            } : null, canWrite);
            if (!live()) return;
            clearTimeout(timer);
            state = 'ready';
            send({ type: 'welcome', re: msg.id, device_id: deviceId, user_id: userId, tenant_id: tenantId,
              server_time: iso(now()), ack_seq: ackCursor(store.tenant(tenantId), deviceId), heartbeat_ms: heartbeatMs,
              ...(routePoolSelected && { capabilities: routePool.productionExecution
                ? [ROUTE_POOL_CAPABILITY, ROUTE_POOL_EXECUTION_CAPABILITY, ...(nativeProtocols ? [ROUTE_POOL_NATIVE_PROTOCOLS_CAPABILITY] : []),
                  ...(perProtocolAuth ? [ROUTE_POOL_PROTOCOL_AUTH_CAPABILITY] : [])]
                : [ROUTE_POOL_CAPABILITY] }) });
            timer = setTimeout(tick, heartbeatMs);
            if (routePoolSelected && projector) {
            // The device requests a lease after applying its persisted target.
              const resend = () => sendCurrentTarget(store, projector, tenantId, deviceId, now(), live, send).then(() => {});
              routeSessions.set(deviceId, { live, resend });
              diag.connect(deviceId, tenantId, send, live);
              if (poolCapabilitiesChanged) {
                try { await projector.project(tenantId, deviceId, now(), { notify: false }); }
                catch (error) { if (!(error instanceof ProjectionFailure)) throw error; }
              }
              await resend();
              return;
            }
            if (routePool.observedUnsupported) {
              // Registered for the isolated stage but the hello lacks the capability: never fall back to the legacy
              // lease or config path for this device.
              routePoolGated = true;
              await observeUnsupported(store, tenantId, deviceId, now());
              send({ type: 'ack', re: msg.id, ok: false, error: unsupportedRoutePool().body() });
              send({ type: 'cutoff', id: `msg_${ulid()}`, reason: 'contract' });
              if (live()) diag.connect(deviceId, tenantId, send, live);
              return;
            }
            if (msg.lease_id == null) {
              const reply = await initialLease(store, tenantId, deviceId, userId, now(), canWrite,
                subscription.supportsCapabilityContract, policyCap());
              if (subscription.supportsCapabilityPolicy) await config.balanceChanged(tenantId);
              send(reply);
            } else if (subscription.supportsCapabilityPolicy) await config.balanceChanged(tenantId);
            if (live()) { await config.connect(deviceId, subscription); diag.connect(deviceId, tenantId, send, live); }
            return;
          }
          if (state === 'starting') { stop(1008, 'welcome pending'); return; }
          if (msg.type === 'ping' && isText(msg.id)) { send({ type: 'pong', re: msg.id }); return; }
          if (msg.type === 'pong' && isText(msg.re) && awaiting.has(msg.re)) {
            for (const id of awaiting) {
              awaiting.delete(id);
              if (id === msg.re) break;
            }
            if (heartbeatBusy) return;
            heartbeatBusy = true;
            try {
              const allowed = now() - lastRenewal >= 60_000 ? await renew()
                : activeTenant(tenantId) && store.tenant(tenantId).get(deviceQuery, [tokenHash, iso(now())]);
              if (!live()) return;
              if (!allowed || !await presence.refresh(deviceId, connectionId, ttl)) {
                if (live()) stop(1008, 'device unavailable');
              }
            } finally { heartbeatBusy = false; }
            return;
          }
          if (msg.type === 'pong') return;
          if (msg.type === 'ack' && isText(msg.re) && typeof msg.ok === 'boolean') {
            if (awaitingConfig?.id === msg.re) {
              const { revision } = awaitingConfig;
              awaitingConfig = undefined;
              if (!msg.ok) console.warn('OneX Edge rejected configuration', { device_id: deviceId, config_revision: revision });
            }
            return;
          }
          if (routePoolGated && ['lease_renew', 'lease_request', 'config_applied', 'usage'].includes(String(msg.type)) && isText(msg.id)) throw unsupportedRoutePool();
          if (routePoolSelected && projector?.inputs.leaseGate && msg.type === 'lease_request' && isText(msg.id)) {
            if (!isText(msg.op_id)) throw new ApiError('invalid', { fields: ['op_id'] });
            const reply = await requestRouteLease(store, projector.inputs, tenantId, deviceId, userId, now(), canWrite);
            await config.balanceChanged(tenantId);
            send({ ...reply, re: msg.id });
            return;
          }
          if (routePoolSelected && projector?.inputs.leaseGate && msg.type === 'lease_renew' && isText(msg.id)) {
            const reply = await renewRouteLease(store, projector.inputs, tenantId, deviceId, userId, now(), canWrite, parseRenew(msg, meteredRouteExecution(projector.inputs)));
            await config.balanceChanged(tenantId);
            send({ ...reply, re: msg.id });
            return;
          }
          if (routePoolSelected && (msg.type === 'lease_renew' || msg.type === 'lease_request') && isText(msg.id)) throw routePoolLeasePending();
          if (msg.type === 'config_applied' && isText(msg.id)) {
            if (routePoolSelected) {
              await applyReceipt(store, tenantId, deviceId, parseReceipt(msg), now(), canWrite);
              send({ type: 'ack', re: msg.id, ok: true });
              return;
            }
            if (Object.hasOwn(msg, 'projection_id') || Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) {
              send({ type: 'ack', re: msg.id, ok: false,
                error: { code: 'unsupported_capability', message: '设备连接未协商路由池回执' } });
              return;
            }
            const revision = int(msg.config_revision, 'config_revision', 1);
            const policyRevision = int(msg.policy_revision, 'policy_revision', 1);
            if (!subscription.supportsCapabilityPolicy ||
              !await config.applied(deviceId, subscription, revision, policyRevision)) throw new ApiError('conflict');
            send({ type: 'ack', re: msg.id, ok: true });
            return;
          }
          if (msg.type === 'lease_renew' && isText(msg.id)) {
            if (!isText(msg.lease_id)) throw new ApiError('invalid', { fields: ['lease_id'] });
            // release_only is part of the route-pool protocol.
            if (Object.hasOwn(msg, 'release_only')) throw new ApiError('invalid', { fields: ['release_only'] });
            const opId = msg.op_id ?? msg.id;
            if (!isText(opId)) throw new ApiError('invalid', { fields: ['op_id'] });
            const used = int(msg.used_milli, 'used_milli');
            const reply = await renewLease(store, tenantId, deviceId, userId, now(), canWrite, msg.lease_id, used, opId,
              subscription.supportsCapabilityContract, policyCap(),msg.model_used_milli);
            await config.balanceChanged(tenantId);
            send({ ...reply, re: msg.id });
            return;
          }
          if (msg.type === 'lease_request' && isText(msg.id)) {
            const reply = await requestLease(store, tenantId, deviceId, userId, now(), canWrite,
              subscription.supportsCapabilityContract, policyCap());
            if (subscription.supportsCapabilityPolicy) await config.balanceChanged(tenantId);
            send({ ...reply, re: msg.id });
            return;
          }
          if (msg.type === 'usage' && isText(msg.id)) {
            const ack_seq = routePoolSelected && meteredRouteExecution(projector?.inputs)
              ? await ingestRouteUsage(store, tenantId, deviceId, userId, msg.batch, now(), async (charge) => {
                await store.system.write(sql => postRouteExpense(sql, charge, now()));
              }, canWrite, publish)
              : await ingestUsage(store, tenantId, deviceId, userId, now(), canWrite, usageItems(msg.batch), publish);
            send({ type: 'events_ack', re: msg.id, ack_seq });
            return;
          }
          if (msg.type === 'events' && isText(msg.id)) {
            const ack_seq = await ingestEvents(store, tenantId, deviceId, userId, now(), canWrite, eventItems(msg.batch), publish, id => config.balanceChanged(id));
            send({ type: 'events_ack', re: msg.id, ack_seq });
            return;
          }
          if (msg.type === 'diag_result' && isText(msg.id)) {
            if (!isText(msg.diag_id) || typeof msg.ok !== 'boolean') throw new ApiError('invalid', { fields: ['diag_id', 'ok'] });
            await diag.result(tenantId, deviceId, msg.diag_id, msg.ok, msg.detail, canWrite);
            send({ type: 'ack', re: msg.id, ok: true });
            return;
          }
          if (isText(msg.id)) {
            send({ type: 'ack', re: msg.id, ok: false, error: new ApiError('invalid', { fields: ['type'] }).body() });
          } else {
            stop(1008, 'invalid message');
          }
        } catch (error) {
          if (error instanceof ApiError && msg && isText(msg.id)) send({ type: 'ack', re: msg.id, ok: false, error: error.body() });
          else if (live()) {
            const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
            console.error('OneX Edge gateway failed', { device_id: deviceId, name: error instanceof Error ? error.name : 'unknown',
              code: typeof code === 'string' ? code : undefined });
            stop(1011, 'gateway unavailable');
          }
        }
    }
  });
  return {
    invalidateDeviceToken(deviceId: string, previousTokenHash: string) {
      const peer = current.get(deviceId);
      if (peer?.tokenHash === previousTokenHash) peer.stop(1008, 'device unavailable');
    },
    close() {
      closing = true;
      const done = sockets.size ? new Promise<void>((resolve) => { allClosed = resolve; }) : Promise.resolve();
      for (const ws of sockets) ws.close(1001, 'server shutdown');
      return done;
    },
  };
}
