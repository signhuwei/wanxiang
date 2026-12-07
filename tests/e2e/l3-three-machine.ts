// L3 — two PHYSICAL machines, two member accounts.
//
// This fixture owns the Server (this host), the tenant, both member sessions,
// the provider route, the per-platform codex releases and the signed policies,
// then drives both remote Edges over SSH: tunnels, daemon start, registration,
// login, two native Codex turns each, and the ledger check. It writes
// <root>/report.json and exits non-zero unless every assertion passes.
//
// Configure the two machines with environment variables (see README.md):
//
//   ONEX_L3_EDGE_A_SSH=jsjk          ONEX_L3_EDGE_B_SSH=minidz
//   ONEX_L3_EDGE_A_HOME=/path/edge   ONEX_L3_EDGE_B_HOME=/path/edge
//   ONEX_L3_EDGE_A_CWD=/path         ONEX_L3_EDGE_B_CWD=/path
//   ONEX_L3_EDGE_A_DAEMON=./onexd    ONEX_L3_EDGE_B_DAEMON=/path/onexd
//   ONEX_L3_EDGE_A_OS=linux          ONEX_L3_EDGE_B_OS=darwin
//   ONEX_L3_EDGE_A_ARCH=x64          ONEX_L3_EDGE_B_ARCH=arm64
//   ONEX_L3_CODEX_SHA_LINUX=<sha> ONEX_L3_CODEX_SIZE_LINUX=<bytes>
//   ONEX_L3_CODEX_SHA_DARWIN=<sha> ONEX_L3_CODEX_SIZE_DARWIN=<bytes>
//
// The edges reach this Server through their own SSH reverse tunnels, which this
// script establishes (`-R <port>:127.0.0.1:<port>` for the Server and the fake
// upstream). Remote machines need python3 and git.
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, ftruncateSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { lntnArtifact, lntnTool } from '../../server/src/lntn/tooth';
import { MemoryPresence } from '../../server/src/presence';
import { encryptProviderSecret } from '../../server/src/provider-secret';
import { seedTenant } from '../../server/src/seed';
import { createServer } from '../../server/src/server';
import { cavePublisher } from '../../server/test/cave-package-fixture';
import { seedWorkMember } from '../../server/test/member-work-fixture';
import { startFakeUpstream } from './fake-upstream/index';

const root = process.env.ONEX_L3_ROOT ?? '/tmp/ox3';
const dataDir = root + '/server-data';
const port = Number(process.env.ONEX_L3_PORT ?? 18800);
const upstreamPort = Number(process.env.ONEX_L3_UPSTREAM_PORT ?? 18900);
const codexVersion = process.env.ONEX_L3_CODEX_VERSION ?? '0.164.0';
const model = 'gpt-5.4';
const prompt = process.env.ONEX_L3_PROMPT ?? 'Greet the reader in one sentence.';
const turns = Number(process.env.ONEX_L3_TURNS ?? 2);
const waitMs = Number(process.env.ONEX_L3_WAIT_MS ?? 15 * 60_000);
// Fresh database each run: the fixture seeds a tenant, releases and a provider
// route with fixed ids, so a reused data dir would collide on the primary keys.
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

type Edge = {
  key: 'A' | 'B'; ssh: string; name: string; os: string; arch: string; home: string; cwd: string; daemon: string;
  spawn: string; token?: string; deviceId?: string;
};
function edge(key: 'A' | 'B'): Edge {
  const env = (suffix: string) => process.env['ONEX_L3_EDGE_' + key + '_' + suffix];
  const required = (suffix: string) => {
    const value = env(suffix);
    if (!value) throw new Error('missing ONEX_L3_EDGE_' + key + '_' + suffix);
    return value;
  };
  return {
    key, ssh: required('SSH'), name: env('NAME') ?? 'l3-' + key.toLowerCase(),
    os: required('OS'), arch: required('ARCH'), home: required('HOME'), cwd: required('CWD'),
    daemon: required('DAEMON'), spawn: env('SPAWN') ?? (required('OS') === 'darwin' ? 'nohup' : 'setsid'),
  };
}

const assertions: Array<{ id: string; status: 'pass' | 'fail'; detail: string }> = [];
// Cleanup must run on failure too, or the next run inherits live tunnels and a
// bound port.
const cleanups: Array<() => Promise<unknown> | unknown> = [];
function check(id: string, ok: boolean, detail: string) {
  assertions.push({ id, status: ok ? 'pass' : 'fail', detail });
  return ok;
}
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const execFile = promisify(execFileCallback);

// `timeout` is in seconds here; child_process takes milliseconds. The calls
// must stay asynchronous: this process also serves the Server, so a blocking
// exec stops it from answering the Edge's WebSocket handshake and health
// checks for the whole duration of the call.
async function ssh(edge: Edge, command: string, timeout = 120) {
  try {
    const { stdout } = await execFile('ssh', ['-o', 'ConnectTimeout=15', edge.ssh, command],
      { encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`ssh ${edge.ssh} (limit ${timeout}s) \`${command.slice(0, 160)}\`: ${message}`);
  }
}

async function until<T>(probe: () => Promise<T> | T, done: (value: T) => boolean | Promise<boolean>, label: string, limit = waitMs) {
  const deadline = Date.now() + limit;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await probe();
    if (await done(last)) return last;
    await sleep(2000);
  }
  throw new Error('timeout waiting for ' + label + '; last=' + JSON.stringify(last)?.slice(0, 400));
}

async function main() {
  const edges = [edge('A'), edge('B')];

  // The edges reach this host through their own reverse tunnels. Stale tunnels
  // from a previous run would make ssh fail to bind the remote port, so they are
  // cleared first (local ssh processes only). The pattern must not start with a
  // dash: pkill would parse it as an option and silently kill nothing.
  const tunnels: Array<{ edge: Edge }> = [];
  for (const e of edges) {
    const stale = `ssh .*-R ${port}:127.0.0.1:${port} .*${e.ssh}`;
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await sleep(1000);
      try { execFileSync('pkill', ['-f', stale]); } catch { /* none */ }
      try {
        execFileSync('ssh', ['-f', '-N', '-o', 'ExitOnForwardFailure=yes',
          '-R', `${port}:127.0.0.1:${port}`,
          '-R', `${upstreamPort}:127.0.0.1:${upstreamPort}`, e.ssh], { timeout: 30_000 });
        lastError = undefined;
        break;
      } catch (error) { lastError = error; }
    }
    if (lastError) throw lastError;
    tunnels.push({ edge: e });
  }

  // The Server includes a release in the Edge config only when it holds the
  // artifact blob at <dataDir>/agent-artifacts/<sha256> (the Edge advertises an
  // agent cache, so releases are server artifacts). The Edge never downloads
  // it: each device directory is seeded with a verified install whose receipt
  // already carries the release sha. So a sparse file of the declared size
  // satisfies the delivery check without moving ~300 MB over the test link.
  for (const e of edges) {
    const platform = e.os === 'linux' ? 'LINUX' : 'DARWIN';
    const sha = process.env['ONEX_L3_CODEX_SHA_' + platform];
    const size = Number(process.env['ONEX_L3_CODEX_SIZE_' + platform] ?? 0);
    if (!sha || !size) continue;
    const path = join(dataDir, 'agent-artifacts', sha);
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(path, 'w');
    try { ftruncateSync(fd, size); } finally { closeSync(fd); }
    check(`l3.${e.key}.artifact`, statSync(path).size === size, `${e.name}: artifact placeholder ${size} bytes`);
  }

  const upstream = await startFakeUpstream({ port: upstreamPort });
  const codes = new Map<string, string>();
  const masterKey = randomBytes(32);
  const service = await createServer({
    hostname: '127.0.0.1', port, dataDir, tenantCacheSize: 4, heartbeatMs: 15_000,
    commit: 'l3-three-machine', masterKey, codeSecret: randomUUID(),
    deliverCode: (target, code) => { codes.set(target, code); },
    presence: new MemoryPresence(),
  });
  const origin = service.server.url.origin;
  cleanups.push(() => service.close(), () => upstream.stop());
  if (tunnels.length) cleanups.push(() => {
    for (const { edge } of tunnels) {
      try { execFileSync('pkill', ['-f', `ssh .*-R ${port}:127.0.0.1:${port} .*${edge.ssh}`]); } catch { /* already gone */ }
    }
  });

  async function api(path: string, token?: string, body?: object, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(new URL('/v1' + path, origin), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }),
        ...(method !== 'GET' && { 'Idempotency-Key': randomUUID() }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(path + ' ' + response.status + ' ' + text.slice(0, 300));
    return text ? JSON.parse(text) : {};
  }

  // Member A: owner + platform admin, code login -> global -> select-tenant.
  const ownerTarget = 'l3-owner@example.test';
  const { tenantId } = await seedTenant(service.store, { target: ownerTarget, platformAdmin: true });
  await api('/auth/code', undefined, { target: ownerTarget });
  const ownerLogin = await api('/auth/login', undefined,
    { target: ownerTarget, code: codes.get(ownerTarget), kind: 'desktop' });
  const platformToken = ownerLogin.token as string;
  const scopedA = (await api('/auth/select-tenant', platformToken, { tenant_id: tenantId })).token as string;

  // Member B: ordinary work member, password login is already tenant-scoped.
  const accountB = await seedWorkMember(service.store, tenantId, 'l3-b');
  const loginB = await api('/auth/password-login', undefined,
    { tenant: tenantId, username: 'l3-b', password: accountB.password, kind: 'desktop' });
  const scopedB = loginB.token as string;
  const userA = ownerLogin.user.id as string;
  edges[0].token = scopedA;
  edges[1].token = scopedB;

  // Lease grants are refused with cutoff_reason=balance without a tenant balance.
  await service.store.tenant(tenantId).write(sql => sql.run(
    `INSERT INTO ledger(id,kind,amount_milli,"by",at,note) VALUES('led_l3','topup',1000000,'fixture',?,'l3-three-machine')`,
    [new Date().toISOString()]));

  // One codex release row per platform: each edge selects by its own os/arch.
  // NOTE: edge arch_name() maps x86_64 -> x64, so `arch` must be x64.
  const releaseSpecs = [
    { id: 'rel_codex_linux', os: 'linux', arch: 'x64', sha: process.env.ONEX_L3_CODEX_SHA_LINUX, size: process.env.ONEX_L3_CODEX_SIZE_LINUX,
      url: `https://releases.openai.com/codex/${codexVersion}/codex-x86_64-unknown-linux-musl` },
    { id: 'rel_codex_darwin', os: 'darwin', arch: 'arm64', sha: process.env.ONEX_L3_CODEX_SHA_DARWIN, size: process.env.ONEX_L3_CODEX_SIZE_DARWIN,
      url: `https://releases.openai.com/codex/${codexVersion}/codex-aarch64-apple-darwin` },
  ];
  for (const spec of releaseSpecs) {
    if (!spec.sha || !spec.size) continue;
    await service.store.system.write(sql => sql.run(`INSERT INTO agent_releases(id,agent,version,os,arch,url,sha256,size,status)
      VALUES (?, 'codex', ?, ?, ?, ?, ?, ?, 'active')`,
      [spec.id, codexVersion, spec.os, spec.arch, spec.url, spec.sha, Number(spec.size)]));
  }

  // Provider route: base_url is what the EDGE dials, i.e. its own tunneled localhost.
  await service.store.system.write(sql => {
    sql.run("INSERT INTO providers(id,name,protocol,base_url,secret_ciphertext,status,auth,proxy) VALUES('prv_p','l3','openai_chat',?,?,'active','bearer','none')",
      ['http://127.0.0.1:' + upstreamPort, encryptProviderSecret(masterKey, 'prv_p', 'fixture-only')]);
    sql.run("INSERT INTO models(id,provider_id,upstream_name,display_name,context_window,status) VALUES('mdl_p','prv_p',?,?,32768,'active')", [model, model]);
    sql.run("INSERT INTO rates(model_id,input_milli_per_mtok,output_milli_per_mtok,cache_read_milli_per_mtok,cache_write_milli_per_mtok,effective_from) VALUES('mdl_p',100000,100000,0,0,?)", [new Date().toISOString()]);
  });

  // Publish the lntn tool and sign one tenant policy covering the codex releases.
  const publisher = cavePublisher(service.server.url, tenantId, platformToken);
  const lntnRelease = await publisher.publish(lntnTool, lntnArtifact);
  async function sign(terms: Record<string, unknown>) {
    const path = '/platform/policy/contracts/' + tenantId;
    const head = await api(path, platformToken);
    return api(path + '/signatures', platformToken, {
      expected_platform_revision: head.platform_revision, expected_policy_revision: head.policy_revision,
      base_revision: head.platform_revision || null, reason: 'L3 three-machine',
      entries: Object.entries(terms).map(([id, adjustment]) => ({ clause_ref: { id, version: 1 }, template_ref: null, adjustment })),
    });
  }
  await sign({
    'access.agents': ['codex'],
    'access.tools': [lntnRelease.id], 'access.models': ['mdl_p'], 'network.providers': ['prv_p'],
    'lease.budget': 100000, 'seats.limit': 5, 'session.share': true,
  });
  for (const userId of [userA, accountB.id]) {
    const current = await api('/policy/configurations/member/' + userId, scopedA);
    await api('/policy/configurations/member/' + userId, scopedA, {
      expected_platform_revision: current.platform_revision, expected_policy_revision: current.policy_revision,
      template_ref: null, selections: [],
    }, 'PUT');
  }

  // Bring both physical edges up. Always restart: a fresh process has no token,
  // so login cannot conflict with whatever account the previous run left behind,
  // and every run gets its own device identity. The restart mints a new device
  // directory, so seed_agent copies the already-verified Codex installation over
  // instead of re-downloading it.
  const helper = join(root, 'edge.py');
  copyFileSync(new URL('./l3-three-machine/edge.py', import.meta.url), helper);
  for (const e of edges) {
    const remoteHelper = e.cwd + '/edge.py';
    await execFile('scp', ['-q', helper, `${e.ssh}:${remoteHelper}`], { timeout: 60_000 });    const daemonName = e.daemon.split('/').pop()!;
    // Only match the exact daemon name: pkill -f with a path also matches the
    // remote shell's own command line and kills the SSH session.
    const kill = `pkill -x ${daemonName} 2>/dev/null; true`;
    // The daemon is spawned by edge.py (detached), not by the remote shell: a
    // backgrounded shell job keeps the SSH channel open and the start hangs.
    const start = `python3 ${remoteHelper} spawn ${e.home} ${e.cwd} ${e.daemon} `
      + `ws://127.0.0.1:${port}/v1/edge/ws ${e.cwd}/onexd.log`;
    await ssh(e, kill, 30);
    await ssh(e, start, 60);
    await sleep(2000);
    const info = JSON.parse(await ssh(e, `python3 ${remoteHelper} device_info ${e.home}`, 120));
    const seeded = JSON.parse(await ssh(e, `python3 ${remoteHelper} seed_agent ${e.home} codex`, 300));
    check(`l3.${e.key}.agent-cache`, typeof seeded.seeded === 'number',
      `${e.name}: seeded ${seeded.seeded} device dir(s) from ${seeded.donor}`);
    // Prove the Edge reaches this Server through its own tunnel before login;
    // a timeout here is a forwarding problem, not an authentication one.
    const probe = JSON.parse(await ssh(e, `python3 ${remoteHelper} probe http://127.0.0.1:${port}/v1/healthz`, 30));
    check(`l3.${e.key}.route`, probe.status === 200, `${e.name} healthz=${probe.status ?? probe.error}`);
    // The Edge dials the provider through its own tunnel, not through the
    // Server. Prove that leg separately: a 200 on healthz only covers port
    // 18800, and the two forwards can fail independently.
    let tunnel: { ok?: boolean; error?: string } = {};
    try {
      tunnel = JSON.parse(await ssh(e, `python3 ${remoteHelper} tcp 127.0.0.1 ${upstreamPort}`, 30));
    } catch (error) { tunnel = { ok: false, error: failure(error) }; }
    check(`l3.${e.key}.upstream-tunnel`, tunnel.ok === true,
      `${e.name} tcp 127.0.0.1:${upstreamPort} ${tunnel.ok ? 'open' : 'failed: ' + tunnel.error}`);
    const device = await api('/devices', e.token!, { name: e.name, os: e.os, arch: e.arch, public_key: info.public_key });
    e.deviceId = device.device_id;
    check(`l3.${e.key}.identity`, /^dev_[0-9A-Z]{26}$/.test(device.device_id),
      `${e.name} registered ${device.device_id} (${e.os}/${e.arch})`);
    const login = JSON.parse(await ssh(e, `python3 ${remoteHelper} login ${e.home} ${device.device_token}`, 180));
    check(`l3.${e.key}.lease`, login.state === 'active', `${e.name} lease=${login.state}`);
    const workdir = e.cwd + '/work-' + e.key.toLowerCase();
    await ssh(e, `python3 ${remoteHelper} run ${e.home} ${workdir} ${model} ${turns} ${JSON.stringify(prompt)}`, 900);
    check(`l3.${e.key}.native`, true, `${e.name} ran ${turns} native codex turn(s)`);
  }
  check('l3.distinct-devices', new Set(edges.map(e => e.deviceId)).size === 2,
    `device ids: ${edges.map(e => e.deviceId).join(', ')}`);

  // Usage must land per device with a bound native session, then settle once.
  const tenant = service.store.tenant(tenantId);
  const usage = await until(
    async () => await tenant.write(sql => sql.all<{ device_id: string; session_id: string | null; cost_milli: number; settlement_status: string }>(
      'SELECT device_id, session_id, cost_milli, settlement_status FROM usage ORDER BY at')),
    rows => edges.every(e => rows.some(row => row.device_id === e.deviceId && row.session_id)),
    'native usage from both devices');
  for (const e of edges) {
    const own = usage.filter(row => row.device_id === e.deviceId);
    check(`l3.${e.key}.usage`, own.length >= turns && own.every(row => row.session_id && row.cost_milli > 0),
      `${e.name}: ${own.length} usage row(s), sessions bound, cost ${own.reduce((sum, row) => sum + row.cost_milli, 0)} milli`);
  }
  const duplicate = await tenant.write(sql => sql.get<{ n: number; d: number }>(
    'SELECT count(*) AS n, count(DISTINCT device_id || seq) AS d FROM usage'));
  check('l3.usage-unique', !!duplicate && duplicate.n === duplicate.d,
    `${duplicate?.n} usage rows, ${duplicate?.d} distinct (device_id, seq)`);

  // Ledger: settlement is deferred until the active lease renews (up to ~8 min),
  // so for the P0 gate only the no-overcharge invariant is asserted. Set
  // ONEX_L3_SETTLE_MS>0 to also wait for reconciliation and require equality.
  const totals = await tenant.write(sql => ({
    usage: sql.get<{ n: number }>('SELECT coalesce(sum(cost_milli), 0) AS n FROM usage WHERE complete = 1')!,
    settle: sql.get<{ n: number }>('SELECT coalesce(sum(amount_milli), 0) AS n FROM ledger WHERE kind = ?', ['settle'])!,
  }));
  check('l3.ledger-not-overcharged', totals.settle.n <= totals.usage.n,
    `ledger settle ${totals.settle.n} milli <= usage ${totals.usage.n} milli`);
  const settleMs = Number(process.env.ONEX_L3_SETTLE_MS ?? 0);
  if (settleMs > 0) {
    const settled = await until(
      async () => await tenant.write(sql => sql.all<{ device_id: string; cost_milli: number; settlement_status: string }>(
        'SELECT device_id, cost_milli, settlement_status FROM usage WHERE complete = 1')),
      rows => rows.every(row => row.settlement_status === 'reconciled'),
      'usage reconciliation (lease renewal)', settleMs);
    const after = await tenant.write(sql => ({
      usage: sql.get<{ n: number }>('SELECT coalesce(sum(cost_milli), 0) AS n FROM usage WHERE complete = 1')!,
      settle: sql.get<{ n: number }>('SELECT coalesce(sum(amount_milli), 0) AS n FROM ledger WHERE kind = ?', ['settle'])!,
    }));
    check('l3.ledger-balanced', after.settle.n === after.usage.n && settled.length > 0,
      `after reconciliation: settle ${after.settle.n} = usage ${after.usage.n} milli`);
  }

  // Leave the edge daemons running: the next run restarts them anyway and seeds
  // the verified Codex installation, so a rerun does not re-download the release.
}

let fatal: unknown;
const started = Date.now();
try {
  await main();
} catch (error) {
  fatal = error;
  assertions.push({ id: 'fixture.invariant', status: 'fail', detail: failure(error) });
} finally {
  for (const action of cleanups.reverse()) {
    try { await action(); } catch (error) { console.error('cleanup failed:', failure(error)); }
  }
}

const failed = !!fatal || assertions.some(value => value.status === 'fail');
const report = {
  level: 'L3',
  banner: 'L3 — two physical machines, two member accounts, native Codex usage on both',
  startedAt: new Date(started).toISOString(),
  durationMs: Date.now() - started,
  assertions,
  strict: process.env.ONEX_L3_ALLOW_BLOCKED !== '1' && process.env.ONEX_L3_STRICT !== '0',
  ok: !failed,
};
console.log(JSON.stringify(report, null, 2));
try { writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2)); } catch { /* root may be gone */ }
// Force the exit: the Server and fake upstream can keep handles (and their
// ports) alive after close(), which would make the next run fail to bind.
process.exit(failed ? 1 : 0);
