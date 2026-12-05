import assert from 'node:assert/strict';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lntnDraftArtifact, lntnDraftArtifactSha, lntnDraftTool, lntnArtifact, lntnArtifactSha, lntnTool } from '../../../../server/src/lntn/tooth';
import { progressArtifact, progressArtifactSha, progressTool } from '../../../../server/src/dongtian/tooth';
import { startFakeUpstream } from '../../fake-upstream/index';
import { foundation, ipc, until } from '../../workspace-return';

// Native host, signed production-format Tooth, real member APIs, loopback model.
const agent = process.argv[2];
const useLntn = process.argv.includes('--lntn');
const inspect = process.argv.includes('--draft-inspect');
const [tool, artifact, artifactSha] = inspect ? [lntnDraftTool,lntnDraftArtifact,lntnDraftArtifactSha] as const
  : useLntn ? [lntnTool,lntnArtifact,lntnArtifactSha] as const : [progressTool,progressArtifact,progressArtifactSha] as const;
const toolSuffix = inspect ? 'lntn_draft_inspect' : 'cave_progress';
const serverName = inspect ? 'onex_lntn' : 'onex_dongtian';
assert(agent === 'claude-code' || agent === 'kimi-code' || agent === 'codex');
assert.equal(process.platform + '/' + process.arch, 'darwin/arm64');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'onex-progress-')));
const cleanup: (() => unknown)[] = [];

function toolCall(model: string, stream: boolean, name: string, args: Record<string,string>, index: number) {
  const id = 'call_progress_' + index;
  const call = {id, type:'function', function:{name,arguments:JSON.stringify(args)}};
  const base = {id:'completion_' + index, model, created:1};
  const usage = {prompt_tokens:12,completion_tokens:5,total_tokens:17};
  if (!stream) return Response.json({...base,object:'chat.completion',usage,choices:[
    {index:0,message:{role:'assistant',content:null,tool_calls:[call]},finish_reason:'tool_calls'}]});
  const chunk = (choices: object[], extra = {}) => 'data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices,...extra})+'\n\n';
  return new Response(chunk([{index:0,delta:{role:'assistant',tool_calls:[{index:0,...call}]},finish_reason:null}])
    +chunk([{index:0,delta:{},finish_reason:'tool_calls'}])+chunk([],{usage})+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}

try {
  const model = await startFakeUpstream({port:0});
  cleanup.push(() => model.stop());
  let observe: ((input:any) => Promise<Response|undefined>) | undefined;
  let failure: unknown;
  const proxy = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request) {
    const raw = await request.text();
    if (observe && !failure) {
      try { const planned = await observe(JSON.parse(raw)); if (planned) return planned; }
      catch (error) { failure = error; }
    }
    return fetch(new URL(new URL(request.url).pathname,model.url),{
      method:'POST',headers:{'content-type':'application/json'},body:raw});
  }});
  cleanup.push(() => proxy.stop(true));
  const f = await foundation(root,proxy.url.origin,cleanup,[agent]);
  // Clone the large native executable into the offline cache. onexd still verifies the digest
  // at launch, and retrieves the actual Tooth skill through the authorized download endpoint.
  const [device] = readdirSync(join(f.home,'devices'));
  assert(device);
  const host = f.cli[0]!;
  const cache = join(f.home,'devices',device,'agents',agent,'releases',host.sha256);
  mkdirSync(cache,{recursive:true});
  copyFileSync(join(root,'server','agent-artifacts',host.sha256),join(cache,agent),constants.COPYFILE_FICLONE_FORCE);
  const draft = await f.api('/platform/tool-releases',f.platformToken,tool);
  const path = '/platform/tool-releases/'+draft.id;
  const upload = await f.api(path+'/artifact?revision='+draft.revision,f.platformToken,artifact,'PUT');
  const release = await f.api(path+'/publish',f.platformToken,{revision:upload.revision});
  assert.equal(release.sha256,artifactSha);
  await f.sign([release.id]);
  await f.login();
  cleanup.push(() => ipc(f.home,{cmd:'logout'}));
  await until(()=>ipc(f.home,{cmd:'status'}),s=>s.lease?.state==='active','lease');
  const cwd = join(root,'project');
  mkdirSync(cwd);
  assert.equal(Bun.spawnSync(['git','init','-q'],{cwd}).exitCode,0);
  async function runNative(prompt:string) {
    const launch = await ipc(f.home,{cmd:'launch',agent,cwd,model:'gpt-5.4',env:{PATH:'/usr/bin:/bin',TERM:'xterm-256color'}});
    // Noninteractive native hosts receive the test member's approval for this single read.
    const args = agent === 'codex' ? ['-c','mcp_servers.' + serverName + '.tools.' + toolSuffix + '.approval_mode="approve"','exec','--json',prompt] : agent === 'claude-code'
      ? ['--allowedTools','mcp__' + serverName + '__' + toolSuffix,'-p',prompt] : ['-p',prompt];
    const proc = Bun.spawn([launch.program,...launch.args,...args],{cwd:launch.cwd,
      env:{...launch.env,...(agent==='claude-code' && {ENABLE_TOOL_SEARCH:'false'})},
      stdin:'ignore',stdout:'pipe',stderr:'pipe'});
    const timer = setTimeout(()=>proc.kill('SIGKILL'),65000);
    try {
      const [code,out,err] = await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
      if (failure) throw failure;
      assert.equal(code,0,String(err).slice(-500));
      assert(out.includes('Hello from OneX.'),out.slice(-250));
    } finally {clearTimeout(timer); await ipc(f.home,{cmd:'launch_done',launch_id:launch.launch_id,exit_code:proc.exitCode ?? 1});}
  }
  await runNative('Greet the reader.');
  const spaces = await until(()=>f.list('/observe/workspaces'),r=>r.items.length===1,'native workspace');
  const workspace = spaces.items[0].id;
  const assignee = inspect ? (await f.api('/member-tasks/recipients?purpose=dispatch',f.worker)).items[0].id : null;
  const cave = await f.api('/caves',f.worker,{title:'Progress check',template:'review',invitee_ids:assignee ? [assignee] : []});
  if (inspect) await f.api('/caves/'+cave.id+'/accept-invite',f.owner,{});
  const bound = await f.api('/caves/'+cave.id+'/workspaces',f.worker,{workspace_id:workspace});
  const args: Record<string,string> = {cave_id:cave.id};
  const known = new Set((await f.list('/observe/sessions?workspace_id='+workspace)).items.map((s:any)=>s.id));
  let expected: object = {cave_id:cave.id, revision:bound.revision, task_counts:{}};
  let step = 0;
  let toolName = '';
  observe = async input => {
    const offered = (input.tools ?? []).map((t:any)=>t.function?.name ?? t.name);
    if (!step) {
      toolName = offered.find((name:string)=>name?.endsWith(toolSuffix));
      if (inspect && agent === 'codex') assert.equal(toolName,'mcp__onex_lntn__lntn_draft_inspect');
      assert(toolName, agent + ' missing native MCP among ' + offered.join(', '));
      // Wait for the new native session to enter the Server before returning the tool call.
      const sessions = await until(()=>f.list('/observe/sessions?workspace_id='+workspace),
        r=>r.items.some((s:any)=>!known.has(s.id)),'new native session');
      if (inspect) {
        const session = sessions.items.find((s:any)=>!known.has(s.id)).id;
        const named = await f.api('/lntn/drafts',f.worker,{cave_id:cave.id,assignee_id:assignee,title:'Check delivery',
          description:'Review test material only',inspect_session_id:session});
        args.draft_id = named.id;
        expected = {...named,actions:['read']};
      }
      step=1;
      return toolCall(input.model,input.stream,toolName,args,step);
    }
    const last = (input.messages ?? []).filter((m:any)=>m.role==='tool').at(-1);
    assert(last,agent+' missing native tool reply');
    const raw = typeof last.content === 'string' ? last.content : last.content.map((b:any)=>b.text).join('');
    const content = raw.replace(/^Wall time: [\d.]+ seconds\n/,'');
    if (step===1) {
      assert.match(content,/^[{\[]/, 'native MCP returned ' + content.slice(0,200));
      let value = JSON.parse(content);
      if (Array.isArray(value)) {
        const nativeText = value.map((block:any)=>block.text).join('\n');
        const output = nativeText.replace(/^Wall time: [\d.]+ seconds\n(?:Output:\n)?/,'');
        assert.match(output,/^[{\[]/,'native MCP content: ' + output.slice(0,200));
        value=JSON.parse(output);
      }
      assert.deepEqual(value,expected);
      const before=await ipc(f.home,{cmd:'status'});
      await f.sign([]);
      await until(()=>ipc(f.home,{cmd:'status'}),s=>s.config_revision>before.config_revision,'withdrawn host policy');
      step=2;
      return toolCall(input.model,input.stream,toolName,args,step);
    }
    assert.match(content,/权限|授权已变化/);
    assert(!content.includes('task_counts'));
    assert(!content.includes('Review test material only'));
    step=3;
    observe=undefined;
  };
  await runNative('Read the named item using the available managed MCP tool.');
  assert.equal(step,3,'both native tool calls returned');
  console.log(JSON.stringify({agent:f.cli[0],platform:'darwin/arm64',package:tool.name,release:tool.version,sha256:release.sha256,
    native_tool:toolName,revision:bound.revision,workspace_bound:true,revoked_running_call_denied:true}));
} catch (error) {
  const logs=join(root,'edge/logs');
  if (existsSync(logs)) for (const name of readdirSync(logs)) {
    for (const line of readFileSync(join(logs,name),'utf8').split('\n')) {
      if (/unexpected cave progress response|cave progress request failed/.test(line)) console.error(line);
    }
  }
  throw error;
} finally {
  const errors: unknown[] = [];
  for (const close of cleanup.reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  rmSync(root,{recursive:true,force:true});
  if (errors.length) throw new AggregateError(errors,'Could not finish isolated native test cleanup');
}
