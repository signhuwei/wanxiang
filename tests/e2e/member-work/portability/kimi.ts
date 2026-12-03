// macOS ARM64, Kimi Code 2.3.0. Isolated tenant, native host, loopback model.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caveArtifact, caveArtifactSha, caveTool, legacyCaveTool } from '../../../../server/src/dongtian/tooth';
import { startFakeUpstream } from '../../fake-upstream/index';
import { foundation, ipc, until } from '../../workspace-return';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'onex-kimi-')));
const cleanup: (() => unknown)[] = [];
const releaseBinaryHash = '33eb2b6201ec4864daba89f57e4913126b483fdbe22d70411691ef7dbfca190d';
const name = caveTool.name;
const files = (JSON.parse(caveArtifact).files as {path:string;data:string}[])
  .map(file => ({path:file.path, bytes:Buffer.from(file.data,'base64')}));
const skill = files.find(file => file.path === 'SKILL.md')!.bytes.toString();
const skillBody = skill.split(/^---\s*$/m).at(-1)!.trim();
type Message = {role:string; content:string|{text?:string}[]|null};
const captured: Message[][] = [];
function messageText(messages:Message[]) {
  return messages.flatMap(({content}) => typeof content === 'string' ? [content]
    : (content ?? []).map(block => block.text ?? '')).join('\n');
}

try {
  assert.equal(process.platform+'/'+process.arch,'darwin/arm64');
  const binary = Bun.file(realpathSync(process.env.ONEX_POC_KIMI!));
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of binary.stream()) hasher.update(chunk);
  assert.equal(hasher.digest('hex'),releaseBinaryHash);
  const fake = await startFakeUpstream({port:0});
  cleanup.push(() => fake.stop());
  const proxy = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request) {
    const raw = await request.text();
    const input = JSON.parse(raw);
    captured.push(input.messages);
    if (captured.length === 1 && messageText(input.messages).includes('- '+name+':')) {
      const skillTool = input.tools.find((tool:{function:{name:string}}) => tool.function.name === 'Skill');
      assert.deepEqual(skillTool.function.parameters.required,['skill']);
      const call = {id:'call_qualification',type:'function',function:{name:'Skill',arguments:JSON.stringify({skill:name})}};
      const common = {id:'kimi-qualification',created:1,model:input.model};
      if (!input.stream) return Response.json({...common,object:'chat.completion',choices:[{
        index:0,message:{role:'assistant',content:null,tool_calls:[call]},finish_reason:'tool_calls'}],
        usage:{prompt_tokens:12,completion_tokens:5,total_tokens:17}});
      const frame = (delta:object, finish:string|null) => 'data: '+JSON.stringify({...common,object:'chat.completion.chunk',
        choices:[{index:0,delta,finish_reason:finish}]})+'\n\n';
      const done = 'data: '+JSON.stringify({...common,object:'chat.completion.chunk',choices:[],
        usage:{prompt_tokens:12,completion_tokens:5,total_tokens:17}})+'\n\ndata: [DONE]\n\n';
      return new Response(frame({role:'assistant',tool_calls:[{index:0,...call}]},null)+frame({},'tool_calls')+done,
        {headers:{'content-type':'text/event-stream'}});
    }
    return fetch(new URL(new URL(request.url).pathname,fake.url),{method:'POST',headers:{'Content-Type':'application/json'},body:raw});
  }});
  cleanup.push(() => proxy.stop(true));
  const f = await foundation(root,proxy.url.origin,cleanup,['kimi-code']);
  const cwd = join(root,'member-work');
  mkdirSync(cwd);
  async function publish(metadata:typeof caveTool|typeof legacyCaveTool) {
    const base = '/platform/tool-releases';
    const draft = await f.api(base,f.platformToken,metadata);
    const path = base+'/'+draft.id;
    const uploaded = await f.api(path+'/artifact?revision='+draft.revision,f.platformToken,caveArtifact,'PUT');
    const published = await f.api(path+'/publish',f.platformToken,{revision:uploaded.revision});
    assert.equal(published.sha256,caveArtifactSha);
    return published.id as string;
  }
  async function launchWith(expectSkill:boolean) {
    const launch = await ipc(f.home,{cmd:'launch',agent:'kimi-code',cwd,model:'gpt-5.4',env:{TERM:'xterm',LANG:'en_US.UTF-8'}});
    let exitCode = 1;
    try {
      const offset = launch.args.indexOf('--skills-dir');
      assert(offset>=0);
      const skillRoot = join(launch.args[offset+1],name);
      assert.equal(existsSync(skillRoot),expectSkill);
      if (expectSkill) for (const file of files) assert.deepEqual(readFileSync(join(skillRoot,file.path)), file.bytes);
      captured.length=0;
      const prompt = 'Use available guidance to explain the member workspace.';
      const proc = Bun.spawn([launch.program,...launch.args,'-p',prompt],{env:launch.env,cwd:launch.cwd,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
      const timer = setTimeout(()=>proc.kill('SIGKILL'),30000);
      try {
        const [code,out,err] = await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
        exitCode = code;
        assert.equal(code,0,err.slice(-900)+' '+out.slice(-300));
        assert(out.includes('Hello from OneX.'),out.slice(-450));
        assert.equal(captured.length,expectSkill ? 2 : 1);
        const discovery = messageText(captured[0]);
        assert.equal(discovery.includes('- '+name+':'),expectSkill,'Native skill catalog');
        assert(!discovery.includes(skillBody),'Skill body must be loaded on demand');
        if (expectSkill) {
          const secondTurn = messageText(captured[1]);
          assert(secondTurn.includes(skillBody),'Native tool supplied the complete skill body');
        }
        return captured.length;
      } finally {clearTimeout(timer);}
    } finally {await ipc(f.home,{cmd:'launch_done',launch_id:launch.launch_id,exit_code:exitCode});}
  }

  const legacy = await publish(legacyCaveTool);
  const current = await publish(caveTool);
  await f.sign([legacy]);
  await f.login();
  cleanup.push(() => ipc(f.home,{cmd:'logout'}));
  await until(()=>ipc(f.home,{cmd:'status'}),row=>row.lease?.state==='active','active lease');
  const controlCalls = await launchWith(false);
  async function changeSignedReleases(ids:string[]) {
    const before = await ipc(f.home,{cmd:'status'});
    await f.sign(ids);
    await until(()=>ipc(f.home,{cmd:'status'}),row=>row.config_revision>before.config_revision,
      'Edge received new policy revision');
  }
  await changeSignedReleases([current]);
  assert((await f.list('/caves')).actions.includes('create'));
  const currentCalls = await launchWith(true);
  await changeSignedReleases([]);
  assert(!(await f.list('/caves')).actions.includes('create'));
  const revokedCalls = await launchWith(false);
  console.log(JSON.stringify({host:'kimi-code',version:f.cli[0].version,platform:'darwin/arm64',binary_sha256:releaseBinaryHash,
    model:'loopback fake upstream',tooth_artifact_sha256:caveArtifactSha,control_version:legacyCaveTool.version,
    control_skill_installed:false,control_model_calls:controlCalls,signed_version:caveTool.version,
    signed_targets:caveTool.agents,installed_files:files.map(file=>file.path),signed_model_calls:currentCalls,
    revoked_next_launch_skill_installed:false,revoked_model_calls:revokedCalls,
    skill_body_observed_at_upstream:true,scope:'native skill qualification'},null,2));
} finally {
  for (const close of cleanup.reverse()) try {await close();} catch { /* Finish isolated cleanup. */ }
  rmSync(root,{recursive:true,force:true});
}
