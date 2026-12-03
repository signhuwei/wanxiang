import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { caveArtifact, caveArtifactSha, caveTool, legacyCaveTool } from '../src/dongtian/tooth';
import manifest from '../src/dongtian/plugin/plugin.json';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';

test('the portable plugin supplies the exact skill already signed for Tooth 1.0.0', () => {
  expect(manifest.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  expect(legacyCaveTool).toMatchObject({ name: 'onex-dongtian', version: '1.0.0', agents: ['claude-code', 'codex'] });
  expect(caveTool).toEqual({ ...legacyCaveTool, version: '1.0.1', agents: ['claude-code', 'codex', 'kimi-code'] });
  // Previously signed tenants depend on these exact bytes.
  expect(caveArtifactSha).toBe('8651153d70d8d3c1f0e94c50abc2b08f0245c9da8079ca2ff5c5ee45293e7072');
  const files = JSON.parse(caveArtifact).files as {path:string; data:string}[];
  expect(files.map(file => file.path)).toEqual(['SKILL.md', 'templates.json']);
  const skillRoot = new URL('../src/dongtian/plugin/skills/onex-dongtian/', import.meta.url);
  for (const file of files) {
    expect(Buffer.from(file.data, 'base64')).toEqual(readFileSync(new URL(file.path, skillRoot)));
  }
});

test('previous and current Dongtian issuances preserve work and change Kimi eligibility only with a new grant', async () => {
  const f = await caveFlowFixture();
  try {
    const member = await f.member('reviewer',f.tenantId);
    const { platformToken, release: current } = await f.enable();
    const p = cavePublisher(f.url,f.tenantId,platformToken);
    const previous = await p.publish(legacyCaveTool);
    const future = await p.publish({ ...caveTool, version:'1.1.0' });
    const device = await f.call('devices',201,member.token,{name:'Kimi device',os:'darwin',arch:'arm64'});
    const download = (id:string,status:number) => f.call('edge/tool-artifacts/'+id,status,device.device_token);
    const create = {title:'Review after upgrade',template:'review'};

    // Kimi-only device policy combined with the old two-host release.
    await p.sign([previous.id],['kimi-code']);
    const cave = await f.call('caves',201,member.token,create);
    const path = 'caves/'+cave.id;
    await download(previous.id,404);
    await download(current.id,404);

    await p.sign([current.id],['kimi-code']);
    expect(await download(current.id,200)).toEqual(JSON.parse(caveArtifact));
    await download(previous.id,404);
    expect((await f.call(path,200,member.token)).id).toBe(cave.id);
    const changed = await f.call(path+'/template',200,member.token,{template:'discussion',revision:cave.revision});

    await p.sign([previous.id],['codex']);
    expect((await f.call(path,200,member.token)).template).toBe('discussion');
    await f.call(path+'/template',200,member.token,{template:'review',revision:changed.revision});
    expect(await download(previous.id,200)).toEqual(JSON.parse(caveArtifact));
    await download(current.id,404);

    // A signed, byte-identical future version is a usable skill, without access to the first-party Web feature.
    await p.sign([future.id],['kimi-code']);
    expect(await download(future.id,200)).toEqual(JSON.parse(caveArtifact));
    expect((await f.call('caves',200,member.token)).actions).toEqual([]);
    await f.call(path,403,member.token);
    await f.call('caves',403,member.token,create);

    await p.sign([current.id],['kimi-code']);
    await f.call('platform/tool-releases/'+current.id+'/disable',200,platformToken,{revision:current.revision});
    await f.call(path,403,member.token);
    await f.call('caves',403,member.token,create);
    await download(current.id,404);
  } finally { await f.close(); }
});

test('a signed release with a recognised version but different bytes never grants cave operations', async () => {
  const f = await caveFlowFixture();
  try {
    const member = await f.member('reader',f.tenantId);
    const { platformToken } = await f.enable();
    const p = cavePublisher(f.url,f.tenantId,platformToken);
    // Whitespace preserves the bundle structure but changes the signed artifact digest.
    const altered = await p.publish(legacyCaveTool,caveArtifact+'\n');
    await p.sign([altered.id],['claude-code']);
    expect((await f.call('caves',200,member.token)).actions).toEqual([]);
    await f.call('caves',403,member.token,{title:'Unavailable',template:'discussion'});
  } finally { await f.close(); }
});
