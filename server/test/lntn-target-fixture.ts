import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '../src/store';
import hosts from '../src/lntn/host-qualifications.json';

export async function seedQualifiedCodex(store: Store) {
  const host = hosts.find(h=>h.agent==='codex' && h.delegation)!;
  const claim = {id:'rel_codex',version:host.version,sha256:host.sha256};
  // The fixture installs a catalog entry and a size-matched artifact stub. Native qualification is covered in E2E.
  await mkdir(join(store.dir,'agent-artifacts'),{recursive:true});
  await writeFile(join(store.dir,'agent-artifacts',host.sha256),'test');
  await store.system.write(sql=>sql.run('INSERT INTO agent_releases(id,agent,version,os,arch,url,sha256,size,status) VALUES(?,?,?,?,?,?,?,?,?)',
    [claim.id,host.agent,host.version,host.os,host.arch,'https://example.invalid/codex',host.sha256,4,'active']));
  return claim;
}
