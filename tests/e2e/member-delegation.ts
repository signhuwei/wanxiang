// Run with a locally built ONEX_POC_DAEMON, ONEX_CLI and the signed native ONEX_POC_CODEX executable.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeUpstream } from './fake-upstream/index';
import { foundation, ipc, until } from './workspace-return';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'onex-delegation-')));
const cleanup: (() => unknown)[] = [];
try {
  const fake = await startFakeUpstream({port: 0});
  cleanup.push(() => fake.stop());
  const description = 'Report the model response to this task.';
  let title = '';
  let continueTurn = false;
  let calls = 0;
  let entered = Promise.withResolvers<void>();
  let allowReturn = Promise.withResolvers<void>();
  const proxy = Bun.serve({hostname: '127.0.0.1', port: 0, async fetch(request) {
    const raw = await request.text();
    calls++;
    assert(raw.includes(title) && raw.includes(description), 'missing task material in native input');
    entered.resolve();
    await allowReturn.promise;
    if (continueTurn) {
      // A harmless native tool turn obliges this same Codex process to request its next inference.
      const chunk = (choices: object[], usage?: object) => 'data: ' + JSON.stringify({id: 'chatcmpl_tool',
        object: 'chat.completion.chunk', model: JSON.parse(raw).model, created: 1, choices, usage}) + '\n\n';
      const delta = {role: 'assistant', tool_calls: [{index: 0, id: 'call_plan_1', type: 'function',
        function: {name: 'update_plan', arguments: JSON.stringify({plan: [{step: 'Verify receipt', status: 'completed'}]})}}]};
      const sse = chunk([{index: 0, delta, finish_reason: null}]) +
        chunk([{index: 0, delta: {}, finish_reason: 'tool_calls'}]) +
        chunk([], {prompt_tokens: 9, completion_tokens: 6, total_tokens: 15}) + 'data: [DONE]\n\n';
      return new Response(sse, {headers: {'content-type': 'text/event-stream'}});
    }
    return fetch(new URL(new URL(request.url).pathname, fake.url), {
      method: 'POST', headers: {'content-type': 'application/json'}, body: raw,
    });
  }});
  cleanup.push(() => proxy.stop(true));
  const f = await foundation(root, proxy.url.origin, cleanup, ['codex']);
  await f.enableLntn();
  await f.login();
  cleanup.push(() => ipc(f.home, {cmd: 'logout'}));
  await until(() => ipc(f.home, {cmd: 'status'}), r => r.lease?.state === 'active', 'active device lease');
  const devices = readdirSync(join(f.home, 'devices'));
  assert.equal(devices.length, 1);
  const results = join(f.home, 'devices', devices[0], 'task-results');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  assert.equal(Bun.spawnSync(['git', 'init', '-q'], {cwd}).exitCode, 0);
  const env = {PATH: '/usr/bin:/bin', HOME: root, ONEX_HOME: f.home, LANG: 'en_US.UTF-8'};
  const run = (id: string) => Bun.spawn([realpathSync(process.env.ONEX_CLI!), 'run', 'codex', '--delegation', id],
    {cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'});

  for (const scenario of ['complete', 'stop-before-result', 'stop-before-next-inference']) {
    const stop = scenario !== 'complete';
    continueTurn = scenario === 'stop-before-next-inference';
    entered = Promise.withResolvers<void>();
    allowReturn = Promise.withResolvers<void>();
    title = 'Audit count ' + crypto.randomUUID();
    const task = await f.api('/member-tasks', f.owner, {assignee_id: f.workerId, title, description});
    const path = '/member-tasks/' + task.id;
    const claim = await f.api(path + '/claim', f.worker, {revision: task.revision});
    const grants = path + '/delegations';
    const grant = await f.api(grants, f.worker, {revision: claim.revision, agent: 'codex', budget_milli: 20_000});
    const startCalls = calls;
    const proc = run(grant.id);
    const stdout = new Response(proc.stdout).text();
    const stderr = new Response(proc.stderr).text();
    const timeout = setTimeout(() => { proc.kill(); allowReturn.resolve(); }, 60_000);
    try {
      await Promise.race([entered.promise, proc.exited.then(async code => {
        throw new Error('Codex exited before model: ' + code + ' ' + (await stderr).slice(-1100) + ' ' + (await stdout).slice(-400));
      })]);
      const outstanding = await f.api(grants, f.worker);
      const hold = outstanding.items[0];
      assert.equal(hold.id, grant.id);
      assert(hold.native_session_id && hold.device_id === f.deviceId && hold.reserved_milli > 0 && hold.used_milli === 0);
      if (stop) await f.api(grants + '/' + grant.id + '/stop', f.owner, {revision: outstanding.revision});
      allowReturn.resolve();

      const [code, output, errors] = await Promise.all([proc.exited, stdout, stderr]);
      assert.equal(code, stop ? 1 : 0, errors.slice(-400) + ' ' + output.slice(-400));
      if (continueTurn) assert.match(errors + output, /403|委派已停止|delegation_denied/);
      else assert(output.includes('Hello from OneX.'));
      const settled = await until(() => f.api(grants, f.worker), row => row.items[0].used_milli > 0, 'WS usage settlement');
      const final = settled.items[0];
      assert.equal(final.reserved_milli, 0);
      assert(final.used_milli < hold.reserved_milli && final.stopped_at);
      const line = f.db.get<{cost_milli: number; matches: number}>(`SELECT u.cost_milli,
        (json_extract(i.payload_json,'$.native_session_id')=u.session_id
          AND json_extract(i.payload_json,'$.lease_id')=u.lease_id
          AND i.key=u.request_id AND json_extract(i.payload_json,'$.model_id')=u.model_id) matches
        FROM idempotency i JOIN usage u ON u.device_id=json_extract(i.payload_json,'$.device_id') AND u.request_id=i.key
        WHERE json_extract(i.payload_json,'$.delegation_id')=? AND u.complete=1`, [grant.id]);
      assert.deepEqual(line, {cost_milli: final.used_milli, matches: 1});
      if (stop) {
        assert.equal(final.result, null);
        if (!continueTurn) {
          assert(output.includes('delegation_result'));
          assert(existsSync(join(results, hold.session_id, 'pending')));
        }
      } else {
        const result = await f.api(grants + '/' + grant.id + '/result', f.owner);
        assert.equal(result.content.trim(), 'Hello from OneX.');
        assert.equal(result.sha256, createHash('sha256').update(result.content).digest('hex'));
        assert.equal(final.result.sha256, result.sha256);
        assert.equal((await f.api(path, f.worker)).status, 'working');
        const pending = join(results, hold.session_id, 'pending');
        assert(!existsSync(pending));
        // Re-create the durable pending file as it exists on a lost result ACK.
        writeFileSync(pending, result.content, {flag: 'wx', mode: 0o600});
        const retry = run(grant.id);
        const recovered = new Response(retry.stdout).text();
        assert.equal(await retry.exited, 0);
        assert.equal(JSON.parse(await recovered).delegation_result, true);
        assert(!existsSync(pending));
      }
      const denied = run(grant.id);
      assert.notEqual(await denied.exited, 0);
      assert.equal(calls - startCalls, 1);
      console.log(JSON.stringify({agent: f.cli[0].version, upstream_calls: calls - startCalls,
        reserved_milli: hold.reserved_milli, settled_milli: final.used_milli, scenario, task_result: !stop}));
    } finally {
      clearTimeout(timeout);
      allowReturn.resolve();
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
    }
  }

  const poorTask = await f.api('/member-tasks', f.owner, {assignee_id: f.workerId, title: 'One milli available', description});
  const path = '/member-tasks/' + poorTask.id;
  const claim = await f.api(path + '/claim', f.worker, {revision: poorTask.revision});
  const grant = await f.api(path + '/delegations', f.worker, {revision: claim.revision, agent: 'codex', budget_milli: 1});
  const before = calls;
  const tooSmall = run(grant.id);
  const timeout = setTimeout(() => tooSmall.kill(), 45_000);
  try {
    const [code, stderr] = await Promise.all([tooSmall.exited, new Response(tooSmall.stderr).text()]);
    assert.notEqual(code, 0);
    assert.match(stderr, /403|预算不足|delegation_denied/);
    const {items} = await f.api(path + '/delegations', f.worker);
    assert.equal(items[0].used_milli, 0);
    assert.equal(items[0].reserved_milli, 0);
    assert.equal(calls, before);
    console.log(JSON.stringify({agent: f.cli[0].version, scenario: 'budget-too-small', upstream_calls: 0, settled_milli: 0}));
  } finally { clearTimeout(timeout); }

} finally {
  try { for (const close of cleanup.reverse()) await close(); }
  finally { rmSync(root, {recursive: true, force: true}); }
}
