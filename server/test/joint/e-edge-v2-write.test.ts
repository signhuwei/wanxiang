// S4 × E3 acceptance: managed Edge work actions must keep V2 and legacy writes aligned.
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { caveFlowFixture } from '../cave-flow-fixture'
import { cavePublisher } from '../cave-package-fixture'
import { lntnWorkflowArtifact, lntnWorkflowTool } from '../../src/lntn/tooth'
import { setWorkItemWriteMode, workItemWriteMode } from '../../src/work-item-write'
import { connectDeviceSocket } from '../routing-ws-fixture'

type WorkItemResponse = {
  id: string
  status: string
  revision: number
  location: { workspace_id: string; device_id: string; source: string } | null
  launch?: { work_item_id: string; workspace_id: string; device_id: string }
}

test('S4 × E3 / F1: Edge V2 writes, concurrent start conflict and winner replay', async () => {
  const f = await caveFlowFixture()
  try {
    const owner = await f.member('edge-v2-write', f.tenantId)
    const { platformToken } = await f.enable()
    const publisher = cavePublisher(f.url, f.tenantId, platformToken)
    const skill = await publisher.publish(lntnWorkflowTool, lntnWorkflowArtifact)
    await publisher.sign([skill.id], ['codex'])

    const db = f.store.tenant(f.tenantId)
    async function registerSession(name: string, rootHash: string) {
      const device = await f.call('devices', 201, owner.token,
        { name, os: 'darwin', arch: 'arm64' }) as { device_id: string; device_token: string }
      const sessionId = randomUUID()
      const edge = connectDeviceSocket(f.url.href.replace(/^http:/, 'ws:') + 'v1/edge/ws', device.device_token)
      try {
        await edge.hello({ os: 'darwin', arch: 'arm64' })
        edge.send({ type: 'events', id: randomUUID(), batch: [{
          seq: 1, session_id: sessionId, kind: 'session_start', at: new Date().toISOString(),
          payload: { agent: 'codex', workspace: { root_hash: rootHash, name } },
        }] })
        expect(await edge.nextOf('events_ack')).toMatchObject({ ack_seq: 1 })
        const workspace = db.get<{ workspace_id: string }>(`SELECT workspace_id FROM agent_sessions
          WHERE id=? AND device_id=? AND user_id=? AND ended_at IS NULL`, [sessionId, device.device_id, owner.id])
        const workspaceId = workspace?.workspace_id
        if (!workspaceId) throw new Error(`Missing workspace for ${name}`)
        return { device, sessionId, workspaceId, rootHash }
      } finally {
        edge.close()
      }
    }

    const first = await registerSession('edge-v2-primary', 'e'.repeat(64))
    const second = await registerSession('edge-v2-secondary', 'd'.repeat(64))
    expect(second.device.device_id).not.toBe(first.device.device_id)
    expect(second.workspaceId).not.toBe(first.workspaceId)

    await db.write(sql => setWorkItemWriteMode(sql, 'v2', owner.id, Date.now()))
    expect(workItemWriteMode(db)).toBe('v2')

    const title = 'V2 Edge fixture item'
    const body = 'exercise device-authenticated creation and idempotent replay'
    async function request(path: string, key: string, payload: object, host: typeof first) {
      return fetch(new URL('/v1/edge/work-items' + path, f.url), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${host.device.device_token}`,
          'content-type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({ session_id: host.sessionId, release_id: skill.id, ...payload }),
      })
    }
    async function post(path: string, key: string, payload: object, expectedStatus: number) {
      const response = await request(path, key, payload, first)
      const result = await response.json() as WorkItemResponse
      expect(response.status, `POST /v1/edge/work-items${path} ${JSON.stringify(result)}`).toBe(expectedStatus)
      return result
    }

    const input = { title, body }
    const created = await post('', 'edge-v2-create', input, 201)
    const workItemId = created.id
    expect(workItemId).toMatch(/^wi_/)

    function expectV2(item: WorkItemResponse, status: string, revision: number) {
      expect(item).toMatchObject({ id: workItemId, status, revision })
      expect(db.all(`SELECT id,owner_id,executor_kind,executor_id,title,body,status,revision
        FROM work_items WHERE id=?`, [workItemId])).toEqual([{
        id: workItemId, owner_id: owner.id, executor_kind: 'member', executor_id: owner.id,
        title, body, status, revision,
      }])
      // member_tasks forbids self-assignment (assignee_id <> issuer_id). The V2 row
      // remains authoritative for this Edge action; no invalid compatibility row is emitted.
      expect(db.all('SELECT id FROM member_tasks WHERE id=?', ['task_' + workItemId.slice('wi_'.length)])).toEqual([])
      expect(db.get<{ n: number }>('SELECT count(*) AS n FROM member_tasks')?.n).toBe(0)
    }

    function expectOutbox(expected: { kind: string; payload: Record<string, unknown> }[]) {
      expect(db.all<{ kind: string; payload_json: string }>(`SELECT kind,payload_json FROM work_item_outbox
        WHERE work_item_id=? ORDER BY rowid`, [workItemId]).map(row => ({
        kind: row.kind, payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      }))).toEqual(expected)
    }

    expectV2(created, 'draft', 1)
    expectOutbox([{ kind: 'work_item.created', payload: { work_item_id: workItemId } }])
    const createReplay = await post('', 'edge-v2-create', input, 200)
    expect(createReplay.id, 'Idempotency-Key replay must return the same work_item_id').toBe(workItemId)
    expectV2(createReplay, 'draft', 1)
    expectOutbox([{ kind: 'work_item.created', payload: { work_item_id: workItemId } }])

    const submitPath = `/${workItemId}/submit`
    const submitted = await post(submitPath, 'edge-v2-submit', {}, 200)
    expectV2(submitted, 'submitted', 2)
    const submitOutbox = [
      { kind: 'work_item.created', payload: { work_item_id: workItemId } },
      { kind: 'work_item.compatibility', payload: { work_item_id: workItemId, revision: 2 } },
    ]
    expectOutbox(submitOutbox)
    const submitReplay = await post(submitPath, 'edge-v2-submit', {}, 200)
    expectV2(submitReplay, 'submitted', 2)
    expectOutbox(submitOutbox)

    const locations = () => db.all(`SELECT workspace_id,device_id,user_id,root_hash,released_at,evidence
      FROM work_item_locations WHERE work_item_id=?`, [workItemId])
    expect(locations()).toEqual([])

    const startPath = `/${workItemId}/start`
    const start = (host: typeof first, key: string) => request(startPath, key, {}, host)
    const results = await Promise.all([first, second].map(async (host, index) => {
      const key = `edge-v2-start-${index}`
      const response = await start(host, key)
      return { host, key, status: response.status, body: await response.json() }
    }))
    expect(results.map(result => result.status).sort((a, b) => a - b), JSON.stringify(results.map(r => r.body)))
      .toEqual([200, 409])
    const winner = results.find(result => result.status === 200)!
    const loser = results.find(result => result.status === 409)!
    const started = winner.body as WorkItemResponse
    expectV2(started, 'running', 4)
    const location = { workspace_id: winner.host.workspaceId, device_id: winner.host.device.device_id }
    expect(started.location).toEqual({ ...location, source: 'managed_launch' })
    expect(started.launch).toEqual({ ...location, work_item_id: workItemId })
    expect(loser.body).toMatchObject({ error: { code: 'conflict', detail: {
      reason: 'already_started', active_location: location,
    } } })
    const expectedLocations = [{ ...location, user_id: owner.id, root_hash: winner.host.rootHash,
      released_at: null, evidence: 'managed_launch' }]
    const startOutbox = [
      ...submitOutbox,
      { kind: 'work_item.compatibility', payload: { work_item_id: workItemId, revision: 4 } },
    ]
    expect(locations()).toEqual(expectedLocations)
    expectOutbox(startOutbox)

    const replay = await start(winner.host, winner.key)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(started)
    expectV2(started, 'running', 4)
    expect(locations()).toEqual(expectedLocations)
    expectOutbox(startOutbox)
  } finally {
    await f.close()
  }
}, 20000)
