// ONEX_POC_DAEMON=... ONEX_POC_CLI=... bun --no-env-file tests/e2e/lntn-directories.ts
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caveFlowFixture } from '../../server/test/cave-flow-fixture';
import { ipc, until } from './workspace-return';

const daemon = await realpath(process.env.ONEX_POC_DAEMON!), cli = await realpath(process.env.ONEX_POC_CLI!);
const root = await realpath(await mkdtemp(join(tmpdir(),'lntn-edge-roots-')));
const home = join(root,'edge');
const f = await caveFlowFixture();
let proc: ReturnType<typeof Bun.spawn> | undefined;
try {
  const alice = await f.member('alice',f.tenantId);
  await f.enable('lntn');
  const env = {...process.env,HOME:root,ONEX_HOME:home,ONEX_ROUTER_PORT:'0',ONEX_SERVER:'ws://'+f.url.host+'/v1/edge/ws'};
  async function run(args:string[], expected=0) {
    const p = Bun.spawn([cli,'lntn',...args],{env,cwd:root,stdout:'pipe',stderr:'pipe'});
    const [code,out,err] = await Promise.all([p.exited,p.stdout.text(),p.stderr.text()]);
    assert.equal(code,expected,err);
    return out;
  }
  await run(['init']);
  proc = Bun.spawn([daemon],{env,stdout:'ignore',stderr:'inherit'});
  const info = await until(()=>ipc(home,{cmd:'device_info'}),r=>!!r.public_key,'daemon');
  const dev = await f.call('devices',201,alice.token,{name:'native-edge',os:'darwin',arch:'arm64',public_key:info.public_key});
  await ipc(home,{cmd:'login',token:dev.device_token});
  await until(()=>ipc(home,{cmd:'status'}),r=>r.lntn_enabled && r.device_id===dev.device_id,'package and device');
  const projects = join(root,'Projects');
  await mkdir(join(projects,'项目','深层目录'),{recursive:true});
  await mkdir(join(projects,'.private'));
  await writeFile(join(projects,'personal.txt'),'never upload this');
  await symlink(root,join(projects,'linked'));
  await symlink(projects,join(root,'alias'));
  await run(['directories','publish','alias'],1);
  await run(['directories','publish','Projects/../Projects'],1);
  const receipt = JSON.parse(await run(['directories','publish','Projects'])).snapshot;
  assert.equal(receipt.count,1);
  const listing = await f.call('lntn/directories',200,alice.token);
  assert.equal(listing.items[0].online,true);
  const endpoint = 'lntn/directories/'+dev.device_id+'?snapshot_id='+receipt.snapshot_id;
  assert.deepEqual((await f.call(endpoint,200,alice.token)).items,[{name:'项目',relative_path:'项目'}]);
  await run(['directories','clear']);
  await f.call(endpoint,409,alice.token);
  console.log('Native CLI, daemon IPC, authenticated publication, browser API, single-level selection and clear passed.');
} finally {
  if (proc) { proc.kill(); await proc.exited; }
  await f.close();
  await rm(root,{recursive:true,force:true});
}
