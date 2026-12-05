// ONEX_POC_DAEMON=... ONEX_POC_CLI=... ONEX_POC_CODEX=... bun --no-env-file server/web/tests/lntn-self-execution-check.ts
import assert from 'node:assert/strict';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer, type Socket } from 'node:net';
import { chromium } from 'playwright';
import { foundation, ipc, until } from '../../../tests/e2e/workspace-return';
import { startFakeUpstream } from '../../../tests/e2e/fake-upstream/index';

assert.equal(process.platform + '/' + process.arch, 'darwin/arm64');
// Leave room under Darwin's Unix socket path limit for two independent daemons.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'sx-')));
const cleanups: (() => unknown)[] = [];
const binary = realpathSync(process.env.ONEX_POC_CLI!);
const daemon = realpathSync(process.env.ONEX_POC_DAEMON!);
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1' };
function command(home: string, account: string, cwd: string, args: string[]) {
  return Bun.spawn([binary, ...args], { cwd, env: { ...env, ONEX_HOME: home, HOME: account }, stdout:'pipe', stderr:'pipe', stdin:'ignore' });
}
async function cli(home: string, account: string, cwd: string, args: string[], pass = true) {
  const proc = command(home,account,cwd,args);
  const timer = setTimeout(() => proc.kill(), 65000);
  try {
    const [code,stdout,stderr] = await Promise.all([proc.exited,proc.stdout.text(),proc.stderr.text()]);
    assert.equal(code === 0,pass, [args[0],code,stdout.slice(-180),stderr.slice(-500)].join(' '));
    return stdout;
  } finally { clearTimeout(timer); }
}

try {
  const model = await startFakeUpstream({port:0});
  cleanups.push(() => model.stop());
  let online = true;
  const connections = new Set<Socket>();
  const f = await foundation(root,model.url.origin,cleanups,['codex'],async url => {
    assert.equal(url.hostname,'127.0.0.1');
    const relay = createServer(client => {
      if (!online) { client.destroy(); return; }
      connections.add(client);
      const server = connect(Number(url.port),url.hostname);
      client.on('error',()=>server.destroy()).on('close',()=>{ connections.delete(client); server.destroy(); });
      server.on('error',()=>client.destroy()).on('close',()=>client.destroy());
      client.pipe(server).pipe(client);
    });
    await new Promise<void>((ok,fail)=>relay.once('error',fail).listen(0,'127.0.0.1',ok));
    cleanups.push(()=>{ for (const client of connections) client.destroy(); relay.close(); });
    const address = relay.address();
    assert(address && typeof address !== 'string');
    return 'ws://127.0.0.1:'+address.port+'/v1/edge/ws';
  });
  function cacheHost(home:string) {
    const [device] = readdirSync(join(home,'devices'));
    const release = f.cli[0]!;
    const dest = join(home,'devices',device,'agents','codex','releases',release.sha256);
    mkdirSync(dest, {recursive:true});
    copyFileSync(join(root,'server','agent-artifacts',release.sha256),join(dest,'codex'),constants.COPYFILE_FICLONE_FORCE);
  }
  cacheHost(f.home);
  await f.enableLntn('1.1.0');
  await f.login();
  await cli(f.home,root,root,['lntn','init']);
  await until(() => ipc(f.home,{cmd:'status'}), s => s.lease?.state==='active' && s.lntn_enabled,'target Edge');

  const elsewhere = join(root,'b'), otherHome = join(elsewhere,'edge');
  mkdirSync(elsewhere);
  const other = Bun.spawn([daemon],{env:{...env, HOME:elsewhere, ONEX_HOME:otherHome, ONEX_ROUTER_PORT:'0',
    ONEX_SERVER:f.origin.replace(/^http:/,'ws:')+'/v1/edge/ws'},stdout:'ignore',stderr:'inherit'});
  cleanups.push(async () => { other.kill(); await other.exited; });
  const info = await until(() => ipc(otherHome,{cmd:'device_info'}),s=>!!s.public_key,'second Edge');
  const dev = await f.api('/devices',f.worker,{name:'second Edge',os:'darwin',arch:'arm64',public_key:info.public_key});
  assert.notEqual(dev.device_id,f.deviceId);
  cacheHost(otherHome);
  await ipc(otherHome,{cmd:'login',token:dev.device_token});
  await cli(otherHome,elsewhere,elsewhere,['lntn','init']);
  await until(() => ipc(otherHome,{cmd:'status'}), s=>s.lease?.state==='active' && s.lntn_enabled,'second policy');

  const projects = join(root,'Projects'), cwd = join(projects,'demo'), lookalike = join(root,'Other','demo');
  for (const d of [cwd,lookalike]) {
    mkdirSync(d,{recursive:true});
    assert.equal(Bun.spawnSync(['git','init','-q'],{cwd:d,env:{...env,HOME:root}}).exitCode,0);
  }
  const cave = await f.api('/caves',f.worker,{title:'核对执行位置',template:'review',invitee_ids:[]});
  await cli(f.home,root,root,['lntn','directories','publish',projects]);
  online = false;
  for (const client of connections) client.destroy();
  await until(()=>f.list('/lntn/directories'), p=>p.items.some((d:{device_id:string;online:boolean})=>d.device_id===f.deviceId && !d.online),
    'target offline with a current snapshot');
  const browser = await chromium.launch({channel:'chrome',args:['--disable-gpu','--no-proxy-server']});
  cleanups.push(() => browser.close());
  const page = await browser.newPage({baseURL:f.origin});
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', e=>errors.push(e.message));
  const me = await f.list('/me');
  await page.addInitScript(session=>localStorage.setItem('onex.session',JSON.stringify(session)),{...me,token:f.worker});
  await page.goto('/#/tenant/work');
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await button('派给我的 Agent').click();
  await button('新建执行请求').click();
  await page.getByLabel('任务标题',{exact:true}).fill('核对目录中的问候任务');
  await page.getByLabel('交给 Agent 的任务说明',{exact:true}).fill('Return a greeting.');
  await page.getByLabel('本次预算（粒橡皮）',{exact:true}).fill('20');
  await page.getByLabel('目标洞天',{exact:true}).selectOption(cave.id);
  await page.getByLabel('执行 Edge',{exact:true}).selectOption(f.deviceId);
  await page.getByLabel('执行目录',{exact:true}).selectOption('demo');
  await page.getByLabel('同意在目标目录加入此洞天',{exact:true}).check();
  const creation = page.waitForResponse(res => res.url().endsWith('/v1/lntn/self-requests') && res.request().method()==='POST');
  await button('保存待确认请求').click();
  const response = await creation;
  assert.equal(response.status(),201, await response.text());
  const draft = await response.json();
  assert(!draft.delegation_id);
  await page.getByText('随任务提供的洞天规约',{exact:true}).waitFor();
  const path = '/lntn/self-requests/'+draft.id;
  const revised = 'Return a greeting for this reviewed revision.';
  await f.api(path,f.worker,{revision:draft.revision,description:revised},'PATCH');
  const conflict = page.waitForResponse(res=>res.url().endsWith(path+'/confirm'));
  await button('确认此版并授权').click();
  assert.equal((await conflict).status(),409);
  assert(!(await f.list(path)).delegation_id);
  await button('刷新请求').click();
  await page.getByText(revised,{exact:true}).waitFor();
  await button('确认此版并授权').click();
  const instruction = page.locator('code').filter({hasText:'onex run codex --delegation sdg_'});
  await instruction.waitFor();
  const grant = (await instruction.innerText()).split(' ').at(-1)!;
  assert.match(grant,/^sdg_[0-9A-Z]{26}$/);
  const args = ['run','codex','--delegation',grant];
  await cli(otherHome,elsewhere,cwd,args,false);
  online = true;
  await until(()=>f.list('/lntn/directories'),p=>p.items.some((d:{device_id:string;online:boolean})=>d.device_id===f.deviceId && d.online),
    'reconnected target Edge');
  await cli(f.home,root,lookalike,args,false);
  for (const d of [cwd,lookalike]) assert(!existsSync(join(d,'.lntn','binding.json')));
  const untouched = await f.list(path);
  assert.equal(untouched.status,'confirmed');
  assert.equal(untouched.used_milli,0);
  const output = await cli(f.home,root,cwd,args);
  assert(output.includes('Hello from OneX.'));
  assert.equal(JSON.parse(readFileSync(join(cwd,'.lntn','binding.json'),'utf8')).cave_id,cave.id);
  assert(!existsSync(join(lookalike,'.lntn')));
  const finished = await until(()=>f.list(path),s=>s.status==='completed' && s.used_milli>0,'completed self work and billing');
  assert.equal(finished.delegation_id, grant);
  assert.equal(finished.reserved_milli,0);
  const events = await until(()=>f.list('/observe/work/'+cave.id+'/events'),p=>p.items.some(
    (e:{kind:string;device_id:string;work_id:string})=>e.kind==='assistant_message' && e.device_id===f.deviceId && e.work_id===cave.id),
    'native conversation attributed to selected cave');
  assert(events.items.every((e:{device_id:string})=>e.device_id===f.deviceId));
  assert.equal((await f.list('/member-tasks')).total,0);
  await button('刷新请求').click();
  await button('读取最终答复').click();
  await page.getByText('Hello from OneX.',{exact:true}).waitFor();
  // The parent marker is local only. The owner authorizes the exact child workspace on Server.
  const inherited = join(root,'Other');
  await cli(f.home,root,root,['lntn','bind',cave.id,inherited]);
  await cli(f.home,root,root,['lntn','directories','publish',inherited]);
  const devices = await f.list('/lntn/directories');
  const snapshot = devices.items.find((d:{device_id:string})=>d.device_id===f.deviceId).snapshot_id;
  const options = await f.list('/lntn/directories/'+f.deviceId+'?snapshot_id='+snapshot+'&cave_id='+cave.id);
  const selected = options.items.find((item:{name:string})=>item.name==='demo');
  assert(selected?.actions.includes('select'));
  const second = await f.api('/lntn/self-requests',f.worker,{title:'检查继承洞天的目录',description:revised,cave_id:cave.id,
    device_id:f.deviceId,snapshot_id:snapshot,relative_path:selected.relative_path,agent:'codex',release_id:options.agent_release.id,
    root_hash:selected.root_hash,directory_id:selected.directory_id,budget_milli:20000,bind_if_missing:true});
  const confirmed = await f.api('/lntn/self-requests/'+second.id+'/confirm',f.worker,{revision:second.revision});
  await cli(f.home,root,lookalike,['run','codex','--delegation',confirmed.delegation_id]);
  const firstSessions = new Set(events.items.map((e:{session_id:string})=>e.session_id));
  await until(()=>f.list('/observe/work/'+cave.id+'/events?q=assistant_message'),p=>p.items.some(
    (e:{session_id:string;work_id:string})=>!firstSessions.has(e.session_id) && e.work_id===cave.id),'child with inherited cave marker');
  assert.deepEqual(errors,[]);
  console.log('Two device identities, offline review, stale revision, reconnect, native Codex, budget settlement and direct/inherited cave attribution passed.');
} finally {
  try { for (const cleanup of cleanups.reverse()) await cleanup(); }
  finally { rmSync(root,{recursive:true,force:true}); }
}
