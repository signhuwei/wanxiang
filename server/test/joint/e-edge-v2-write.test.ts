// S4 × E3 acceptance: managed Edge work actions must keep V2 and legacy writes aligned.
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { caveFlowFixture } from '../cave-flow-fixture'
import { cavePublisher } from '../cave-package-fixture'
import { lntnWorkflowArtifact, lntnWorkflowTool } from '../../src/lntn/tooth'
import { setWorkItemWriteMode, workItemWriteMode } from '../../src/work-item-write'
import { connectDeviceSocket } from '../routing-ws-fixture'

const rootHash = 'e'.repeat(64)
const sessionId = 'ses_edge_v2_write'

test('S4 × E3 fixture: device Bearer, managed workspace, V2 mode and create replay are ready', async () => {
  const f = await caveFlowFixture()
  let edge: ReturnType<typeof connectDeviceSocket> | undefined
  try {
    const owner = await f.member('edge-v2-write', f.tenantId)
    const { platformToken } = await f.enable()
    const publisher = cavePublisher(f.url, f.tenantId, platformToken)
    const skill = await publisher.publish(lntnWorkflowTool, lntnWorkflowArtifact)
    await publisher.sign([skill.id], ['codex'])

    const device = await f.call('devices', 201, owner.token,
      { name: 'edge-v2-write', os: 'darwin', arch: 'arm64' })
    edge = connectDeviceSocket(f.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', device.device_token)
    await edge.hello({ os: 'darwin', arch: 'arm64' })
    edge.send({ type: 'events', id: randomUUID(), batch: [{
      seq: 1, session_id: sessionId, kind: 'session_start', at: new Date().toISOString(),
      payload: { agent: 'codex', workspace: { root_hash: rootHash, name: 'V2 write fixture' } },
    }] })
    expect(await edge.nextOf('events_ack')).toMatchObject({ ack_seq: 1 })
    const workspace = (await f.call('observe/workspaces', 200, owner.token)).items[0]
    expect(workspace).toMatchObject({ device_id: device.device_id })

    const db = f.store.tenant(f.tenantId)
    await db.write(sql => setWorkItemWriteMode(sql, 'v2', owner.id, Date.now()))
    expect(workItemWriteMode(db)).toBe('v2')

    const createBody = {
      session_id: sessionId, release_id: skill.id, title: 'V2 Edge fixture item',
      body: 'exercise device-authenticated creation and idempotent replay', idempotency_key: 'edge-v2-fixture-key',
    }
    const create = () => fetch(new URL('/v1/edge/work-items', f.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${device.device_token}`, 'content-type': 'application/json' },
      body: JSON.stringify(createBody),
    })
    const firstResponse = await create()
    const first = await firstResponse.json() as { id: string; status: string; revision: number }
    expect(firstResponse.status, JSON.stringify(first)).toBe(201)
    expect(first.id).toMatch(/^wi_/)
    expect(first).toMatchObject({ status: 'draft', revision: 1, owner_id: owner.id, executor_id: owner.id })

    const replayResponse = await create()
    const replay = await replayResponse.json() as { id: string }
    expect(replayResponse.status, JSON.stringify(replay)).toBe(200)
    expect(replay.id).toBe(first.id)
    expect(db.get<{ n: number }>('SELECT count(*) AS n FROM work_items')?.n).toBe(1)
  } finally {
    edge?.close()
    await f.close()
  }
}, 20000)

test.todo('S4 × E3: create in V2 mode atomically writes mapped member_tasks and replay by idempotency_key returns the same pair')
test.todo('S4 × E3: submit mirrors work_items submitted/revision 2 to member_tasks assigned/revision 2')
test.todo('S4 × E3: start mirrors running/revision 4 and returns the persisted active managed_launch location for this device and workspace')
