import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { hash, iso, randomToken } from '../../src/credentials.ts'
import { MemoryPresence } from '../../src/presence.ts'
import { seedTenant } from '../../src/seed.ts'
import { createServer } from '../../src/server.ts'

const dataDir = await mkdtemp(join(tmpdir(), 'onex-repricing-browser-'))
const tenantName = '历史重算测试租户'
const now = Date.now()
const usedAt = iso(now - 60000)
const through = iso(now)
const batchId = 'rpb_browser_fixture'
const rates = { input_milli_per_mtok: 1250, output_milli_per_mtok: 12000, cache_read_milli_per_mtok: 200, cache_write_milli_per_mtok: 3200 }
const basis = { anchor_revision: 3, fx_revision: 2, pricing: 'official_anchor', cache_write_duration: '1h',
  pricing_url: 'https://maker.example.test/pricing', model_reference: 'Fixture model' }
let server, browser
try {
  server = await createServer({ dataDir, hostname: '127.0.0.1', port: 0, tenantCacheSize: 2, heartbeatMs: 15000,
    commit: 'repricing-browser', codeSecret: 'repricing-browser-secret', presence: new MemoryPresence() })
  const { tenantId, userId } = await seedTenant(server.store, { target: 'repricing@browser.test', name: tenantName, platformAdmin: true, now })
  const platformToken = randomToken(), ownerToken = randomToken()
  const expires = iso(now + 3600000)
  await server.store.system.write(sql => {
    for (const [token, scope] of [[platformToken, null], [ownerToken, tenantId]]) {
      sql.run("INSERT INTO sessions(token_hash,user_id,tenant_id,kind,expires_at) VALUES(?,?,?,'web',?)", [hash(token), userId, scope, expires])
    }
  })
  await server.store.tenant(tenantId).write(sql => {
    sql.run(`INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
      VALUES('fixture-device',?,'Fixture','darwin','arm64','fixture-key','fixture-token',?,'active')`, [userId, expires])
    sql.run(`INSERT INTO leases(id,device_id,user_id,budget_milli,used_milli,expires_at,status)
      VALUES('fixture-lease','fixture-device',?,2000,500,?,'settled')`, [userId, expires])
    sql.run(`INSERT INTO ledger(id,kind,amount_milli,user_id,lease_id,at)
      VALUES('fixture-settlement','settle',500,?,'fixture-lease',?)`, [userId, usedAt])
    for (const [seq, request, lease, original, complete] of [[1, 'req-repriced', 'fixture-lease', 500, 1],
      [2, 'req-estimated', null, null, 1], [3, 'req-pending', null, null, 0], [4, 'req-outside', null, null, 1]]) {
      sql.run(`INSERT INTO usage(device_id,seq,request_id,lease_id,model_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
        cost_milli,status,at,complete,settlement_status) VALUES('fixture-device',?, ?,?,'fixture-model',100000,50000,100000,250000,?,'ok',?,?,'unverified')`,
        [seq, request, lease, original, seq === 4 ? iso(now + 1000) : usedAt, complete])
    }
    for (const [seq, request, status, reason, originalCharge, recomputed, rowBasis] of [
      [1, 'req-repriced', 'recomputed', null, 500, 1545, { ...basis, basis_note: '官方 1 小时缓存写入档' }],
      [2, 'req-estimated', 'estimated', 'highest_known_rates', null, 1545,
        { ...basis, pricing: 'highest_known', context_tier: 'long', cache_write_duration: '12h' }],
      [3, 'req-pending', 'pending', 'incomplete_usage', null, null, null]
    ]) {
      sql.run(`INSERT INTO commerce_repricing_rows(batch_revision,device_id,seq,request_id,model_id,at,input_tokens,output_tokens,cache_read_tokens,
        cache_write_tokens,status,reason_code,original_charged_milli,recomputed_milli,rates_json,sale_basis_json)
        VALUES(1,'fixture-device',?,?,'fixture-model',?,100000,50000,100000,250000,?,?,?,?,?,?)`,
        [seq, request, usedAt, status, reason, originalCharge, recomputed, recomputed === null ? null : JSON.stringify(rates), rowBasis && JSON.stringify(rowBasis)])
    }
    sql.run(`INSERT INTO commerce_repricing_batches(id,revision,through,reason,rules_json,summary_json,published_by,published_at,request_key,request_digest)
      VALUES(?,1,?,'联验重算','[]',?,?,?,'test-key','test-digest')`, [batchId, through,
      JSON.stringify({ usage_count: 3, repriced_count: 2, pending_count: 1, by_status: { recomputed: 1, estimated: 1, pending: 1 },
        old_attributable_rows: 1, old_attributable_milli: 500, repriced_milli: 3090, delta_comparable_rows: 1, delta_comparable_milli: 1045,
        pending_reasons: { incomplete_usage: 1 } }), userId, through])
  })
  browser = await chromium.launch({ channel: 'chrome', args: ['--disable-gpu', '--no-proxy-server'] })
  const errors = []
  for (const [token, platform] of [[ownerToken, false], [platformToken, true]]) {
    const identity = await fetch(new URL('/v1/me', server.server.url), { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(identity.status, 200)
    const page = await browser.newPage({ baseURL: server.server.url.href })
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(7000)
    await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)),
      { ...await identity.json(), token, ...(platform && { globalToken: token }) })
    if (platform) {
      await page.goto('/#/platform/contracts')
      await page.getByRole('button', { name: tenantName, exact: true }).click()
      await page.getByRole('button', { name: '查看商业计费', exact: true }).click()
      await page.getByRole('button', { name: '查看账单明细', exact: true }).click()
    } else {
      await page.goto('/#/tenant/billing')
      await page.getByRole('button', { name: '账单明细', exact: true }).click()
    }
    const row = request => page.getByRole('row').filter({ hasText: request })
    await row('req-repriced').getByText('已重算 · 1.545 粒', { exact: true }).waitFor()
    await row('req-estimated').getByText('估算 · 1.545 粒', { exact: true }).waitFor()
    await row('req-pending').getByText('待核验', { exact: true }).last().waitFor()
    await row('req-outside').waitFor()
    await row('req-repriced').getByRole('button', { name: '查看', exact: true }).click()
    const details = page.locator('.inline-pane').last()
    await details.getByText('按 1 小时缓存写入费率重算', { exact: true }).waitFor()
    await details.getByText('+1.045', { exact: true }).waitFor()
    assert.equal(await details.getByRole('link', { name: '查看官方定价', exact: true }).getAttribute('href'), basis.pricing_url)
    await details.getByRole('table', { name: 'Token 与重算费率' }).getByRole('row').filter({ hasText: '缓存写' })
      .getByRole('cell', { name: '0.8', exact: true }).waitFor()
    assert.equal(await details.getByRole('heading', { name: '关联渠道采购扣费', exact: true }).count(), 0)
    await details.getByRole('button', { name: '← 返回', exact: true }).click()
    await row('req-estimated').getByRole('button', { name: '查看', exact: true }).click()
    await details.getByText('供应商未记录，逐维采用最高已知销售费率', { exact: true }).waitFor()
    await details.getByText('按 12 小时缓存写入费率重算', { exact: true }).waitFor()
    await details.getByText('长上下文价格', { exact: true }).waitFor()
    await details.getByRole('button', { name: '← 返回', exact: true }).click()
    await row('req-pending').getByRole('button', { name: '查看', exact: true }).click()
    await details.getByText('Token 用量记录不完整', { exact: true }).waitFor()
    await details.getByRole('button', { name: '← 返回', exact: true }).click()
    await page.getByLabel('重算状态', { exact: true }).selectOption('pending')
    await row('req-pending').waitFor()
    assert.equal(await row('req-repriced').count(), 0)
    assert.equal(await row('req-outside').count(), 0)
    if (platform) {
      await page.getByRole('button', { name: '历史重算批次', exact: true }).click()
      await row(batchId).getByRole('button', { name: '查看', exact: true }).click()
      await details.getByText('可比记录差额（粒）', { exact: true }).waitFor()
      await details.getByText('+1.045', { exact: true }).waitFor()
      await details.getByRole('table', { name: '待核验原因' }).getByText('Token 用量记录不完整', { exact: true }).waitFor()
      await row('req-repriced').getByRole('button', { name: '查看', exact: true }).click()
      await details.getByRole('heading', { name: '重算请求 / req-repriced', exact: true }).waitFor()
      await details.getByText('按 1 小时缓存写入费率重算', { exact: true }).waitFor()
    }
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log('户主和 Master 账单浏览器联验通过，原账本扣款、重算、估算、待核验和四维费率均可读')
} finally {
  await browser?.close()
  await server?.close()
  await rm(dataDir, { recursive: true, force: true })
}
