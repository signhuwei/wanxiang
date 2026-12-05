import { expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPresence } from '../src/presence';
import { seedTenant } from '../src/seed';
import { createServer } from '../src/server';
import { seedWorkMember } from './member-work-fixture';
import { openLinuxGuest } from '../../tests/e2e/member-work/cave-linux/client';
import { enableCavePackage, enableLntnPackage } from './cave-package-fixture';
import { connectDeviceSocket } from './routing-ws-fixture';

// Real Server, authenticated device WS and browser HTTP endpoints. Agent events are synthetic.
export async function caveFlowFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'onex-cave-creation-'));
  const codes=new Map<string,string>();
  const options = { deliverCode:(addr:string,code:string)=>{codes.set(addr,code);}, dataDir: dir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 3,
    heartbeatMs: 12000, codeSecret: randomUUID(), commit: 'test' };
  const start = () => createServer({...options, presence: new MemoryPresence()});
  let service = await start();
  let remote:Awaited<ReturnType<typeof openLinuxGuest>>|undefined;

  async function call(path: string, status: number, token?: string, body?: object, key: string|null = randomUUID()) {
    if(remote && remote.token===token){
      const response=await remote.http(path,body,key);
      expect(response.status,path+' from guest').toBe(status);return response.body;
    }
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    if (key) headers.set('Idempotency-Key', key);
    const response = await fetch(new URL('/v1/' + path, service.server.url), {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
    const value = await response.json() as any;
    expect(response.status, path + ' ' + JSON.stringify(value.error)).toBe(status);
    return value;
  }
  async function member(name: string, tenant: string) {
    const account = await seedWorkMember(service.store, tenant, name);
    const login = await call('auth/password-login', 200, undefined,
      {tenant, username: name, password: account.password, kind:'desktop'});
    return {id: account.id, token: login.token as string};
  }
  async function report(token: string, os: 'darwin'|'linux', sessions: {id:string; agent:string; content:string}[]) {
    if(os==='linux' && process.env.ONEX_CAVE_LIMA_CONFIG){
      remote=await openLinuxGuest(process.env.ONEX_CAVE_LIMA_CONFIG,token,()=>service.server.port!);
      return remote.report(sessions);
    }
    const arch = os === 'darwin' ? 'arm64' : 'x64';
    const device = await call('devices', 201, token, {name: os + '-review', os, arch});
    const edge = connectDeviceSocket(service.server.url.href.replace(/^http:/,'ws:')+'v1/edge/ws', device.device_token);
    try {
      await edge.hello({os, arch});
      const root = createHash('sha256').update('/work/review').digest('hex');
      const at = new Date().toISOString();
      const batch = sessions.flatMap((session, i) => [
        {seq:i*2+1, session_id:session.id, kind:'session_start', at,
          payload:{agent:session.agent, workspace:{root_hash:root,name:'review'}}},
        {seq:i*2+2, session_id:session.id, kind:'user_message', at, payload:{content:session.content}},
      ]);
      edge.send({type:'events',id:randomUUID(),batch});
      expect(await edge.nextOf('events_ack')).toMatchObject({ack_seq:batch.length});
    } finally { edge.close(); }
    const spaces = await call('observe/workspaces',200,token);
    expect(spaces.items).toHaveLength(1);
    expect(spaces.items[0]).toMatchObject({device_id:device.device_id, session_count:sessions.length});
    return spaces.items[0].id as string;
  }
  const close = async () => {
    try { await remote?.close(); } finally {
      try { await service.close(); } finally { await rm(dir,{recursive:true,force:true}); }
    }
  };
  try {
    const owner='cave-owner@example.test';
    const {tenantId} = await seedTenant(service.store,{target:owner,platformAdmin:true});
    async function enable(name: 'lntn' | 'onex-dongtian' = 'onex-dongtian') {
      await call('auth/code',202,undefined,{target:owner});
      const platform=await call('auth/login',200,undefined,{target:owner,kind:'web',code:codes.get(owner)});
      const release=await (name === 'lntn' ? enableLntnPackage : enableCavePackage)(service,tenantId,platform.token);
      return {release,platformToken:platform.token as string};
    }
    return { tenantId, call, member, report, close, enable, get store(){ return service.store; }, get url(){ return service.server.url; },
      restart: async () => { await service.close(); service = await start(); } };
  } catch(error) { await close(); throw error; }
}
