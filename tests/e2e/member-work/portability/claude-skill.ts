import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caveTool } from '../../../../server/src/dongtian/tooth';
import { startFakeUpstream } from '../../fake-upstream/index';
import { foundation, ipc, until } from '../../workspace-return';

// Check the published skill through Claude's native slash command and a local model.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'onex-claude-skill-')));
const cleanup: (() => unknown)[] = [];
try {
  const upstream = await startFakeUpstream({port: 0});
  cleanup.push(() => upstream.stop());
  const inputs: string[] = [];
  const proxy = Bun.serve({hostname: '127.0.0.1', port: 0, async fetch(request) {
    const raw = await request.text();
    inputs.push(JSON.stringify(JSON.parse(raw).messages));
    return fetch(new URL(new URL(request.url).pathname, upstream.url), {
      method: 'POST', headers: {'content-type': 'application/json'}, body: raw,
    });
  }});
  cleanup.push(() => proxy.stop(true));
  const f = await foundation(root, proxy.url.origin, cleanup, ['claude-code']);
  const signed = await f.enableCaveReview('onex-dongtian');
  await f.sign([signed.release]);
  await f.login();
  cleanup.push(() => ipc(f.home, {cmd: 'logout'}));
  await until(() => ipc(f.home, {cmd: 'status'}), status => status.lease?.state === 'active', 'active lease');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const witness = '从私人对话带入材料时，只选择需要发布的文字。';
  async function invoke(expectSkill: boolean) {
    const launch = await ipc(f.home, {cmd: 'launch', agent: 'claude-code', cwd, model: 'gpt-5.4', env: {PATH: '/usr/bin:/bin'}});
    let code = 1;
    try {
      assert.equal(launch.args.includes('--plugin-dir'), expectSkill);
      inputs.length = 0;
      const prompt = expectSkill ? '/onex-managed:' + caveTool.name : 'Greet the reader.';
      const proc = Bun.spawn([launch.program, ...launch.args, '-p', prompt], {
        env: launch.env, cwd: launch.cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      });
      const timer = setTimeout(() => proc.kill('SIGKILL'), 45000);
      try {
        const [result, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        code = result;
        assert.equal(code, 0, err.slice(-450));
        assert(out.includes('Hello from OneX.'), out.slice(-350));
        assert(inputs.length > 0);
        assert.equal(inputs.some(input => input.includes(witness)), expectSkill, 'skill text in native request');
        return inputs.length;
      } finally { clearTimeout(timer); }
    } finally { await ipc(f.home, {cmd: 'launch_done', launch_id: launch.launch_id, exit_code: code}); }
  }
  const enabledCalls = await invoke(true);
  const before = await ipc(f.home, {cmd: 'status'});
  await f.sign([]);
  await until(() => ipc(f.home, {cmd: 'status'}), s => s.config_revision > before.config_revision, 'withdrawn skill');
  const withdrawnCalls = await invoke(false);
  console.log(JSON.stringify({platform: process.platform + '/' + process.arch, agent: f.cli[0],
    tooth: caveTool.version, enabledCalls, withdrawnCalls, bodyObserved: true, freshLaunchAfterWithdrawal: true}));
} finally {
  const errors = [];
  for (const close of cleanup.reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  rmSync(root, {recursive: true, force: true});
  if (errors.length) throw new AggregateError(errors, 'Could not clean up the isolated test');
}
