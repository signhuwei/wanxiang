import { expect } from 'bun:test';
import { caveArtifact, caveTool } from '../src/dongtian/tooth';

// Start with an actual published Tooth and sign it into the test tenant via the platform API.
export async function enableCavePackage(service: {server: {url: URL}}, tenant: string, platformToken: string) {
  const request = async (path: string, status: number, body?: object | string, method = body ? 'POST' : 'GET') => {
    const response = await fetch(new URL('/v1/platform/'+path,service.server.url), { method,
      headers: {Authorization:'Bearer '+platformToken, 'Content-Type':'application/json', 'Idempotency-Key':crypto.randomUUID()},
      body: typeof body === 'string' ? body : JSON.stringify(body) });
    const value = await response.json() as {id:string;revision:number;platform_revision:number;policy_revision:number};
    expect(response.status,path+' '+JSON.stringify(value)).toBe(status);
    return value;
  };
  const draft = await request('tool-releases',201,caveTool);
  const tool = 'tool-releases/'+draft.id;
  const uploaded = await request(tool+'/artifact?revision='+draft.revision,200,caveArtifact,'PUT');
  const published = await request(tool+'/publish',200,{revision:uploaded.revision});
  const policy = 'policy/contracts/'+tenant;
  const current = await request(policy,200);
  const values = {'access.tools':[draft.id],'access.agents':['codex','claude-code'],'session.share':true,'seats.limit':10};
  await request(policy+'/signatures',201,{
    expected_platform_revision:current.platform_revision,expected_policy_revision:current.policy_revision,
    base_revision:current.platform_revision || null,reason:'Test the Dongtian member work flow',
    entries:Object.entries(values).map(([id,adjustment])=>({clause_ref:{id,version:1},template_ref:null,adjustment})),
  });
  return published;
}
