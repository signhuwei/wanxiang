import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { startFakeUpstream } from './fake-upstream/index';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createServer } from '../../server/src/server';
import { MemoryPresence } from '../../server/src/presence';
import { seedTenant } from '../../server/src/seed';
import { encryptProviderSecret } from '../../server/src/provider-secret';
import { artifactPath } from '../../server/src/agent-catalog';
const model = 'gpt-5.4';

type WorkspaceRow = { id: string; display_name: string; session_count: number };
type SessionRow = { id: string; agent: string };
const hosts = ['claude-code', 'codex'] as const;
const cliPaths = { 'claude-code': 'ONEX_POC_CLAUDE', codex: 'ONEX_POC_CODEX', 'kimi-code': 'ONEX_POC_KIMI' } as const;
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1' };
function run(args: string[], cwd: string) {
  const command = Bun.spawnSync(args, { cwd, env: { ...env, HOME: cwd }, stdout: 'pipe', stderr: 'pipe' });
  assert.equal(command.exitCode, 0, command.stderr.toString().slice(-300));
  return command.stdout.toString().trim();
}
export async function until<T>(sample: () => Promise<T>, ready: (s: T) => boolean, label: string) {
  let lastError;
  for (let i = 0; i < 150; i++) {
    try { const v = await sample(); if (ready(v)) return v; } catch (error) { lastError = error; }
    await Bun.sleep(100);
  }
  throw new Error(label + ' timed out', { cause: lastError });
}
export function ipc(home: string, request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = connect(join(home, 'onexd.sock'));
    let reply = '';
    socket.setTimeout(60000, () => socket.destroy(new Error('IPC timeout')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => {
      reply += chunk.toString();
      if (!reply.includes('\n')) return;
      socket.destroy();
      try {
        const value = JSON.parse(reply);
        assert.equal(value.ok, true, JSON.stringify(value.error));
        resolve(value);
      } catch (e) { reject(e); }
    });
  });
}

export async function runNative(home:string, cwd:string, agent:typeof hosts[number], prompt:string) {
  const launch = await ipc(home,{cmd:'launch',agent,cwd,model,env:{PATH:env.PATH, TERM:'xterm-256color'}});
  const args = agent === 'codex' ? ['exec','--json',prompt] : ['-p',prompt];
  const proc = Bun.spawn([launch.program,...launch.args,...args], {env:launch.env,cwd:launch.cwd,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  const timeout = setTimeout(() => proc.kill('SIGKILL'), 75000);
  try {
    const [code,output,errors] = await Promise.all([proc.exited,proc.stdout.text(),proc.stderr.text()]);
    assert.equal(code,0,agent + ' ' + errors.slice(-300));
    assert.ok(output.includes('Hello from OneX.'),agent + ' response missing');
  } finally {
    clearTimeout(timeout);
    await ipc(home,{cmd:'launch_done',launch_id:launch.launch_id,exit_code:proc.exitCode ?? 1});
  }
}

export async function foundation(root: string, origin: string, cleanup: (() => unknown)[],
  selectedHosts: readonly (keyof typeof cliPaths)[] = hosts, edgeEndpoint?: (url:URL)=>Promise<string>) {
  const home = join(root, 'edge');
  const dataDir = join(root, 'server');
  const daemon = realpathSync(process.env.ONEX_POC_DAEMON!);
  const version = run([daemon, '--version'], root);

  const masterKey = randomBytes(32);
  const codes = new Map<string, string>();
  const service = await createServer({ hostname: '127.0.0.1', port: 0, dataDir, tenantCacheSize: 2, heartbeatMs: 15000,
    commit: 'workspace-smoke', masterKey, codeSecret: randomUUID(), deliverCode: (target, code) => { codes.set(target, code); }, presence: new MemoryPresence() });
  cleanup.push(() => service.close());
  async function request(path: string, token?: string, body?: string | object, method = body === undefined ? 'GET' : 'POST') {
    return fetch(new URL('/v1' + path, service.server.url), { method, headers: { 'Content-Type': 'application/json',
      ...(token && { authorization: 'Bearer ' + token }), ...(method !== 'GET' && { 'Idempotency-Key': randomUUID() }) },
      body: typeof body === 'string' ? body : JSON.stringify(body) });
  }
  async function api(path: string, token?: string, body?: string | object, method?: string) {
    const resp = await request(path, token, body, method);
    const result = await resp.text();
    assert.ok(resp.ok, path + ' ' + resp.status + ' ' + result.slice(0, 300));
    return result ? JSON.parse(result) : {};
  }
  const target = 'workspace@example.test';
  const { tenantId, inviteCode } = await seedTenant(service.store, { target, platformAdmin: true });
  const db = service.store.tenant(tenantId);
  await api('/auth/code', undefined, { target });
  const { token } = await api('/auth/login', undefined, { target, code: codes.get(target), kind: 'desktop' });
  const employeeTarget = 'member@workspace.test';
  await api('/auth/code', undefined, { target: employeeTarget });
  const employee = await api('/auth/login', undefined, { target: employeeTarget, code: codes.get(employeeTarget), invite_code: inviteCode, kind: 'desktop' });
  const scoped = await api('/auth/select-tenant', employee.token, { tenant_id: tenantId });
  const cli: { agent: keyof typeof cliPaths; id: string; version: string; sha256: string }[] = [];
  mkdirSync(join(dataDir, 'agent-artifacts'), { recursive: true });
  for (const agent of selectedHosts) {
    const path = realpathSync(process.env[cliPaths[agent]]!);
    const bytes = Bun.file(path);
    const hasher = new Bun.CryptoHasher('sha256');
    for await (const chunk of bytes.stream()) hasher.update(chunk);
    const sha256 = hasher.digest('hex');
    const versionText = run([path, '--version'], root);
    const version = versionText.match(/\d+\.\d+\.\d+/)![0];
    const id = 'rel_' + agent;
    copyFileSync(path, artifactPath(dataDir, sha256), constants.COPYFILE_FICLONE);
    await service.store.system.write(sql => sql.run(`INSERT INTO agent_releases(id,agent,version,os,arch,url,sha256,size,status)
      VALUES (?,?,?,'darwin','arm64','https://fixture.invalid/unused',?,?,'active')`, [id, agent, version, sha256, bytes.size]));
    cli.push({ agent, id, version, sha256 });
  }
  await service.store.system.write(sql => {
    sql.run("INSERT INTO providers(id,name,protocol,base_url,secret_ciphertext,status,auth,proxy) VALUES('prv_p','workspace','openai_chat',?,?,'active','bearer','none')",
      [origin, encryptProviderSecret(masterKey, 'prv_p', 'fixture-only')]);
    sql.run("INSERT INTO models(id,provider_id,upstream_name,display_name,context_window,status) VALUES('mdl_p','prv_p',?,?,32768,'active')", [model, model]);
    sql.run("INSERT INTO rates(model_id,input_milli_per_mtok,output_milli_per_mtok,cache_read_milli_per_mtok,cache_write_milli_per_mtok,effective_from) VALUES('mdl_p',100000,100000,0,0,?)", [new Date().toISOString()]);
  });
  await db.write(sql => sql.run(`INSERT INTO ledger(id,kind,amount_milli,"by",at,note) VALUES('led_p','topup',1000000,'fixture',?,'workspace')`, [new Date().toISOString()]));
  async function sign(ids: string[], shareSessions = false) {
    const path = '/platform/policy/contracts/' + tenantId;
    const head = await api(path, token);
    const terms = { 'access.agents': selectedHosts, 'access.releases': cli.map(c => c.id), 'access.tools': ids,
      'access.models': ['mdl_p'], 'network.providers': ['prv_p'], 'lease.budget': 100000, 'seats.limit': 5,
      ...(shareSessions && { 'session.share': true }) };
    return api(path + '/signatures', token, { expected_platform_revision: head.platform_revision,
      expected_policy_revision: head.policy_revision, base_revision: head.platform_revision || null, reason: 'Synthetic workspace',
      entries: Object.entries(terms).map(([id, adjustment]) => ({ clause_ref: { id, version: 1 }, template_ref: null, adjustment })) });
  }

  const endpoint = edgeEndpoint ? await edgeEndpoint(service.server.url) : 'ws://' + service.server.url.host + '/v1/edge/ws';
  const proc = Bun.spawn([daemon], { env: { ...env, HOME: root, ONEX_HOME: home, ONEX_ROUTER_PORT: '0',
    ONEX_SERVER: endpoint }, stdout: 'ignore', stderr: 'inherit' });
  cleanup.push(async () => { proc.kill(); await proc.exited; });
  const info = await until(() => ipc(home, { cmd: 'device_info' }), x => !!x.public_key, 'device key');
  const dev = await api('/devices', scoped.token, { name: 'workspace', os: 'darwin', arch: 'arm64', public_key: info.public_key });
  const owner = await api('/auth/select-tenant', token, {tenant_id:tenantId});
  async function enableLntn(version: '1.0.0' | '1.1.0' | '1.2.0' = '1.0.0') {
    const { cavePublisher } = await import('../../server/test/cave-package-fixture');
    const { lntnArtifact, lntnTool, lntnDraftArtifact, lntnDraftTool, lntnWorkflowArtifact, lntnWorkflowTool } = await import('../../server/src/lntn/tooth');
    const publisher = cavePublisher(service.server.url, tenantId, token);
    const packages = { '1.0.0': [lntnTool, lntnArtifact], '1.1.0': [lntnDraftTool, lntnDraftArtifact],
      '1.2.0': [lntnWorkflowTool, lntnWorkflowArtifact] } as const;
    const [tool, artifact] = packages[version];
    const release = await publisher.publish(tool, artifact);
    await sign([release.id], true);
    return release;
  }
  async function enableCaveReview(name: 'lntn' | 'onex-dongtian' = 'lntn') {
    const { enableCavePackage } = await import('../../server/test/cave-package-fixture');
    const target = 'reviewer@workspace.test';
    await api('/auth/code', undefined, { target });
    const account = await api('/auth/login', undefined, { target, code: codes.get(target), invite_code: inviteCode, kind:'desktop' });
    const reviewer = await api('/auth/select-tenant', account.token, { tenant_id: tenantId });
    const release = name === 'lntn' ? await enableLntn() : await enableCavePackage(service, tenantId, token);
    return { user: account.user.id as string, token: reviewer.token as string, release: release.id, port: service.server.port! };
  }
  return { version, home, db, cli, sign, origin: service.server.url.origin, platformToken:token as string, owner: owner.token as string, worker: scoped.token as string,
    workerId: employee.user.id as string, api, request, enableCaveReview, enableLntn, deviceId: dev.device_id as string, list: (path: string) => api(path, scoped.token),
    login: () => ipc(home, {cmd: 'login',token: dev.device_token}) };
}
// Run with the freshly built onexd and real macOS arm64 Claude Code and Codex binaries.
// The only model endpoint used is the loopback fake upstream.
if (import.meta.main) await checkWorkspaces();

async function checkWorkspaces() {
const root = realpathSync(mkdtempSync(join(tmpdir(), 'onex-workspace-')));
const cleanup: (() => unknown)[] = [];
try {
  assert.equal(process.platform + '/' + process.arch, 'darwin/arm64');
  const upstream = await startFakeUpstream({ port: 0 });
  cleanup.push(() => upstream.stop());
  const delegate = process.argv.includes('--delegate');
  assert(!delegate || process.argv.includes('--create-cave'), '--delegate needs --create-cave');
  const capture = delegate ? (await import('./member-work/native-cave-delegation')).captureModelInput(upstream.url) : null;
  if (capture) cleanup.push(() => capture.stop());
  const f = await foundation(root,capture?.origin ?? upstream.url.origin,cleanup);
  await f.sign([]);
  await f.login();
  cleanup.push(() => ipc(f.home,{cmd:'logout'}));
  await until(() => ipc(f.home, {cmd:'status'}), r => r.lease?.state === 'active', 'active lease');
  const createCave = process.argv.includes('--create-cave');
  const directories = createCave ? ['east'] : ['east','west'];
  const privateMarker = 'private-' + randomUUID();
  const excerpt = 'Review the sum of 12 and 18.';
  for (const folder of directories) {
    const cwd = join(root,folder);
    mkdirSync(cwd);
    run(['git','init','-q'],cwd);
    for (const agent of hosts) {
      const prompt = createCave ? privateMarker + ' ' + agent + '. ' + excerpt : 'Greet the reader in one sentence.';
      await runNative(f.home,cwd,agent,prompt);
    }
  }
  const groups = await until(() => f.list('/observe/workspaces'), r => r.items.length === directories.length && r.items.every((w:WorkspaceRow) => w.session_count === 2), 'workspace aggregation');
  if (!process.argv.includes('--legacy-edge')) {
    assert.deepEqual(groups.items.map((w:WorkspaceRow) => w.display_name).sort(), directories);
  }
  const expectedRoots = new Set(directories.map(name => createHash('sha256').update(join(root,name)).digest('hex')));
  const ids = new Set<string>();
  for (const group of groups.items) {
    const page = await f.list('/observe/sessions?workspace_id=' + group.id);
    assert.deepEqual(page.items.map((s:SessionRow) => s.agent).sort(), ['claude-code','codex']);
    const rootHashes = new Set<string>();
    for (const s of page.items as SessionRow[]) {
      ids.add(s.id);
      const start = f.db.get<{ payload_json: string }>(
        "SELECT payload_json FROM session_events WHERE session_id=? AND kind='session_start'", [s.id]);
      assert.ok(start);
      const payload = JSON.parse(start.payload_json);
      rootHashes.add(payload.cwd_hash);
      if (process.argv.includes('--legacy-edge')) assert.equal(Object.hasOwn(payload,'workspace'),false);
      else assert.equal(payload.workspace?.root_hash, payload.cwd_hash);
      assert.ok(f.db.get('SELECT 1 FROM usage WHERE session_id=?',[s.id]), 'missing usage');
      const events = f.db.all<{kind:string}>('SELECT kind FROM session_events WHERE session_id=?',[s.id]).map(e => e.kind);
      assert.ok(events.includes('assistant_message') && events.includes('session_start'), 'missing returned content');
    }
    assert.equal(rootHashes.size,1);
    assert.ok(expectedRoots.delete([...rootHashes][0]));
  }
  assert.equal(expectedRoots.size,0);
  assert.equal(ids.size,directories.length * hosts.length);
  const evidence = { daemon:f.version, agents:f.cli.map(({agent,version}) => ({agent,version})), workspaces:directories.length, nativeSessions:ids.size };
  if (createCave) {
    const { verifyNativeCave } = await import('./member-work/native-cave');
    const caveEvidence = await verifyNativeCave(f, groups.items[0].id, privateMarker, excerpt, capture && {capture,cwd:join(root,directories[0])});
    console.log(JSON.stringify({...evidence, ...caveEvidence}));
  } else console.log(JSON.stringify({...evidence,toolReleases:0}));
} finally {
  const errors = [];
  for (const action of cleanup.reverse()) {
    try { await action(); } catch (error) { errors.push(error); }
  }
  rmSync(root,{recursive:true,force:true});
  if (errors.length) throw new AggregateError(errors,'workspace fixture cleanup');
}
}
