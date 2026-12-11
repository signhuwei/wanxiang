// P1/F3 mock provider responses for route rotation.
import { expect, test } from 'bun:test'

type ProviderReply = { status: number; body: { executed: boolean; charged: boolean; result?: string } }

function mockPrechargeFailoverFetch() {
  const replies: ProviderReply[] = [
    { status: 402, body: { executed: false, charged: false } },
    { status: 200, body: { executed: true, charged: true, result: 'secondary route' } },
  ]
  const requests: string[] = []
  return {
    requests,
    fetch: async (provider: string): Promise<Response> => {
      requests.push(provider)
      const reply = replies.shift()
      if (!reply) throw new Error('Unexpected provider request after fixture replies were exhausted')
      return Response.json(reply.body, { status: reply.status })
    },
  }
}

test('P1 F3 fixture: mock first route returns a precharge rejection, then a successful secondary route', async () => {
  const mock = mockPrechargeFailoverFetch()
  const first = await mock.fetch('provider-primary')
  const firstBody = await first.json() as ProviderReply['body']
  expect({ status: first.status, ...firstBody }).toEqual({ status: 402, executed: false, charged: false })

  const second = await mock.fetch('provider-secondary')
  const secondBody = await second.json() as ProviderReply['body']
  expect({ status: second.status, ...secondBody }).toEqual({
    status: 200, executed: true, charged: true, result: 'secondary route',
  })
  expect(mock.requests).toEqual(['provider-primary', 'provider-secondary'])
})

// ENV-BLOCKED: this integration needs the Rust Edge route executor. The native
// route_apply_server failover control timed out waiting for metered lease settlement.
test.todo('P1 F3 integration: rotate to the secondary route only after a mocked 402 executed=false charged=false response')
