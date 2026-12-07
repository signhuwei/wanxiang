import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureUser } from '../../../server/src/seed';
import { hash, iso, randomToken } from '../../../server/src/credentials';
import { startOneChain } from './one-chain-server';

const directory = process.argv[2]!;
const codex = process.env.ONEX_POC_CODEX!;
const fixture = await startOneChain({ directory, nativeCodex: codex, onInference() {
  // Observe authorization at the provider boundary, before it releases token counts.
  // A reservation is the request's idempotency key; it stops being in flight
  // once a complete usage receipt for that request has landed.
  const hold = db.get(`SELECT json_extract(payload_json,'$.delegation_id') AS delegation_id,key AS request_id,
    json_extract(payload_json,'$.reserved_milli') AS reserved_milli FROM idempotency
    WHERE scope LIKE 'task.reserve:%' AND json_extract(payload_json,'$.state')='held'
      AND NOT EXISTS (SELECT 1 FROM usage u WHERE u.device_id=json_extract(idempotency.payload_json,'$.device_id')
        AND u.request_id=idempotency.key AND u.complete=1)`);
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
