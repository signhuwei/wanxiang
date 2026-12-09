import { expect } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeGeneration, getOrCreateStream } from '../../src/bus-streams'
import { hash, randomToken } from '../../src/credentials'
import { MemoryPresence } from '../../src/presence'
import { seedTenant } from '../../src/seed'
import { createServer } from '../../src/server'
import { indexDevice } from '../../src/store'
import { connectDeviceSocket, until } from '../routing-ws-fixture'
import { at, deviceId, expiresAt, issueRun, stamp } from './fixture'

export type Batch = {
  type: 'bus_deliver'
  id: string
  stream: { device_id: string; gen: number }
  commands: { command_id: string; target_delivery_id: string; stream_seq: number; tombstone?: true; command?: unknown }[]
}

export type ExecutionBinding = { session_id: string; generation: number; instance_id: string }

type Edge = ReturnType<typeof connectDeviceSocket>
type Server = Awaited<ReturnType<typeof createServer>>

export async function busWsScenario(name: string, initialSeq: number) {
  const dataDir = mkdtempSync(join(tmpdir(), 'onex-joint-bus-'))
  let service: Server | undefined
  let socket: Edge | undefined
  const cleanup = async () => {
    try {
      socket?.close()
      await service?.close()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
  try {
    let now = at
    service = await createServer({
      dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 15_000,
      commit: 'test', codeSecret: 'test-only-secret', presence: new MemoryPresence(), now: () => now,
    })
    const server = service
    const actor = await seedTenant(server.store, { target: 'joint-bus@example.test', now })
    const db = server.store.tenant(actor.tenantId)
    const token = randomToken()
    const tokenHash = hash(token)
    const gen = await db.write(sql => {
      sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES (?,?,'Test Edge','darwin','arm64',?,?,?,'active')`,
      [deviceId, actor.userId, Buffer.alloc(32, 5).toString('base64'), tokenHash, expiresAt])
      sql.run(`INSERT INTO spaces(id,name,owner_id,created_at) VALUES ('spc_test','Joint bus',?,?)`, [actor.userId, stamp])
      const { gen } = getOrCreateStream(sql, deviceId, now)
      // The earlier prefix has already been acknowledged and resolved.
      sql.run('UPDATE bus_streams SET last_assigned_seq=?,acked_seq=?,last_resolved_seq=? WHERE device_id=? AND gen=?',
        [initialSeq, initialSeq, initialSeq, deviceId, gen])
      return gen
    })
    await server.store.system.write(sql => indexDevice(sql, actor.tenantId, { id: deviceId, token_hash: tokenHash }))

    const dir = join(import.meta.dir, 'logs', 'latest')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${name}.jsonl`)
    writeFileSync(path, '')
    let step = 0
    function log(action: string, stream_seq: number[], edge: { acked_seq: number }, conclusion: string, frame?: unknown) {
      const streams = db.all(`SELECT gen,last_assigned_seq,acked_seq,last_resolved_seq FROM bus_streams
        WHERE device_id=? ORDER BY gen`, [deviceId])
      const deliveries = db.all(`SELECT id,command_id,stream_gen,stream_seq,stage,attempt_outcome,skip_reason,cancel_outcome
        FROM bus_deliveries WHERE device_id=? ORDER BY stream_gen,stream_seq`, [deviceId])
      writeFileSync(path, JSON.stringify({ step: ++step, action, stream_seq, ...edge, frame, streams, deliveries, conclusion }) + '\n', { flag: 'a' })
    }
    async function connect() {
      socket?.close()
      const url = `ws://${server.server.hostname}:${server.server.port}/v1/edge/ws`
      const edge = connectDeviceSocket(url, token)
      socket = edge
      edge.ws.addEventListener('message', event => {
        const frame = JSON.parse(String(event.data))
        if (frame.type === 'ping') edge.send({ type: 'pong', re: frame.id })
      })
      expect(await edge.hello({ capabilities: ['bus_v1'] })).toMatchObject({
        type: 'welcome', device_id: deviceId, capabilities: ['bus_v1'],
      })
      return edge
    }
    async function issue(opKey: string, expiry = expiresAt) {
      const { command_id } = await db.write(sql => issueRun(sql, opKey, expiry, now, actor))
      return { command_id, ...await server.assignBusCommand(actor.tenantId, deviceId, command_id) }
    }
    async function bind(deliveryId: string, generation: number): Promise<ExecutionBinding> {
      const binding = { session_id: `ses_b_${generation}`, generation, instance_id: `ins_b_${generation}` }
      await db.write(sql => sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at)
        VALUES (?,?,?,'codex','test',?)`, [binding.session_id, deviceId, actor.userId, stamp]))
      await server.bindBusExecution(actor.tenantId, deliveryId, binding)
      return binding
    }
    async function nextDelivery(edge: Edge): Promise<Batch> {
      const frame: Batch = await edge.nextOf('bus_deliver')
      expect(frame.id).toMatch(/^msg_/)
      for (const item of frame.commands) expect(item.target_delivery_id).toMatch(/^tdl_/)
      return frame
    }
    let barrierId = 0
    async function flushInbound(edge: Edge) {
      const id = `joint_ping_${++barrierId}`
      expect(await edge.call({ type: 'ping', id })).toEqual({ type: 'pong', re: id })
      // Earlier bus messages enqueue their writes before yielding. Pong alone
      // does not wait for those writes to commit.
      await db.drain()
    }
    async function waitForAck(gen: number, seq: number) {
      await until(() => db.get<{ acked_seq: number }>(
        'SELECT acked_seq FROM bus_streams WHERE device_id=? AND gen=?', [deviceId, gen])?.acked_seq === seq)
    }
    return { cleanup, db, gen, issue, bind, connect, nextDelivery, waitForAck, flushInbound, log,
      tick: () => { now += 1000 },
      rotate: () => db.write(sql => changeGeneration(sql, deviceId, now)),
      withdraw: (commandId: string, reason: string) => server.withdrawBusCommand(actor.tenantId, deviceId, commandId, reason),
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}
