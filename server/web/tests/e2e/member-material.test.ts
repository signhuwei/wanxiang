import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../../src/store'
import { checkMemberWork } from '../member-work-check.js'
import { problem, withBrowserFixture } from './browser-fixture'
import { installP1Schema } from './p1-schema'

const at = '2026-12-09T10:00:00Z'
const deliveryId = 'del_w6'

test('F1 a member without Edge receives and signs off via member_tasks', async () => {
  await checkMemberWork({
    async afterDispatch({ db, tenantId, author, reviewer, taskId }) {
      await installP1Schema(db, ['049_spaces', '050_bus_streams', '051_bus_commands', '052_bus_member_targets'])
      assert.deepEqual(db.get('SELECT assignee_id,status FROM member_tasks WHERE id=?', [taskId]),
        { assignee_id: reviewer.id, status: 'assigned' })
      // CONTRACT-PENDING: the real member API writes the task. Seed the P1 association until work.assign is wired.
      await db.write(sql => {
        sql.run('INSERT INTO spaces VALUES (?,?,?,?)', ['spc_w6', '成员派工', author.id, at])
        sql.run(`INSERT INTO bus_commands(id,tenant_id,sender_id,op_key,content_hash,action,target_kind,target_json,space_id,input_json,expires_at,created_at)
          VALUES ('cmd_w6',?,?, 'op_w6','fixture','work.assign','member',?,'spc_w6','{}',?,?)`,
        [tenantId, author.id, JSON.stringify({ kind: 'member', member_id: reviewer.id }), '2026-12-10T10:00:00Z', at])
        sql.run('INSERT INTO bus_member_targets(command_id,member_id,member_task_id,delivered_at) VALUES (?,?,?,?)',
          ['cmd_w6', reviewer.id, taskId, at])
      })
    },
    async afterSignoff({ db, author, reviewer, taskId }) {
      assert.deepEqual(db.get(`SELECT t.status,t.assignee_id,r.accepted_by,b.member_id,c.target_kind,c.workspace_id
        FROM member_tasks t JOIN member_task_receipts r ON r.task_id=t.id
        JOIN bus_member_targets b ON b.member_task_id=t.id JOIN bus_commands c ON c.id=b.command_id WHERE t.id=?`, [taskId]),
      { status: 'accepted', assignee_id: reviewer.id, accepted_by: author.id, member_id: reviewer.id, target_kind: 'member', workspace_id: null })
      for (const table of ['devices', 'bus_deliveries', 'bus_streams', 'usage']) {
        assert.deepEqual(db.get(`SELECT count(*) AS n FROM ${table}`), { n: 0 }, table)
      }
    },
  })
}, 60_000)

test('F2 one material delivery keeps verified, offline and failed recipients independent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'onex-material-web-'))
  const store = new Store(dir, 1)
  try {
    const db = store.tenant('ten_00000000000000000000000000', true)
    await installP1Schema(db, ['053_material_deliveries'])
    const recipients = ['usr_a', 'usr_b', 'usr_c']
    const digest = 'a'.repeat(64)
    await db.write(sql => {
      for (const id of ['usr_owner', ...recipients]) {
        sql.run("INSERT INTO members(user_id,role,status) VALUES (?,'member','active')", [id])
      }
      sql.run("INSERT INTO materials(id,owner_id,kind,title,created_at) VALUES ('mat_w6','usr_owner','file','联验材料',?)", [at])
      sql.run("INSERT INTO material_deliveries VALUES (?,'mat_w6',1,'{}',?,'2026-12-10T10:00:00Z','usr_owner',?)", [deliveryId, digest, at])
      for (const id of recipients) sql.run("INSERT INTO material_claims(delivery_id,user_id,state) VALUES (?,?,'notified')", [deliveryId, id])
      sql.run("UPDATE material_claims SET state='claimed',claimed_at=? WHERE delivery_id=? AND user_id IN ('usr_a','usr_c')", [at, deliveryId])
    })
    const url = `/v1/materials/${deliveryId}/claims`
    let reads = 0
    // CONTRACT-PENDING: use the S4 response shape with actual SQLite rows until the claims route is registered.
    await withBrowserFixture((request, requestUrl) => {
      if (request.method !== 'GET' || requestUrl.pathname !== url) return problem(404, 'not_found')
      reads++
      return Response.json({ claims: db.all('SELECT * FROM material_claims WHERE delivery_id=? ORDER BY user_id', [deliveryId]) })
    }, async (browser, origin) => {
      const page = await browser.newPage()
      await page.addInitScript(() => localStorage.setItem('onex.session', JSON.stringify({
        token: 'fixture-owner', role: 'member', tenant: { id: 'ten_fixture', name: '验收租户' },
      })))
      await page.goto(`${origin}/index.html#/tenant/work?view=material-claims&delivery=${deliveryId}`)
      const row = (id: string) => page.getByRole('row').filter({ hasText: id })
      await row('usr_a').getByText('已领取，待校验').waitFor()
      await row('usr_b').getByText('已通知，待领取').waitFor()
      await row('usr_c').getByText('已领取，待校验').waitFor()
      await db.write(sql => {
        sql.run("UPDATE material_claims SET state='verified',verified_at=? WHERE delivery_id=? AND user_id='usr_a'", [at, deliveryId])
        sql.run("UPDATE material_claims SET state='failed' WHERE delivery_id=? AND user_id='usr_c'", [deliveryId])
      })
      await page.getByRole('button', { name: '刷新领取状态' }).click()
      await row('usr_a').getByText('已校验', { exact: true }).waitFor()
      await row('usr_b').getByText('已通知，待领取').waitFor()
      await row('usr_c').getByText('校验失败').waitFor()
      assert.equal(await page.locator('tbody tr').count(), 3)
    })
    assert.equal(reads, 2)
    assert.deepEqual(db.all('SELECT id,revision,sha256 FROM material_deliveries'), [{ id: deliveryId, revision: 1, sha256: digest }])
  } finally {
    await store.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 45_000)
