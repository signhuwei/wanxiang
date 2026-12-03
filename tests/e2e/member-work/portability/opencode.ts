// Supply the official macOS arm64 OpenCode CLI as ONEX_POC_OPENCODE.
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const cli = realpathSync(process.env.ONEX_POC_OPENCODE!);
const pinned = 'caf965f08f58574a79a9b5b579856d1cf443e8ed55d310e3529ddd5ae8cf5698';
const standard = new URL('../../../../server/src/dongtian/plugin/skills/onex-dongtian/', import.meta.url);
const skillText = readFileSync(new URL('SKILL.md',standard),'utf8');
const skillBody = skillText.split(/^---\s*$/m).at(-1)!.trim();
const probe = realpathSync(new URL('../../linux-mcp/probe.py',import.meta.url));
const nonce = randomUUID();
const name = 'onex-dongtian';
type Call = {name:string; args:object};
const root = realpathSync(mkdtempSync(join(tmpdir(),'onex-opencode-')));
const cwd = join(root,'project');
const config = join(cwd,'opencode.json');
const installed = join(cwd,'.agents/skills',name);
const hookPath = join(root,'qualification.mjs');
const env = {PATH:join(root,'bin')+':/usr/bin:/bin',HOME:root,TMPDIR:join(root,'tmp'),XDG_DATA_HOME:join(root,'data'),
  XDG_CONFIG_HOME:join(root,'config'),XDG_CACHE_HOME:join(root,'cache'),XDG_STATE_HOME:join(root,'state'),
  OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',
  OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER:'1',OTEL_SDK_DISABLED:'true',
  HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'};
let mode:'installed'|'removed'|'resumed' = 'installed';
let calls = 0;
let discovered = false, fullText = false, result = false;
let problem: unknown;
const portableMcp = readFileSync(new URL('./mcp.json',import.meta.url));
const bundle = join(root,'portable');
const packageName = 'onexport';
const toolName = packageName+'_identify';
const fixture = Bun.serve({hostname:'127.0.0.1',port:0,fetch:async request=>{
  try {
    const input = await request.json();
    assert.equal(new URL(request.url).pathname,'/v1/chat/completions');
    assert.equal(input.model,'qualification');
    const tools = input.tools?.map((t:{function:{name:string}})=>t.function) ?? [];
    const skill = tools.find((t:{name:string})=>t.name==='skill');
    const mcp = tools.find((t:{name:string})=>t.name===toolName);
    const skillListed = Boolean(skill?.description?.includes(name) || JSON.stringify(input.messages).includes('<name>'+name+'</name>'));
    const history = (input.messages ?? []).filter((m:{role:string})=>m.role==='tool');
    const contents=history.flatMap((m:{content:string|{text?:string}[]})=>typeof m.content==='string'?[m.content]:m.content.map(c=>c.text??'')).join('\n');
    let next:Call|null = null;
    if (mode==='installed') {
      discovered = skillListed;
      assert(discovered && mcp,'Expected named skill and MCP schema in model request');
      if (calls===0) {
        assert(!contents.includes(skillBody));
        next={name:'skill',args:{name}};
      } else if (calls===1) {
        assert(contents.includes(skillBody),'Complete skill text missing from the native tool result');
        fullText=true;
        assert(mcp.parameters.properties.nonce.type==='string');
        next={name:toolName,args:{nonce}};
      } else {
        assert(contents.includes('Darwin/arm64 '+nonce),'stdio tool did not return expected OS, CPU and challenge');
        result=true;
      }
    } else if (mode==='removed') {
      assert(!mcp && !skillListed,'Removed MCP or skill still advertised');
    } else {
      assert(contents.includes('Darwin/arm64 '+nonce),'Previous successful result absent from resumed session');
    }
    calls++;
    const base={id:'chat_'+calls,object:'chat.completion.chunk',created:1,model:input.model};
    const frame=(delta:object,reason:string|null)=>'data: '+JSON.stringify({...base,choices:[{index:0,delta,finish_reason:reason}]})+'\n\n';
    const first=next?{role:'assistant',tool_calls:[{index:0,id:'call_'+calls,type:'function',function:{name:next.name,arguments:JSON.stringify(next.args)}}]}:
      {role:'assistant',content:'Probe complete.'};
    return new Response(frame(first,null)+frame({},next?'tool_calls':'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  } catch(e) {problem=e; return Response.json({error:{message:'qualification failed'}},{status:400});}
}});
function configure(enable:boolean) {
  const description = JSON.parse(readFileSync(join(bundle,'mcp.json'),'utf8'));
  assert.deepEqual(Object.keys(description.mcpServers),[packageName]);
  const server = description.mcpServers[packageName];
  assert.deepEqual(server,{type:'stdio',command:'python3',args:['${PLUGIN_ROOT}/probe.py']});
  const command = ['/usr/bin/python3', ...server.args.map((arg:string)=>arg.replace('${PLUGIN_ROOT}',bundle))];
  writeFileSync(config,JSON.stringify({model:'local/qualification',small_model:'local/qualification',autoupdate:false,share:'disabled',
    plugin: enable ? [pathToFileURL(hookPath).href] : [], enabled_providers:['local'],provider:{local:{npm:'@ai-sdk/openai-compatible',name:'loopback',options:{baseURL:fixture.url.origin+'/v1',apiKey:'fixture-only'},
      models:{qualification:{name:'qualification',tool_call:true}}}},
    agent:{title:{disable:true},summary:{disable:true}},mcp:enable?{[packageName]:{type:'local',command}}:{}}));
}
async function run(args:string[]) {
  const proc = Bun.spawn([cli,...args],{cwd,env,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  const timer=setTimeout(()=>proc.kill('SIGKILL'),45000);
  try {
    const [code,out,err]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
    if(problem) throw problem;
    assert.equal(code,0,err.slice(-1000)+' '+out.slice(-400));
    return out.trim();
  } finally {clearTimeout(timer);}
}
try {
  assert.equal(process.platform+'/'+process.arch,'darwin/arm64');
  mkdirSync(cwd);
  mkdirSync(join(root,'bin'));
  assert(Bun.which('rg'),'OpenCode requires ripgrep for skill resources');
  symlinkSync(realpathSync(Bun.which('rg')!),join(root,'bin/rg'));
  mkdirSync(env.TMPDIR);
  assert.equal(createHash('sha256').update(readFileSync(cli)).digest('hex'),pinned);
  const version=await run(['--version']);
  assert.equal(version,'1.19.6');
  cpSync(standard,installed,{recursive:true});
  mkdirSync(bundle);
  writeFileSync(join(bundle,'mcp.json'),portableMcp);
  cpSync(probe,join(bundle,'probe.py'));
  const pluginSdk = realpathSync(process.env.ONEX_POC_OPENCODE_PLUGIN_SDK!);
  assert.equal(JSON.parse(readFileSync(join(pluginSdk,'node_modules/@opencode-ai/plugin/package.json'),'utf8')).version,version);
  const sdkDir = join(env.XDG_CONFIG_HOME,'opencode');
  cpSync(pluginSdk,sdkDir,{recursive:true});
  cpSync(new URL('./opencode-hook.mjs',import.meta.url),hookPath);
  configure(true);
  const runArgs=['run','--format','json','--model','local/qualification'];
  const out=await run([...runArgs,'Use the available project guidance and diagnostic tool.']);
  assert(discovered && fullText && result && calls===3,'expected two tool calls and a final model turn');
  const events=out.split('\n').filter(Boolean).map(line=>JSON.parse(line));
  const sid=events.find(event=>event.sessionID)?.sessionID;
  assert(sid);
  const log = readFileSync(join(cwd,'hook-observed.ndjson'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(log,[{at:'before',tool:'skill'},{at:'after',tool:'skill'},
    {at:'before',tool:toolName},{at:'after',tool:toolName}]);
  mode='resumed';
  const continued=await run([...runArgs,'--session',sid,'Recall the result of the previous diagnostic.']);
  assert(continued.includes(sid) && calls===4);
  mode='removed';
  rmSync(installed,{recursive:true});
  rmSync(hookPath);
  configure(false);
  await run([...runArgs,'Report available guidance.']);
  assert.equal(calls,5);
  console.log(JSON.stringify({client:'opencode',version,platform:'darwin/arm64',scope:'isolated native host, loopback provider',
    binary_sha256:pinned,
    skill_root:'.agents/skills/onex-dongtian',skill_sha256:createHash('sha256').update(skillText).digest('hex'),
    skill_discovered:discovered,skill_body_read:fullText,mcp_tool:toolName,stdio_probe_sha256:createHash('sha256').update(readFileSync(probe)).digest('hex'),
    mcp_nonce_result_verified:result,mcp_descriptor_sha256:createHash('sha256').update(portableMcp).digest('hex'),native_tool_hooks:log,original_session_resumed:true,absent_after_removal:true},null,2));
} finally {fixture.stop(true);rmSync(root,{recursive:true,force:true});}
