import { expect } from 'bun:test';
import { caveArtifact, caveTool } from '../src/dongtian/tooth';

import { lntnTool, lntnArtifact } from '../src/lntn/tooth';

type SkillRelease = Omit<typeof caveTool, 'version'|'agents'> & { version: string; agents: readonly string[] };

// Use the same release and policy endpoints as the platform UI.
export function cavePublisher(url: URL, tenant: string, platformToken: string) {
  async function request(path: string, status: number, body?: object | string, method = body ? 'POST' : 'GET') {
    const response = await fetch(new URL('/v1/platform/'+path,url), { method,
      headers: {Authorization:'Bearer '+platformToken, 'Content-Type':'application/json', 'Idempotency-Key':crypto.randomUUID()},
      body: typeof body === 'string' ? body : JSON.stringify(body) });
    const value = await response.json() as {id:string;revision:number;platform_revision:number;policy_revision:number};
    expect(response.status,path+' '+JSON.stringify(value)).toBe(status);
    return value;
  }
  async function publish(metadata: SkillRelease, artifact = caveArtifact) {
    const draft = await request('tool-releases',201,metadata);
    const path = 'tool-releases/'+draft.id;
    const uploaded = await request(path+'/artifact?revision='+draft.revision,200,artifact,'PUT');
    return request(path+'/publish',200,{revision:uploaded.revision});
  }
  async function sign(releases: string[], agents: readonly string[], terms: Record<string, unknown> = {}) {
    const policy = 'policy/contracts/'+tenant;
    const current = await request(policy,200);
    const values = {'access.tools':releases,'access.agents':agents,'session.share':true,'seats.limit':10, ...terms};
    await request(policy+'/signatures',201,{
      expected_platform_revision:current.platform_revision,expected_policy_revision:current.policy_revision,
      base_revision:current.platform_revision || null,reason:'Test the Dongtian member work flow',
      entries:Object.entries(values).map(([id,adjustment])=>({clause_ref:{id,version:1},template_ref:null,adjustment})),
    });
  }
  return { publish, sign };
}

export async function enableCavePackage(service: {server: {url: URL}}, tenant: string, platformToken: string) {
  const publisher = cavePublisher(service.server.url,tenant,platformToken);
  const release = await publisher.publish(caveTool);
  await publisher.sign([release.id],['codex','claude-code']);
  return release;
}

export async function enableLntnPackage(service: {server: {url: URL}}, tenant: string, platformToken: string,
  terms: Record<string, unknown> = {}) {
  const publisher = cavePublisher(service.server.url, tenant, platformToken);
  const release = await publisher.publish(lntnTool, lntnArtifact);
  await publisher.sign([release.id], ['codex', 'claude-code'], terms);
  return release;
}
