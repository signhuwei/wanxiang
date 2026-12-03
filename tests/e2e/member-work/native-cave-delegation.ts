import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { connectDeviceSocket } from '../../../server/test/routing-ws-fixture';
import { until, type foundation } from '../workspace-return';

type Fixture = Awaited<ReturnType<typeof foundation>>;
type Reviewer = Awaited<ReturnType<Fixture['enableCaveReview']>>;
type Cave = {id:string;template:string;template_version:number;rules:{purpose:string;instructions:string[]};excerpt:string};

// Record only requests made during the delegated run. All endpoints are loopback fixtures.
export function captureModelInput(upstream: URL) {
  assert.equal(upstream.hostname,'127.0.0.1');
  const inputs:string[] = [];
  const childCommands:string[] = [];
  let cliPid:number|undefined;
  const proxy = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    const body = await req.text();
    if (cliPid && body) {
      inputs.push(body);
      // Inspect only this fixture CLI's direct child. Other users' process arguments are never read.
      const child = Bun.spawnSync(['/usr/bin/pgrep','-P',String(cliPid)]).stdout.toString().trim();
      if (/^[1-9][0-9]*$/.test(child)) {
        childCommands.push(Bun.spawnSync(['/bin/ps','-ww','-p',child,'-o','command=']).stdout.toString().trim());
      }
    }
    const url = new URL(req.url);
    return fetch(new URL(url.pathname+url.search,upstream),{method:req.method,headers:{'content-type':'application/json'},
      ...(body && {body})});
  }});
  return {origin:proxy.url.origin, start:(pid:number)=>{cliPid=pid;}, inputs, childCommands, stop:()=>proxy.stop(true)};
}

async function registerReviewerWorkspace(f:Fixture, reviewer:Reviewer, cwd:string) {
  const label='reviewer-only-'+randomUUID();
  const directory=join(dirname(cwd), label);
  mkdirSync(directory);
  const rootHash=createHash('sha256').update(realpathSync(directory)).digest('hex');
  const device=await f.api('/devices',reviewer.token,{name:'other-member',os:'darwin',arch:'arm64'});
  const edge=connectDeviceSocket('ws://127.0.0.1:'+reviewer.port+'/v1/edge/ws',device.device_token);
  const session=randomUUID();
  try {
    await edge.hello({os:'darwin',arch:'arm64'});
    edge.send({type:'events',id:randomUUID(),batch:[{seq:1,session_id:session,kind:'session_start',at:new Date().toISOString(),
      payload:{agent:'codex',workspace:{root_hash:rootHash,name:label}}}]});
    assert.equal((await edge.nextOf('events_ack')).ack_seq,1);
  } finally { edge.close(); }
  const page=await f.api('/caves/workspaces',reviewer.token);
  const workspace=page.items.find((row:{display_name:string})=>row.display_name===label);
  assert.ok(workspace);
  return {id:workspace.id as string, privateValues:[directory,label,rootHash,session,device.device_id,workspace.id]};
}

export async function verifyDelegatedInput(f:Fixture,reviewer:Reviewer,cave:Cave,cwd:string,
  capture:ReturnType<typeof captureModelInput>, privateMarker:string, sourceSession:string) {
  // The source sessions predate the package. Restore the full model/release policy with the now-published Tooth.
  await f.sign([reviewer.release],true);
  const other=await registerReviewerWorkspace(f,reviewer,cwd);
  await f.api('/caves/'+cave.id+'/workspaces',reviewer.token,{workspace_id:other.id});
  const title='Verify the shared total', description='Read the shared material and report the result.';
  const task=await f.api('/member-tasks',reviewer.token,{cave_id:cave.id,assignee_id:f.workerId,title,description});
  const path='/member-tasks/'+task.id;
  const claimed=await f.api(path+'/claim',f.worker,{revision:task.revision});
  const grant=await f.api(path+'/delegations',f.worker,{revision:claimed.revision,agent:'codex',budget_milli:20000});
  const cli=realpathSync(process.env.ONEX_CLI!);
  const proc=Bun.spawn([cli,'run','codex','--delegation',grant.id],{cwd,stdin:'ignore',stdout:'pipe',stderr:'pipe',
    env:{PATH:'/usr/bin:/bin',HOME:dirname(cwd),ONEX_HOME:f.home,LANG:'en_US.UTF-8'}});
  capture.start(proc.pid);
  const timer=setTimeout(()=>proc.kill(),60000);
  try {
    const [code,stdout,stderr]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
    assert.equal(code,0,'Native delegated CLI: '+stderr.slice(-500)+' '+stdout.slice(-300));
    assert(stdout.includes('Hello from OneX.'));
  } finally {clearTimeout(timer);}
  assert.equal(capture.inputs.length,1,'Expected exactly one delegated inference');
  assert.equal(capture.childCommands.length,1,'Expected one live native child of the test CLI');
  const argv=capture.childCommands[0];
  assert(/\bexec\s+--output-last-message\s+.+?\s+--\s+-$/.test(argv),'Codex did not use the stdin placeholder');
  for (const value of [title,description,cave.excerpt,'member_material',privateMarker,...other.privateValues]) {
    assert(!argv.includes(value),'Workflow data found in native Codex arguments');
  }
  const raw=capture.inputs[0];
  for (const secret of [privateMarker,sourceSession,...other.privateValues]) {
    assert(!raw.includes(secret),'Private session or execution location was present in model input');
  }
  const messages=JSON.parse(raw).messages as {role:string;content:string|{text?:string}[]}[];
  const text=messages.filter(m=>m.role==='user').flatMap(m=>typeof m.content==='string'?[m.content]:m.content.map(c=>c.text||''))
    .find(s=>s.includes('"onex_workflow"'));
  assert.ok(text,'Missing OneX user turn in native model input');
  const payload=JSON.parse(text.slice(text.indexOf('{')));
  assert.deepEqual(payload,{onex_workflow:{cave_id:cave.id,template:cave.template,template_version:cave.template_version,rules:cave.rules},
    assigned_task:{title,description},member_material:{excerpt:cave.excerpt}});
  const grants=await until(()=>f.api(path+'/delegations',f.worker),v=>v.items[0].used_milli>0 && !!v.items[0].result,'delegation usage and result');
  assert.notEqual(grants.items[0].native_session_id,sourceSession);
  const result=await f.api(path+'/delegations/'+grant.id+'/result',reviewer.token);
  assert.equal(result.content.trim(),'Hello from OneX.');
  const current=await f.api(path,f.worker);
  const delivered=await f.api(path+'/deliver',f.worker,{revision:current.revision,content:result.content});
  const signed=await f.api(path+'/accept',reviewer.token,{revision:delivered.revision,delivery_version:delivered.delivery_version});
  assert.equal(signed.receipt.sha256,result.sha256);
  return {task:task.id,delegation:grant.id,codexNativeSession:grants.items[0].native_session_id,
    observedUpstreamCalls:capture.inputs.length,stdinPlaceholderObserved:true,argvContainsMaterial:false,sharedExcerptOnly:true,otherMemberPathsAbsent:true,
    usedMilli:grants.items[0].used_milli,acceptedVersion:signed.delivery_version,sha256:result.sha256};
}
