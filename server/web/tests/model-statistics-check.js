import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { hash, iso, normalizedTarget, randomToken } from '../../src/credentials.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { ensureUser, seedTenant } from '../../src/seed.ts'
import { createServer } from '../../src/server.ts'

const dataDir = await mkdtemp(join(tmpdir(), 'onex-model-statistics-'))
const now = Date.now(), at = iso(now - 10000), expires = iso(now + 3600000)
const memberName = '模型统计测试成员'
let app, browser
try {
  app = await createServer({ dataDir, hostname: '127.0.0.1', port: 0, heartbeatMs: 15000, tenantCacheSize: 2,
    presence: new MemoryPresence(), commit: 'test', codeSecret: 'model-statistics-check', now: () => now })
  const { tenantId, userId: ownerId } = await seedTenant(app.store, { target: 'model-statistics-owner@browser.test', now })
  const ownerToken = randomToken(), memberToken = randomToken()
  const memberId = await app.store.system.write(sql => {
    const user = ensureUser(sql, normalizedTarget('model-statistics-member@browser.test'), now)
    sql.run('UPDATE platform_users SET name=? WHERE id=?', [memberName, user.id])
    sql.run(`INSERT INTO providers(id,name,protocol,base_url,secret_ciphertext,status)
      VALUES('fixture-provider','Fixture','openai_chat','https://models.example.test/v1',X'','active')`)
    for (const [id, name] of [['mdl_shared', 'Model Shared'], ['mdl_owner_only', 'Model Owner']]) {
      sql.run(`INSERT INTO models(id,provider_id,upstream_name,display_name,context_window,status)
        VALUES(?,'fixture-provider',?,?,1024,'active')`, [id, id, name])
    }
    for (const [id, token] of [[ownerId, ownerToken], [user.id, memberToken]]) {
      sql.run("INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES(?,?,?,'web',?)", [hash(token), id, tenantId, expires])
    }
    return user.id
  })
  await app.store.tenant(tenantId).write(sql => {
    sql.run("INSERT INTO members(user_id,role,status) VALUES(?,'member','active')", [memberId])
    for (const [id, device, agent] of [[ownerId, 'owner-device', 'claude-code'], [memberId, 'member-device', 'codex']]) {
      sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES(?,?,'Fixture','darwin','arm64','test-key',?,?,'active')`, [device, id, device, expires])
      sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at) VALUES(?,?,?,?,'fixture',?)`,
        [device + '-session', device, id, agent, at])
      sql.run('INSERT INTO ingest_cursors(device_id,ack_seq) VALUES(?,2)', [device])
    }
    for (const [device, seq, model, name, input, output, read, write, cost, state] of [
      ['owner-device', 1, 'mdl_shared', 'Model Shared', 40, 20, 5, 7, 100, 'reconciled'],
      ['owner-device', 2, 'mdl_owner_only', 'Model Owner', 30, 15, 2, 3, 67, 'reconciled'],
      ['member-device', 1, 'mdl_shared', 'Model Shared', 140, 120, 15, 17, 233, 'pending']
    ]) {
      sql.run(`INSERT INTO usage(device_id,seq,request_id,session_id,model_id,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
        cost_milli,status,at,complete,settlement_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?,1,?)`,
        [device, seq, device + '-request-' + seq, device + '-session', model, name, input, output, read, write, cost, at, state])
    }
    sql.run(`INSERT INTO commerce_repricing_rows(batch_revision,device_id,seq,request_id,model_id,at,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
      status,recomputed_milli,rates_json,sale_basis_json) VALUES(1,'member-device',1,'member-device-request-1','mdl_shared',?,140,120,15,17,
      'recomputed',1234,'{}','{}')`, [at])
    sql.run(`INSERT INTO commerce_repricing_batches(id,revision,through,reason,rules_json,summary_json,published_by,published_at,request_key,request_digest)
      VALUES('batch-fixture',1,?,'历史重算联验','[]','{}',?,?,'fixture-idem','fixture-digest')`, [at, ownerId, at])
  })
  browser = await chromium.launch({ channel: 'chrome', args: ['--disable-gpu', '--no-proxy-server'] })
  const errors = []
  async function signIn(token) {
    const identity = await fetch(new URL('/v1/me', app.server.url), { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(identity.status, 200)
    const page = await browser.newPage({ baseURL: app.server.url.href })
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), { ...await identity.json(), token })
    return page
  }
  const page = await signIn(ownerToken)
  const modelTable = page.getByRole('table', { name: '按模型统计', exact: true })
  const shared = modelTable.getByRole('row').filter({ hasText: 'mdl_shared' })
  async function verifyShared(requests, input, output, read, write, cost) {
    await shared.getByRole('cell', { name: cost, exact: true }).waitFor()
    assert.deepEqual((await shared.getByRole('cell').allTextContents()).slice(1), [requests, input, output, read, write, cost, '1', '1', '1.234'])
  }
  await page.goto('/#/tenant/statistics')
  await modelTable.getByRole('columnheader', { name: '原用量记录费用（粒）', exact: true }).waitFor()
  await verifyShared('2', '180', '140', '20', '24', '0.333')
  await modelTable.getByRole('row').filter({ hasText: 'mdl_owner_only' }).waitFor()
  await page.getByRole('table', { name: '每日统计', exact: true }).waitFor()
  await page.getByRole('table', { name: '按 Agent 统计', exact: true }).waitFor()
  await page.getByRole('link', { name: '监察', exact: true }).click()
  await page.getByRole('button', { name: '人员视图', exact: true }).click()
  await page.getByRole('row').filter({ hasText: memberName }).getByRole('button', { name: '查看', exact: true }).click()
  await page.getByRole('link', { name: '按模型统计', exact: true }).click()
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('user_id'), memberId)
  await page.getByRole('heading', { name: '个人统计', exact: true }).waitFor()
  await verifyShared('1', '140', '120', '15', '17', '0.233')
  assert.equal(await modelTable.getByRole('row').filter({ hasText: 'mdl_owner_only' }).count(), 0)
  const exportTask = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/observe/statistics/parquet')
  await page.getByRole('button', { name: '导出 Parquet', exact: true }).click()
  const exported = await exportTask
  assert.equal(exported.status(), 200)
  assert.equal(new URL(exported.url()).searchParams.get('user_id'), memberId)
  await page.getByLabel('Agent', { exact: true }).selectOption('claude-code')
  await page.getByRole('button', { name: '查询', exact: true }).click()
  await page.getByText('此区间暂无模型用量', { exact: true }).waitFor()
  await page.getByRole('link', { name: '返回统计总览', exact: true }).click()
  await verifyShared('2', '180', '140', '20', '24', '0.333')

  const memberPage = await signIn(memberToken)
  const deniedTask = memberPage.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === '/v1/observe/statistics' && url.searchParams.get('user_id') === ownerId
  })
  await memberPage.goto('/#/tenant/statistics?user_id=' + encodeURIComponent(ownerId))
  assert.equal((await deniedTask).status(), 404)
  assert.equal(await memberPage.getByRole('table', { name: '按模型统计', exact: true }).count(), 0)
  assert.deepEqual(errors, [])
  console.log('租户与个人按模型统计、历史重算费用、Agent 筛选及成员越权防护通过')
} finally {
  await browser?.close()
  await app?.close()
  await rm(dataDir, { recursive: true, force: true })
}
