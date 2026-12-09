import assert from 'node:assert/strict'
import { describe, it } from 'bun:test'
import { problem, withBrowserFixture } from './browser-fixture'

function approved(decision: string | null = null) {
  return {
    id: 'apr_e2e', revision: 1, request_revision: 1, generation: 4,
    request_type: 'terminal_exec', requested_at: '2026-12-09T10:00:00Z',
    context: '受测审批请求', decision,
    decided_at: decision ? '2026-12-09T10:01:00Z' : null,
    effective_at: null, actions: decision ? [] : ['decide'],
  }
}

describe('W5 approval and stop browser acceptance', () => {
  it('E1 mobile and desktop compete for the same apr_ and see the winning decision', async () => {
    let decision: string | null = null
    const attempts: string[] = []
    let writes = 0
    const [mobileRecorded, recordMobile] = (() => {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return [promise, resolve] as const
    })()
    // CONTRACT-PENDING: one fixture authority until approval forwarding and Desktop IPC are available.
    await withBrowserFixture(async (request, url) => {
      if (url.pathname === '/v1/approvals/apr_e2e' && request.method === 'GET') {
        return Response.json(approved(decision))
      }
      if (url.pathname === '/v1/approvals/apr_e2e/decide' && request.method === 'POST') {
        const body = await request.json() as { decision: string; expected_revision: number; op_key: string }
        attempts.push(body.decision)
        assert.equal(body.expected_revision, 1)
        assert.ok(body.op_key)
        if (body.decision === 'deny') await mobileRecorded
        if (decision) return problem(409, 'conflict', { reason: 'already_decided', decision })
        decision = body.decision
        writes += 1
        recordMobile()
        return Response.json({ recorded: true, revision: 2, effective: false })
      }
      return problem(404, 'not_found')
    }, async (browser, origin) => {
      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } })
      await mobile.addInitScript(() => localStorage.setItem('onex.session', JSON.stringify({ token: 'fixture-mobile' })))
      const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      await mobile.goto(origin + '/m?approval_id=apr_e2e')
      await desktop.goto(origin)
      await desktop.evaluate(() => (window as any).mount('approvalPage', 'apr_e2e'))
      const allow = mobile.getByRole('button', { name: '同意', exact: true })
      const deny = desktop.getByRole('button', { name: '拒绝', exact: true })
      await Promise.all([allow.waitFor(), deny.waitFor()])
      await Promise.all([allow.click(), deny.click()])
      await mobile.getByText('决定：已同意', { exact: false }).waitFor()
      await mobile.getByText('等待宿主采用').waitFor()
      assert.equal(await mobile.getByText('宿主已采用', { exact: true }).count(), 0)
      await desktop.getByRole('alert').getByText('已有决定：已同意').waitFor()
      assert.equal(await desktop.getByRole('button', { name: '拒绝' }).count(), 0)
      assert.equal(decision, 'allow_once')
      assert.equal(writes, 1)
      assert.deepEqual(attempts.sort(), ['allow_once', 'deny'])
    })
  }, 45_000)

  it('E2 expires a stop preview after stale_impact and requires a new preview', async () => {
    let revision = 1
    let stopCalls = 0
    await withBrowserFixture(async (request, url) => {
      if (url.pathname === '/v1/instances/ins_e2e/impact' && request.method === 'GET') {
        return Response.json({
          generation: 7, impact_revision: revision,
          affected_sessions: [{ session_id: 'ses_e2e' }], affected_runs: [], in_flight: [],
        })
      }
      if (url.pathname === '/v1/instances/ins_e2e/stop' && request.method === 'POST') {
        stopCalls += 1
        const body = await request.json() as { impact_revision: number }
        if (body.impact_revision !== revision) return problem(409, 'conflict', { reason: 'stale_impact' })
        return Response.json({ accepted: true, effective: false })
      }
      return problem(404, 'not_found')
    }, async (browser, origin) => {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
      await page.goto(origin)
      await page.evaluate(() => (window as any).mount('showInstanceStop', 'ins_e2e'))
      await page.getByRole('button', { name: '确认停止' }).waitFor()
      revision = 2
      await page.getByRole('button', { name: '确认停止' }).click()
      await page.getByRole('alert').getByText('影响范围已变化，请重新预览').waitFor()
      await page.getByRole('button', { name: '确认停止' }).waitFor({ state: 'detached' })
      assert.equal(stopCalls, 1)
      await page.getByRole('button', { name: '重新预览' }).click()
      await page.getByText('影响修订：2').waitFor()
      await page.getByRole('button', { name: '确认停止' }).click()
      await page.getByText('停止请求已受理').waitFor()
      assert.equal(stopCalls, 2)
      await page.close()
    })
  }, 45_000)
})
