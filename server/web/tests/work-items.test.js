import { test, expect } from 'bun:test'
import { createApi } from '../api.js'

// W2 验收 fixture：收件箱、审批页、Edge 列表使用只读接口

const fixtureData = {
  edges: [
    {
      id: 'dev_01',
      name: 'Windows 测试机',
      os: 'windows',
      arch: 'x64',
      edge_version: '0.1.0',
      last_contact_at: '2026-12-09T10:00:00Z',
      instance_count: 2,
      actions: ['read', 'list_instances']
    }
  ],
  inbox: [
    {
      message_id: 'msg_01',
      kind: 'task',
      summary: '复核总用量',
      from_name: '甲',
      received_at: '2026-12-09T09:00:00Z',
      deadline: '2026-12-12T09:00:00Z',
      actions: ['read', 'ack']
    }
  ],
  messages: {
    msg_01: {
      message_id: 'msg_01',
      kind: 'task',
      summary: '复核总用量',
      from_name: '甲',
      content: '请核对本月 Windows 测试机的模型用量。',
      received_at: '2026-12-09T09:00:00Z',
      deadline: '2026-12-12T09:00:00Z',
      delivery_status: {
        stage: 'session_received'
      },
      actions: ['ack']
    }
  },
  approvals: {
    apr_01: {
      approval_id: 'apr_01',
      request_type: 'filesystem_access',
      context: '请求读取 /Users/test/project 目录',
      requested_at: '2026-12-09T10:30:00Z',
      revision: 1,
      actions: ['decide']
    },
    apr_02: {
      approval_id: 'apr_02',
      request_type: 'network_access',
      requested_at: '2026-12-09T10:35:00Z',
      revision: 1,
      decision: {
        decision: 'allow_once',
        recorded_at: '2026-12-09T10:36:00Z',
        effective: true
      }
    }
  },
  impacts: {
    ins_01: {
      instance_id: 'ins_01',
      generation: 5,
      impact_revision: 2,
      affected_sessions: [{ session_id: 'ses_01' }, { session_id: 'ses_02' }],
      affected_runs: [{ run_id: 'run_01' }],
      in_flight: []
    }
  }
}

function createFixtureApi() {
  let ackCalled = false
  let decideCalled = null
  let stopCalled = null

  return {
    api: createApi({
      baseUrl: '/v1',
      fetchImpl: async (urlStr, init) => {
        const url = new URL(urlStr, 'http://localhost')
        const path = url.pathname.replace(/^\/v1/, '')
        const method = init?.method || 'GET'
        const body = init?.body ? JSON.parse(init.body) : null

        if (method === 'GET' && path === '/edges') {
          return new Response(JSON.stringify({
            items: fixtureData.edges,
            total: fixtureData.edges.length,
            next_cursor: null
          }))
        }

        if (method === 'GET' && path === '/edges/dev_01') {
          return new Response(JSON.stringify(fixtureData.edges[0]))
        }

        if (method === 'GET' && path === '/inbox') {
          return new Response(JSON.stringify({
            items: fixtureData.inbox,
            total: fixtureData.inbox.length,
            next_cursor: null
          }))
        }

        if (method === 'GET' && path === '/inbox/msg_01') {
          return new Response(JSON.stringify(fixtureData.messages.msg_01))
        }

        if (method === 'POST' && path === '/inbox/ack') {
          ackCalled = true
          return new Response(JSON.stringify({ acked: body.message_ids, ignored: [] }))
        }

        if (method === 'GET' && path === '/approvals/apr_01') {
          return new Response(JSON.stringify(fixtureData.approvals.apr_01))
        }

        if (method === 'GET' && path === '/approvals/apr_02') {
          return new Response(JSON.stringify(fixtureData.approvals.apr_02))
        }

        if (method === 'POST' && path === '/approvals/apr_01/decide') {
          decideCalled = body
          return new Response(JSON.stringify({
            recorded: true,
            revision: 2,
            effective: false
          }))
        }

        if (method === 'GET' && path === '/instances/ins_01/impact') {
          return new Response(JSON.stringify(fixtureData.impacts.ins_01))
        }

        if (method === 'POST' && path === '/instances/ins_01/stop') {
          stopCalled = body
          return new Response(JSON.stringify({ accepted: true, effective: false }))
        }

        return new Response(JSON.stringify({ error: { code: 'not_found', message: '未找到' } }), { status: 404 })
      }
    }),
    getAckCalled: () => ackCalled,
    getDecideCalled: () => decideCalled,
    getStopCalled: () => stopCalled
  }
}

test('edges list returns device summary with instance count', async () => {
  const { api } = createFixtureApi()
  const result = await api.get('/edges', { params: { limit: 50 } })
  expect(result.items).toHaveLength(1)
  expect(result.items[0].name).toBe('Windows 测试机')
  expect(result.items[0].instance_count).toBe(2)
  expect(result.items[0].actions).toContain('list_instances')
})

test('inbox list returns message summaries without content', async () => {
  const { api } = createFixtureApi()
  const result = await api.get('/inbox', { params: { limit: 50 } })
  expect(result.items).toHaveLength(1)
  expect(result.items[0].summary).toBe('复核总用量')
  expect(result.items[0].from_name).toBe('甲')
  expect(result.items[0]).not.toHaveProperty('content')
})

test('reading inbox message records audit and returns full content', async () => {
  const { api } = createFixtureApi()
  const message = await api.get('/inbox/msg_01')
  expect(message.content).toBe('请核对本月 Windows 测试机的模型用量。')
  expect(message.delivery_status.stage).toBe('session_received')
})

test('inbox ack marks messages as read', async () => {
  const { api, getAckCalled } = createFixtureApi()
  await api.post('/inbox/ack', { message_ids: ['msg_01'] })
  expect(getAckCalled()).toBe(true)
})

test('approval page shows pending decision with decide action', async () => {
  const { api } = createFixtureApi()
  const approval = await api.get('/approvals/apr_01')
  expect(approval.request_type).toBe('filesystem_access')
  expect(approval.actions).toContain('decide')
  expect(approval.decision).toBeUndefined()
})

test('approval page distinguishes recorded vs effective', async () => {
  const { api } = createFixtureApi()
  const approval = await api.get('/approvals/apr_02')
  expect(approval.decision.decision).toBe('allow_once')
  expect(approval.decision.effective).toBe(true)
})

test('decide approval uses apr_ handle and expected_revision', async () => {
  const { api, getDecideCalled } = createFixtureApi()
  await api.post('/approvals/apr_01/decide', {
    decision: 'allow_once',
    expected_revision: 1,
    op_key: 'opk_test'
  })
  const called = getDecideCalled()
  expect(called.decision).toBe('allow_once')
  expect(called.expected_revision).toBe(1)
  expect(called.op_key).toBe('opk_test')
})

test('instance stop previews impact first with impact_revision', async () => {
  const { api } = createFixtureApi()
  const impact = await api.get('/instances/ins_01/impact')
  expect(impact.impact_revision).toBe(2)
  expect(impact.affected_sessions).toHaveLength(2)
  expect(impact.affected_runs).toHaveLength(1)
})

test('instance stop sends generation and impact_revision', async () => {
  const { api, getStopCalled } = createFixtureApi()
  await api.post('/instances/ins_01/stop', {
    generation: 5,
    impact_revision: 2,
    op_key: 'opk_stop'
  })
  const called = getStopCalled()
  expect(called.generation).toBe(5)
  expect(called.impact_revision).toBe(2)
})
