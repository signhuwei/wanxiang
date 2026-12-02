import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactPath } from '../src/agent-catalog';
import { MemoryPresence } from '../src/presence';
import { seedTenant } from '../src/seed';
import { createServer } from '../src/server';

const platform = '/platform/artifact-delivery';
const gateway = '/internal/artifact-delivery';
const gatewaySecret = 'artifact-delivery-test-shared-secret';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

type Artifact = { sha256: string; size: number };
type Release = Artifact & { id: string; revision: number };

async function fixture(enabled = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'onex-artifact-delivery-'));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  let code = '';
  let sequence = 0;
  const service = await createServer({
    dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 15_000, commit: 'test',
    codeSecret: 'artifact-test-login', artifactGatewaySecret: enabled ? gatewaySecret : undefined,
    presence: new MemoryPresence(), allowLegacyDesktopPublish: true, deliverCode: (_, value) => { code = value; },
  });
  cleanup.push(service.close);
  async function request(path: string, opts: {
    token?: string; secret?: string; body?: object | Blob; method?: string; contentType?: string;
  } = {}) {
    const { token, secret, body, method = body ? 'POST' : 'GET', contentType } = opts;
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (secret !== undefined) headers.set('X-OneX-Artifact-Gateway', secret);
    if (body) headers.set('Content-Type', contentType ?? (body instanceof Blob ? 'application/octet-stream' : 'application/json'));
    if (method === 'POST' || method === 'PUT') headers.set('Idempotency-Key', `fixture-${++sequence}`);
    return fetch(new URL(`/v1${path}`, service.server.url), {
      method, headers, body: body instanceof Blob ? body : JSON.stringify(body),
    });
  }
  async function login() {
    const target = 'artifact-admin@example.test';
    const tenant = await seedTenant(service.store, { target, platformAdmin: true });
    expect((await request('/auth/code', { body: { target } })).status).toBe(202);
    const session = await request('/auth/login', { body: { target, code, kind: 'desktop' } });
    expect(session.status).toBe(200);
    const { token } = await session.json() as { token: string };
    const selected = await request('/auth/select-tenant', { token, body: { tenant_id: tenant.tenantId } });
    expect(selected.status).toBe(200);
    const { token: scoped } = await selected.json() as { token: string };
    return { ...tenant, token, scoped };
  }
  const authorize = (path: string, token?: string, method = 'GET', secret = gatewaySecret) =>
    request(`${gateway}/authorize`, { token, secret, body: { path: `/v1${path}`, method } });
  const register = ({ sha256, size }: Artifact) => request(`${gateway}/objects`, { secret: gatewaySecret, body: { sha256, size } });
  return { ...service, dataDir, request, login, authorize, register };
}

function pkg() {
  const bytes = Buffer.alloc(32);
  bytes.write('xar!');
  bytes.writeUInt16BE(28, 4);
  bytes.writeUInt16BE(1, 6);
  bytes.writeBigUInt64BE(4n, 8);
  bytes.writeBigUInt64BE(4n, 16);
  return new Blob([bytes]);
}

test('internal artifact routes require a configured gateway and its shared secret', async () => {
  const body = { path: '/v1/desktop-releases/unknown/download', method: 'GET' };
  const disabled = await fixture(false);
  expect((await disabled.request(`${gateway}/authorize`, { body, secret: gatewaySecret })).status).toBe(404);
  const f = await fixture();
  expect((await f.request(`${gateway}/authorize`, { body })).status).toBe(401);
  expect((await f.request(`${gateway}/authorize`, { body, secret: 'artifact-delivery-incorrect-secret' })).status).toBe(401);
  expect((await f.request(`${gateway}/objects`, { body: { sha256: 'a'.repeat(64), size: 1 } })).status).toBe(401);
  expect((await f.authorize('/healthz')).status).toBe(404);
  expect((await f.authorize('/desktop-releases/unknown/download', undefined, 'PUT')).status).toBe(422);
});

test('desktop delivery uses local fallback until the cloud object is registered and always checks publication', async () => {
  const f = await fixture();
  const { token, scoped } = await f.login();
  const base = '/platform/desktop-releases';
  expect((await f.request(platform, { token: scoped })).status).toBe(403);
  expect(await (await f.request(platform, { token })).json()).toMatchObject({
    defaults: expect.arrayContaining([{ kind: 'desktop', mode: 'local', revision: 1 }]),
  });
  const created = await f.request(base, { token, body: { version: '1.2.3', os: 'darwin', arch: 'arm64' } });
  expect(created.status).toBe(201);
  const draft = await created.json() as Release;
  const bytes = pkg();
  const uploaded = await f.request(`${base}/${draft.id}/artifact?revision=${draft.revision}`, { token, method: 'PUT', body: bytes });
  expect(uploaded.status).toBe(200);
  const { sha256, size, revision } = await uploaded.json() as Release;
  const path = `/desktop-releases/${draft.id}/download`;
  expect((await f.authorize(path)).status).toBe(404);

  const publish = await f.request(`${base}/${draft.id}/publish`, { token, body: { revision } });
  expect(publish.status).toBe(200);
  expect(await (await f.authorize(path, undefined, 'HEAD')).json()).toMatchObject({
    mode: 'local', sha256, size, filename: 'OneX-1.2.3-arm64.pkg', content_type: 'application/x-xar',
  });
  const direct = await f.request(path, { method: 'HEAD' });
  expect(direct.status).toBe(200);
  expect(direct.headers.get('content-length')).toBe(String(size));
  expect(await direct.text()).toBe('');

  const change = await f.request(`${platform}/desktop`, { token, method: 'PUT', body: { mode: 'cloud', revision: 1 } });
  expect(change.status).toBe(200);
  expect(await (await f.authorize(path)).json()).toMatchObject({ mode: 'local', sha256, size });
  expect((await f.register({ sha256, size })).status).toBe(200);
  expect(await (await f.authorize(path)).json()).toMatchObject({ mode: 'cloud', sha256, size });
  const override = `${platform}/desktop/${sha256}`;
  const changeOverride = (mode: string | null, revision: number) =>
    f.request(override, { token, method: 'PUT', body: { mode, revision } });
  expect((await changeOverride('local', 0)).status).toBe(200);
  expect(await (await f.authorize(path)).json()).toMatchObject({ mode: 'local' });
  expect((await changeOverride('redirect', 0)).status).toBe(409);
  expect((await changeOverride('redirect', 1)).status).toBe(200);
  expect(await (await f.authorize(path)).json()).toMatchObject({ mode: 'redirect' });
  expect((await changeOverride(null, 2)).status).toBe(200);

  const localFile = f.store.system.get<{ artifact_path: string }>('SELECT artifact_path FROM desktop_releases WHERE id = ?', [draft.id]);
  unlinkSync(localFile!.artifact_path);
  expect((await f.request(path)).status).toBe(404);
  expect(await (await f.authorize(path)).json()).toMatchObject({ mode: 'cloud', sha256, size });
  expect((await f.request(`${base}/${draft.id}/unpublish`, { token, body: { revision: revision + 1 } })).status).toBe(200);
  expect((await f.authorize(path)).status).toBe(404);
});

test('gateway authorization rechecks device contracts for agents and tools', async () => {
  const f = await fixture();
  const { token, scoped, tenantId } = await f.login();
  const bytes = 'agent fixture';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const agentCreated = await f.request('/platform/agent-releases', { token, body: {
    agent: 'codex', version: '0.171.0', os: 'darwin', arch: 'arm64', url: 'https://releases.openai.com/fixture',
    sha256, size: bytes.length, status: 'active',
  } });
  expect(agentCreated.status).toBe(201);
  const agent = await agentCreated.json() as Release;
  expect((await f.request(`/platform/agent-releases/${agent.id}/artifact`, { token, method: 'PUT', body: new Blob([bytes]) })).status).toBe(200);

  const toolBase = '/platform/tool-releases';
  const toolCreated = await f.request(toolBase, { token, body: {
    name: 'release-checklist', version: '1.0.0', kind: 'skill', agents: ['codex'],
  } });
  expect(toolCreated.status).toBe(201);
  const tool = await toolCreated.json() as Release;
  const raw = JSON.stringify({ files: [
    { path: 'SKILL.md', data: Buffer.from('---\nname: release-checklist\ndescription: Test fixture\n---\n').toString('base64') },
  ] });
  const uploaded = await f.request(`${toolBase}/${tool.id}/artifact?revision=${tool.revision}`, {
    token, method: 'PUT', body: new Blob([raw]), contentType: 'application/json',
  });
  expect(uploaded.status).toBe(200);
  const toolArtifact = await uploaded.json() as Release;
  expect((await f.request(`${toolBase}/${tool.id}/publish`, { token, body: { revision: toolArtifact.revision } })).status).toBe(200);

  const device = await f.request('/devices', { token: scoped, body: { name: 'macOS test', os: 'darwin', arch: 'arm64' } });
  expect(device.status).toBe(201);
  const { device_token: deviceToken } = await device.json() as { device_token: string };
  const agentAdminPath = `/agent-artifacts/${sha256}`;
  const agentPath = `/edge/agent-artifacts/${agent.id}`;
  const toolPath = `/edge/tool-artifacts/${tool.id}`;
  expect((await f.authorize(agentAdminPath)).status).toBe(401);
  expect(await (await f.authorize(agentAdminPath, token)).json()).toMatchObject({ mode: 'local', sha256, size: bytes.length });
  for (const path of [agentPath, toolPath]) {
    expect((await f.authorize(path, token)).status).toBe(401);
    expect((await f.authorize(path, deviceToken)).status).toBe(404);
  }

  function sign(revision: number, agents: string[], releases: string[], tools: string[]) {
    const values = { 'seats.limit': 2, 'lease.budget': 1_000, 'access.agents': agents, 'access.releases': releases, 'access.tools': tools };
    return f.request(`/platform/policy/contracts/${tenantId}/signatures`, { token, body: {
      expected_platform_revision: revision, expected_policy_revision: revision, base_revision: revision || null,
      reason: 'Artifact gateway fixture',
      entries: Object.entries(values).map(([id, adjustment]) => ({ clause_ref: { id, version: 1 }, template_ref: null, adjustment })),
    } });
  }
  expect((await sign(0, ['codex'], [agent.id], [tool.id])).status).toBe(201);
  expect(await (await f.authorize(agentPath, deviceToken)).json()).toMatchObject({ mode: 'local', sha256, size: bytes.length });
  expect(await (await f.authorize(toolPath, deviceToken)).json()).toMatchObject({
    mode: 'local', sha256: toolArtifact.sha256, size: toolArtifact.size, content_type: 'application/json',
  });
  expect((await f.request(`${platform}/agent`, { token, method: 'PUT', body: { mode: 'cloud', revision: 1 } })).status).toBe(200);
  expect((await f.register(agent)).status).toBe(200);
  unlinkSync(artifactPath(f.dataDir, sha256));
  expect(await (await f.authorize(agentPath, deviceToken)).json()).toMatchObject({ mode: 'cloud', sha256, size: bytes.length });
  expect((await sign(1, [], [], [])).status).toBe(201);
  expect((await f.authorize(agentPath, deviceToken)).status).toBe(404);
  expect((await f.authorize(toolPath, deviceToken)).status).toBe(404);
});
