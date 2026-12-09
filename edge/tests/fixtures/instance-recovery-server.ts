// Real Server C3 fixture. Queue recovery before the authenticated Edge reconnects.
// Usage: bun <this-file> <repository-with-C3> <empty-data-directory>
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [repository, directory, scenario = 'recovery'] = Bun.argv.slice(2);
if (scenario !== 'recovery' && scenario !== 'delivery') throw new Error('Unsupported C3 fixture scenario');
if (!repository || !directory) throw new Error('Expected Server repository and empty data directory');
const root = resolve(repository);
const dataDir = resolve(directory);
if (readdirSync(dataDir).length) throw new Error('Use an empty test directory');
const { createServer } = await import(join(root, 'server/src/server.ts'));
const { MemoryPresence } = await import(join(root, 'server/src/presence.ts'));
const { seedTenant } = await import(join(root, 'server/src/seed.ts'));
const { hash, randomToken } = await import(join(root, 'server/src/credentials.ts'));
const { indexDevice } = await import(join(root, 'server/src/store.ts'));
const { issueCommand } = await import(join(root, 'server/src/bus-commands.ts'));
const { ackDelivery, assignSequence, getOrCreateStream } = await import(join(root, 'server/src/bus-streams.ts'));

const at = Date.parse('2026-12-09T16:30:00.000Z');
const stamp = new Date(at).toISOString();
const service = await createServer({
  dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 15000,
  commit: 'edge-c3-test', codeSecret: 'test-only-secret', presence: new MemoryPresence(), now: () => at,
});
try {
  if (typeof service.recoverStartedCommand !== 'function') throw new Error('Server C3 recovery entry point is required');
  const { store } = service;
  const { tenantId, userId } = await seedTenant(store, { target: 'edge-c3@example.test', now: at });
  const deviceId = 'dev_c3';
  const token = randomToken();
  const tokenHash = hash(token);
  const commandId = await store.tenant(tenantId).write(sql => {
    sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
      VALUES (?,?,'Fixture Edge','darwin','arm64','test-pk',?,?,'active')`,
      [deviceId, userId, tokenHash, new Date(at + 86_400_000).toISOString()]);
    sql.run(`INSERT INTO spaces(id,name,owner_id,created_at) VALUES ('spc_c3','Test',?,?)`, [userId, stamp]);
    const command = issueCommand(sql, tenantId, userId, 'op_c3', 'hash_c3', {
      action: 'run.request', target_kind: 'edge_launch', target_json: JSON.stringify({ edge_id: deviceId, agent: 'codex' }),
      space_id: 'spc_c3', workspace_id: null, cave_id: null, workflow_json: null,
      input_json: '{}', reply_to_json: null, expires_at: new Date(at + 86_400_000).toISOString(), retry_of: null,
    }, at);
    const stream = getOrCreateStream(sql, deviceId, at);
    const { delivery_id } = assignSequence(sql, deviceId, stream.gen, command.command_id, at);
    if (scenario === 'recovery') ackDelivery(sql, delivery_id, at);
    return command.command_id;
  });
  await store.system.write(sql => indexDevice(sql, tenantId, { id: deviceId, token_hash: tokenHash }));
  const generation = 7;
  if (scenario === 'recovery') await service.recoverStartedCommand(tenantId, deviceId, commandId, generation);
  const quit = () => { void service.close(); };
  process.once('SIGTERM', quit);
  process.once('SIGINT', quit);
  console.log(JSON.stringify({
    port: service.server.port, device_token: token, device_id: deviceId, command_id: commandId,
    generation, tenant_db: join(dataDir, `tenant-${tenantId}.sqlite`),
  }));
} catch (error) {
  await service.close();
  throw error;
}
