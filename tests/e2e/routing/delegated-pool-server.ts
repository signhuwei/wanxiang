import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureUser } from '../../../server/src/seed';
import { hash, iso, randomToken } from '../../../server/src/credentials';
import { startOneChain } from './one-chain-server';

const directory = process.argv[2]!;
const codex = process.env.ONEX_POC_CODEX!;
const fixture = await startOneChain({ directory, nativeCodex: codex, onInference() {
  // Observe authorization at the provider boundary, before it releases token counts.
  const hold = db.get(`SELECT delegation_id,request_id,reserved_milli,actual_milli FROM task_request_holds
    WHERE actual_milli IS NULL AND cancelled=0`);
  appendFileSync(join(directory,'inference.jsonl'), JSON.stringify(hold) + '\n');
}});
const { service, info, api } = fixture;
const db = service.store.tenant(info.tenant_id);
try {
  const issuerToken = randomToken();
  const issuer = await service.store.system.write(sql => {
    const user = ensureUser(sql, {kind:'email',value:'pool-issuer@example.test'}, Date.now());
    sql.run("INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES (?,?,?,'web',?)",
      [hash(issuerToken),user.id,info.tenant_id,iso(Date.now()+600_000)]);
    return user;
  });
  await db.write(sql => sql.run("INSERT INTO members(user_id,role,status) VALUES (?,'member','active')",[issuer.id]));
  async function delegate(budget: number) {
    const task = await api('/member-tasks',{assignee_id:info.user_id,title:'Identify this fixture',description:'Reply once.'},undefined,issuerToken);
    const path = '/member-tasks/' + task.id;
    const claimed = await api(path+'/claim',{revision:task.revision},undefined,info.owner_session);
    const grant = await api(path+'/delegations',{agent:'codex',budget_milli:budget,revision:claimed.revision},undefined,info.owner_session);
    return grant.id;
  }
  const denied = await delegate(1);
  const granted = await delegate(20_000);
  console.log(JSON.stringify({...info, denied, granted}));
  for (const signal of ['SIGTERM','SIGINT'] as const) process.once(signal, async () => {await fixture.close();process.exit(0);});
} catch (err) {
  await fixture.close();
  throw err;
}
