// Run with ONEX_POC_DAEMON, ONEX_POC_CLI and an official macOS arm64 ONEX_POC_CODEX.
import assert from 'node:assert/strict';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startFakeUpstream } from '../../../tests/e2e/fake-upstream';
import { foundation, ipc, runNative, until } from '../../../tests/e2e/workspace-return';

assert.equal(process.platform+'/'+process.arch,'darwin/arm64');
const home = realpathSync(mkdtempSync(join(tmpdir(),'gg-')));
const cleanup: (()=>unknown)[] = [];
const binding = (dir:string):string => JSON.parse(readFileSync(join(dir,'.lntn','binding.json'),'utf8')).cave_id;
type Group = {id:string;display_name:string;session_count:number};

try {
  const upstream = await startFakeUpstream({port:0});
  cleanup.push(()=>upstream.stop());
  const f = await foundation(home,upstream.url.origin,cleanup,['codex']);
  const [deviceProfile] = readdirSync(join(f.home,'devices'));
  const cache = join(f.home,'devices',deviceProfile,'agents','codex','releases',f.cli[0]!.sha256);
  mkdirSync(cache,{recursive:true});
  copyFileSync(join(home,'server','agent-artifacts',f.cli[0]!.sha256),join(cache,'codex'),constants.COPYFILE_FICLONE_FORCE);
  const binary = realpathSync(process.env.ONEX_POC_CLI!);
  async function cli(cwd:string,args:string[],ok=true) {
    const proc = Bun.spawn([binary,'lntn',...args],{cwd,env:{HOME:home,ONEX_HOME:f.home,PATH:'/usr/bin:/bin'},stdout:'pipe',stderr:'pipe'});
    const timeout = setTimeout(()=>proc.kill(),30000);
    try {
      const [code,out,err] = await Promise.all([proc.exited,proc.stdout.text(),proc.stderr.text()]);
      assert.equal(code===0,ok,[...args,out,err].join(' ').slice(-650));
    } finally { clearTimeout(timeout); }
  }
  const task = (cwd:string,name:string,ok=true)=>cli(cwd,['gngn','start','--task',name],ok);
  const whole = (cwd:string,ok=true)=>cli(cwd,['gngn','start','--cave'],ok);
  const group = async (parent:string,name:string,count:number):Promise<Group> => {
    const page = await until(()=>f.list('/observe/workspaces?parent_workspace_id='+parent),
      p=>p.items.some((r:Group)=>r.display_name===name && r.session_count===count),name+' direct session count '+count);
    return page.items.find((r:Group)=>r.display_name===name);
  };
  async function assistant(cave:string) {
    const page = await until(()=>f.list('/observe/work/'+cave+'/events?q=assistant_message'),
      p=>p.total===1,'one direct assistant reply in '+cave);
    assert.equal(page.items[0].work_id,cave);
    return page.items[0].session_id as string;
  }
  await f.enableLntn('1.2.0');
  await f.login();
  await cli(home,['init']);
  await until(()=>ipc(f.home,{cmd:'status'}),s=>s.lease?.state==='active' && s.lntn_enabled,'active Edge');
  const project = join(home,'product'), topic = join(project,'review'), stage = join(topic,'proofs');
  mkdirSync(project);
  assert.equal(Bun.spawnSync(['git','init','-q'],{cwd:project}).exitCode,0);
  await task(project,'review',false);
  await whole(project,false);
  assert(!existsSync(topic));
  const cave = await f.api('/caves',f.worker,{title:'产品',template:'personal',invitee_ids:[]});
  await cli(project,['bind',cave.id,project]);
  await task(project,'review',false);
  assert(!existsSync(topic));
  await runNative(f.home,project,'codex','Greet the reader.');
  const parent = await group('root','product',1);
  await f.api('/caves/'+cave.id+'/workspaces',f.worker,{workspace_id:parent.id});
  const escape = join(project,'outside');
  symlinkSync(home,escape);
  await task(project,'outside',false);
  assert(!existsSync(join(home,'.lntn','binding.json')));
  await task(project,'review');
  const childId = binding(topic);
  assert.notEqual(childId,cave.id);
  await task(project,'review');
  assert.equal(binding(topic),childId);
  const before = await f.list('/caves/'+cave.id);
  assert.equal(before.gngn.enabled,false);
  assert.equal(before.template,'personal');
  await task(topic,'proofs');
  const grandId = binding(stage);
  assert.equal(new Set([cave.id,childId,grandId]).size,3);
  await whole(project);
  await whole(project);
  const enabled = await f.list('/caves/'+cave.id);
  assert.equal(enabled.gngn.enabled,true);
  assert.equal(enabled.template,'review');
  assert.equal(enabled.revision,before.revision+1);
  const src = join(topic,'src');
  mkdirSync(src);
  for (const cwd of [project,src,stage]) await runNative(f.home,cwd,'codex','Greet the reader.');
  await group('root','product',2);
  const child = await group(parent.id,'review',1);
  const grand = await group(child.id,'proofs',1);
  assert.equal((await f.list('/observe/workspaces?parent_workspace_id=root')).total,1);
  const ids = await Promise.all([cave.id,childId,grandId].map(assistant));
  assert.equal(new Set(ids).size,3);
  for (const [index,space] of [parent,child,grand].entries()) {
    const direct = await f.list('/observe/sessions?workspace_id='+space.id);
    assert(direct.items.some((s:{id:string})=>s.id===ids[index]));
    assert(!direct.items.some((s:{id:string})=>ids.includes(s.id) && s.id!==ids[index]));
  }

  const browser = await chromium.launch({channel:'chrome',args:['--disable-gpu','--no-proxy-server']});
  cleanup.push(()=>browser.close());
  const page = await browser.newPage({baseURL:f.origin});
  const errors:string[] = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(me=>localStorage.setItem('onex.session',JSON.stringify(me)),{...await f.list('/me'),token:f.worker});
  await page.goto('/#/tenant/observe');
  for (const id of [parent.id,child.id]) {
    await page.locator('tr[data-key="'+id+'"]').getByRole('button',{name:/查看子工作区/}).click({timeout:8000});
  }
  await page.locator('tr[data-key="'+grand.id+'"]').click({timeout:8000});
  await page.locator('tr[data-key="'+ids[2]+'"]').waitFor({timeout:8000});
  assert.deepEqual(errors,[]);
  console.log('Confirmed registered parent, nested workflow markers, idempotent starts, three native work IDs, subdirectory capture and three-level browser drilldown.');
} finally {
  try { for (const close of cleanup.reverse()) await close(); }
  finally { rmSync(home,{recursive:true,force:true}); }
}
