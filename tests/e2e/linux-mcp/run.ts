import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { artifactPath } from '../../../server/src/agent-catalog';
import { MemoryPresence } from '../../../server/src/presence';
import { encryptProviderSecret } from '../../../server/src/provider-secret';
import { seedTenant } from '../../../server/src/seed';
import { createServer } from '../../../server/src/server';

const cli = process.env.ONEX_TEST_LINUX_CODEX;
const daemon = process.env.ONEX_TEST_LINUX_ONEXD;
assert(cli && daemon, 'Set ONEX_TEST_LINUX_CODEX and ONEX_TEST_LINUX_ONEXD');
const root = mkdtempSync(join(tmpdir(), 'onex-linux-mcp-'));
const masterKey = randomBytes(32);
const codes = new Map<string, string>();
let server: Awaited<ReturnType<typeof createServer>> | undefined;
let child: ReturnType<typeof spawn> | undefined;
try {
  server = await createServer({
    dataDir: root, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 1000,
    commit: 'linux-mcp-acceptance', codeSecret: randomUUID(), masterKey, presence: new MemoryPresence(),
    deliverCode: (target, code) => { codes.set(target, code); }
  });
  const { store } = server;
  const origin = server.server.url;
  const submit = async (path: string, token?: string, body?: object | string, method = body === undefined ? 'GET' : 'POST', expected?: number) => {
    const res = await fetch(new URL('/v1' + path, origin), {
      method, headers: {
        'content-type': 'application/json', 'Idempotency-Key': randomUUID(),
        ...(token && { Authorization: 'Bearer ' + token })
      }, body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    if (expected !== undefined) { assert.equal(res.status, expected, path); return; }
    assert(res.ok, path + ' ' + res.status);
    return res.json();
  };
  // A driver can forward the loopback port through SSH to a separate Linux machine.
  // Both local and remote drivers exchange only test device credentials over stdin.
  const driver = process.env.ONEX_TEST_LINUX_DRIVER;
  child = driver ? spawn(driver, [origin.port]) : spawn('python3', [join(import.meta.dir, 'native.py'), origin.port, daemon, cli]);
  child.stderr!.pipe(process.stderr);
  const output = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  async function next() {
    const line = await output.next();
    assert(!line.done, 'Linux driver exited');
    return JSON.parse(line.value);
  }
  const ready = await next();
  const nativeHash = new Bun.CryptoHasher('sha256');
  for await (const part of Bun.file(cli).stream()) nativeHash.update(part);
  const digest = nativeHash.digest('hex');
  assert.equal(ready.cli_sha256, digest);
  const artifact = artifactPath(root, digest);
  mkdirSync(join(root, 'agent-artifacts'), { recursive: true });
  copyFileSync(cli, artifact, constants.COPYFILE_FICLONE);
  const release = 'rel_linux_codex';
  const target = 'mcp-owner@example.test';
  const { tenantId, inviteCode } = await seedTenant(store, { target, platformAdmin: true });
  async function login(target: string, invite?: string) {
    await submit('/auth/code', undefined, { target });
    return submit('/auth/login', undefined, { target, code: codes.get(target), kind: 'desktop', ...(invite && { invite_code: invite }) });
  }
  const admin = (await login(target)).token;
  const member = await login('mcp-member@example.test', inviteCode);
  const scoped = (await submit('/auth/select-tenant', member.token, { tenant_id: tenantId })).token;
  const dev = await submit('/devices', scoped, { name: 'test-linux', os: 'linux', arch: 'x64', public_key: ready.public_key });
  await store.system.write(sql => {
    sql.run("INSERT INTO agent_releases(id,agent,version,os,arch,url,sha256,size,status) VALUES (?,'codex',?,'linux','x64','https://releases.openai.com/test-only',?,?,'active')",
      [release, ready.version, digest, statSync(cli).size]);
    sql.run("INSERT INTO providers(id,name,protocol,base_url,secret_ciphertext,status,auth,proxy) VALUES ('prv_probe','unused','openai_chat','http://127.0.0.1:1',?,'active','bearer','none')",
      [encryptProviderSecret(masterKey, 'prv_probe', 'fixture-only')]);
    sql.run("INSERT INTO models(id,provider_id,upstream_name,display_name,context_window,status) VALUES ('mdl_probe','prv_probe','review','review',32768,'active')");
    sql.run("INSERT INTO rates(model_id,input_milli_per_mtok,output_milli_per_mtok,cache_read_milli_per_mtok,cache_write_milli_per_mtok,effective_from) VALUES ('mdl_probe',1000,1000,0,0,?)", [new Date().toISOString()]);
  });
  await store.tenant(tenantId).write(sql => sql.run("INSERT INTO ledger(id,kind,amount_milli,at) VALUES ('led_probe','topup',1000000,?)", [new Date().toISOString()]));
  const base = '/platform/tool-releases';
  const draft = await submit(base, admin, { kind: 'mcp', delivery: 'selected', name: 'linux-proof', version: '1', os: 'linux', arch: 'x64', agents: ['codex'], entrypoint: 'run' });
  const source = readFileSync(join(import.meta.dir, 'probe.py'));
  const blob = JSON.stringify({ files: [{ path: 'run', data: source.toString('base64') }] });
  const uploaded = await submit(base + '/' + draft.id + '/artifact?revision=1', admin, blob, 'PUT');
  const published = await submit(base + '/' + draft.id + '/publish', admin, { revision: uploaded.revision });
  assert.equal(published.sha256, createHash('sha256').update(blob).digest('hex'));
  async function sign(tools: string[]) {
    const path = '/platform/policy/contracts/' + tenantId;
    const head = await submit(path, admin);
    const values = {
      'seats.limit': 5, 'access.agents': ['codex'], 'access.models': ['mdl_probe'], 'access.releases': [release],
      'network.providers': ['prv_probe'], 'access.tools': tools, 'lease.budget': 100000
    };
    return submit(path + '/signatures', admin, {
      expected_platform_revision: head.platform_revision, expected_policy_revision: head.policy_revision,
      base_revision: head.platform_revision || null, reason: 'Linux MCP acceptance',
      entries: Object.entries(values).map(([id, adjustment]) => ({ clause_ref: { id, version: 1 }, template_ref: null, adjustment }))
    });
  }
  await sign([draft.id]);
  const nonce = randomUUID();
  child.stdin!.write(JSON.stringify({ token: dev.device_token, nonce, entry_sha256: createHash('sha256').update(source).digest('hex') }) + '\n');
  const allowed = await next();
  assert.equal(allowed.text, 'Linux/x86_64 ' + nonce);
  const revoked = await sign([]);
  await submit('/edge/tool-artifacts/' + draft.id, dev.device_token, undefined, 'GET', 404);
  child.stdin!.end(JSON.stringify({ policy_revision: revoked.policy_revision }) + '\n');
  const denied = await next();
  assert.equal(denied.advertised, false);
  assert.notEqual(denied.thread, allowed.thread);
  assert.equal((await output.next()).done, true);
  assert.equal(child.exitCode ?? await new Promise(resolve => child!.once('exit', resolve)), 0);
  console.log(JSON.stringify({
    release: draft.id, sha256: published.sha256, daemon: ready.daemon_sha256, uid: ready.uid,
    codex: ready.version, original_thread: allowed.thread, native_result: allowed.text, fresh_thread: denied.thread, revoked_download: 404, revoked_advertised: false
  }));
} finally {
  child?.stdin?.destroy();
  if (child?.exitCode === null) child.kill();
  await server?.close();
  rmSync(root, { recursive: true, force: true });
}
