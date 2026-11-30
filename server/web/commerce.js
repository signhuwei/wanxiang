import { createLedger } from './ledger.js'
import { button, detailPanel, editForm, el } from './panel.js'
import { renderForm } from './form.js'
import { eraserMilli, readPages } from './contract-controls.js'
import { formatDateTime, formatMilli } from './format.js'
import { idempotencyKey } from './idempotency.js'
import { inputField } from './policy-controls.js'
import { commerceStatementPage } from './commerce-statement.js'
import { dimensionLabel, formatMultiplier, formatPricePercent, modelPriceBody, parsePricePercent, priceRowFromSaved, pricingReason, rateAmountsText, rateBlocks, rateSourceOptions } from './routing-format.js'

const base = '/platform/commerce'
const prices = ['input', 'output', 'cache_read', 'cache_write']
const labels = ['输入', '输出', '缓存读', '缓存写']
const tierNames = { floor: '兜底', standard: '标准', pro: '专业', advanced: '高级', top: '顶级' }
const blocks = (value) => formatMilli(value) + ' 粒'
const select = (key, label, options) => ({ key, label, type: 'select', options, allowEmpty: false })
const amount = (key, label) => ({ key, label, placeholder: '0.000' })
const ratio = { key: 'ratio', label: '折扣系数（0 至 1）', placeholder: '0.90' }

function decimal(value, places, label) {
  const raw = String(value ?? '')
  if (!new RegExp('^\\d+(?:\\.\\d{1,' + places + '})?$').test(raw)) throw new Error(label + '最多支持 ' + places + ' 位小数')
  const [whole, part = ''] = raw.split('.')
  const n = Number(whole + part.padEnd(places, '0'))
  if (!Number.isSafeInteger(n)) throw new Error(label + '超出数值范围')
  return n
}
function coefficient(value) {
  const n = decimal(value, 6, '折扣系数')
  if (n > 1000000) throw new Error('折扣系数须介于 0 和 1 之间')
  return n
}
function repeated(host, title, fields, initial) {
  const outer = el('fieldset', 'contract-choices'), list = el('div')
  outer.append(el('legend', null, title), list)
  const forms = new Map()
  function add(value = {}) {
    const row = el('div', 'section'), body = el('div')
    const form = renderForm(body, { sections: [{ fields }], values: value, mode: 'edit' })
    row.append(body, button('移除', () => { forms.delete(row); row.remove() }, 'link'))
    list.append(row)
    forms.set(row, form)
  }
  initial.forEach(add)
  outer.append(button('添加' + title, () => add(), 'link'))
  host.append(outer)
  return () => [...forms.values()].map(f => f.collect())
}

function anchorEditor(api, signal, model, source, value) {
  const host = el('section')
  const grid = el('div', 'form-grid')
  const result = el('div')
  result.setAttribute('aria-live', 'polite')
  const discount = el('input'), mode = el('select'), tier = el('input')
  const saved = value.anchor_pricing
  discount.value = saved ? formatPricePercent(saved.discount_ppm).slice(0, -1) : '100'
  discount.inputMode = 'decimal'
  discount.placeholder = '如 15'
  for (const [id, name] of [['exact', '精算输入价（取整仅用于档位展示）'], ['integer', '按整数输入价签发']]) {
    mode.append(Object.assign(el('option', null, name), { value: id }))
  }
  mode.value = saved?.input_price_mode ?? 'exact'
  tier.value = saved?.input_price_mode === 'integer' ? String(saved.input_price_erasers) : ''
  tier.inputMode = 'numeric'
  tier.placeholder = '留空使用试算建议'
  const tierField = inputField('签发整数输入价（粒／百万 Token）', tier)
  tierField.hidden = mode.value !== 'integer'
  const discountField = inputField('签约售价占官方标价（%）', discount)
  discountField.append(el('small', 'field-hint', '15% 表示按官方标价的 15% 签约'))
  grid.append(discountField, inputField('输入价签发方式', mode), tierField)
  let pricing = saved, generation = 0
  function render(settings, rates, calculated, display) {
    result.replaceChildren(el('p', 'muted', '签约售价为官方标价的 ' + formatPricePercent(settings.discount_ppm) + ' · 标价 v' + settings.anchor_revision +
      (settings.fx_revision ? ' · 汇率 v' + settings.fx_revision : '') +
      (display == null ? '' : ' · 精算展示档位 ' + display + '×') +
      (settings.input_price_mode === 'integer' ? ' · 签发输入价 ' + settings.input_price_erasers + ' 粒／百万 Token' : '')))
    table(result, '折扣售价（粒／百万 Token）', ['维度', '精算价', '签发价'], prices.map((key, i) => {
      const field = key + '_milli_per_mtok'
      return [labels[i], rateBlocks(calculated?.[field] ?? calculated?.[key]), rateBlocks(rates[field])]
    }))
  }
  if (saved) render(saved, Object.fromEntries(prices.map(key => [key + '_milli_per_mtok',
    eraserMilli(value.amounts[key], '已保存费率')])), null, null)
  function invalidate() {
    generation++
    pricing = null
    result.replaceChildren(el('p', 'notice', '请试算后发布方案。'))
  }
  const preview = button('试算折扣售价', async () => {
    const mine = ++generation
    pricing = null
    preview.disabled = true
    try {
      if (!model.value) throw new Error('请先选择协议价模型')
      const text = tier.value.trim()
      const integer = mode.value === 'integer' && text ? Number(text) : null
      if (integer !== null && (!/^\d+$/.test(text) || !Number.isSafeInteger(integer))) throw new Error('整数输入价须是非负整数')
      const discountPpm = parsePricePercent(discount.value, '签约售价比例')
      if (discountPpm > 1000000) throw new Error('签约售价比例须介于 0% 与 100% 之间')
      const body = { model_id: model.value, discount_ppm: discountPpm, input_price_mode: mode.value,
        ...(source.value && { source_rate_key: source.value }), ...(integer !== null && { input_price_erasers: integer }) }
      result.replaceChildren(el('p', 'muted', '正在试算售价…'))
      const data = await api.post(base + '/model-prices/preview', body, { signal })
      if (signal.aborted || mine !== generation) return
      pricing = data.anchor_pricing
      render(pricing, data, data.calculated_rates, data.input_tier_erasers)
    } catch (e) {
      if (!signal.aborted && mine === generation) {
        const reason = e.detail?.reason
        const message = reason === 'official_price_incomplete' ? '官方标价缺少' + dimensionLabel(e.detail.dimension) + '维度。' :
          reason ? pricingReason(reason) : e.message
        result.replaceChildren(el('p', 'notice error', message))
      }
    } finally { preview.disabled = false }
  })
  discount.addEventListener('input', invalidate)
  tier.addEventListener('input', invalidate)
  mode.addEventListener('change', () => { tierField.hidden = mode.value !== 'integer'; invalidate() })
  host.append(grid, preview, result)
  return {
    host, invalidate,
    collect() {
      if (!pricing) throw new Error('请先试算折扣售价')
      return pricing
    }
  }
}
// 模型协议价：每行选模型和费率来源。引用来源只来自 current_source_rate_key（编辑时另含原引用），
// 版本四项用倍率回读展示；四项留空只发引用，填齐则作为显式价随引用保存。
function priceRows(host, api, signal, models, initial) {
  const outer = el('fieldset', 'contract-choices'), list = el('div')
  outer.append(el('legend', null, '模型协议价'), list)
  const byId = new Map(models.map(r => [r.id, r]))
  const versions = new Map()
  const readVersion = (modelId, key) => {
    const id = modelId + '\n' + key
    if (!versions.has(id)) versions.set(id, api.get('/platform/models/' + encodeURIComponent(modelId) + '/input-multiplier/revisions/' + encodeURIComponent(key), { signal })
      .catch(e => { versions.delete(id); throw e }))
    return versions.get(id)
  }
  const rows = new Set()
  function add(value = { model_id: '', source_rate_key: '', amounts: {} }) {
    const row = el('div', 'section commerce-price-row')
    const original = value.source_rate_key || null
    const model = el('select'), source = el('select'), note = el('p', 'muted')
    note.setAttribute('role', 'status')
    model.append(Object.assign(el('option', null, '请选择'), { value: '' }))
    for (const r of models) model.append(Object.assign(el('option', null, r.display_name + ' · ' + r.id), { value: r.id }))
    model.value = value.model_id ?? ''
    const strategy = el('select')
    strategy.append(Object.assign(el('option', null, '平台费率引用或手填'), { value: 'manual' }),
      Object.assign(el('option', null, '按官方标价百分比定售价'), { value: 'anchor' }))
    strategy.value = value.anchor_pricing ? 'anchor' : 'manual'
    const anchor = anchorEditor(api, signal, model, source, value)
    const inputs = Object.fromEntries(prices.map(key => {
      const input = el('input')
      input.value = value.amounts?.[key] ?? ''
      input.placeholder = '0.000'
      return [key, input]
    }))
    let version = null, seq = 0
    function fillSources(preferred) {
      source.replaceChildren()
      for (const o of rateSourceOptions(byId.get(model.value), model.value === value.model_id ? original : null)) {
        source.append(Object.assign(el('option', null, o.label), { value: o.value }))
      }
      // preferred 为 null：新选模型，默认当前可签版本；没有时只能手填。
      source.value = preferred !== null && [...source.options].some(o => o.value === preferred) ? preferred : (source.options[1]?.value ?? '')
    }
    const restore = () => { for (const k of prices) inputs[k].value = value.amounts?.[k] ?? '' }
    function explain() {
      const key = source.value
      const filled = prices.filter(k => inputs[k].value.trim() !== '')
      if (!key) { note.textContent = '手填完整四项，不引用平台费率版本。'; return }
      if (!version) { note.textContent = '正在回读费率版本 ' + key + '…'; return }
      if (version.error) { note.textContent = '费率版本 ' + key + ' 回读失败：' + version.error; return }
      const head = '引用 ' + key + ' · 输入倍率 ' + formatMultiplier(version.data.input_multiplier_ppm) + ' · ' + rateAmountsText(version.data)
      if (!filled.length) { note.textContent = head + '。四项留空，按该版本展开。'; return }
      const same = prices.every(k => inputs[k].value.trim() === rateBlocks(version.data[k + '_milli_per_mtok']))
      note.textContent = head + (same ? '。显式价与版本一致。' : '。显式价与版本不同，按显式价保存（手调）。')
    }
    async function readback() {
      const key = source.value, mine = ++seq
      version = null
      explain()
      if (!key || !model.value) return
      try { const data = await readVersion(model.value, key); if (mine === seq) version = { data } }
      catch (e) { if (mine === seq && !signal?.aborted) version = { error: e.message } }
      if (mine === seq) explain()
    }
    // 切到其他引用清空显式价；切回原引用或原手填恢复原值，原样保存不改价。
    model.onchange = () => { fillSources(null); for (const k of prices) inputs[k].value = ''; anchor.invalidate(); readback() }
    source.onchange = () => {
      const back = model.value === value.model_id && source.value === (original ?? '')
      if (back) restore()
      else if (source.value) for (const k of prices) inputs[k].value = ''
      anchor.invalidate()
      readback()
    }
    for (const k of prices) inputs[k].addEventListener('input', explain)
    fillSources(value.model_id ? (original ?? '') : null)
    const grid = el('div', 'form-grid')
    const amounts = el('div', 'form-grid')
    grid.append(inputField('模型', model), inputField('定价方式', strategy), inputField('费率来源', source, true))
    amounts.append(...prices.map((k, i) => inputField(labels[i] + '（粒 / 百万 Token）', inputs[k])))
    function showStrategy() {
      const derived = strategy.value === 'anchor'
      anchor.host.hidden = !derived
      amounts.hidden = note.hidden = derived
    }
    strategy.addEventListener('change', showStrategy)
    showStrategy()
    const entry = { collect: () => ({ model_id: model.value, source_rate_key: source.value || null,
      ...(strategy.value === 'anchor' ? { anchor_pricing: anchor.collect() } : { amounts: Object.fromEntries(prices.map(k => [k, inputs[k].value])) }) }) }
    row.append(grid, amounts, note, anchor.host, button('移除', () => { rows.delete(entry); row.remove() }, 'link'))
    list.append(row)
    rows.add(entry)
    readback()
  }
  initial.forEach(add)
  outer.append(button('添加模型协议价', () => add(), 'link'))
  host.append(outer)
  return () => [...rows].map(r => r.collect())
}
function saver(pane, label, submit) {
  let key = idempotencyKey(), previous
  const notice = el('p', 'notice')
  const save = button(label, async () => {
    save.disabled = true
    try {
      const { body, send } = submit()
      const signature = JSON.stringify(body)
      if (signature !== previous) key = idempotencyKey()
      previous = signature
      await send(body, key)
      pane.changed()
      pane.close()
    } catch (e) { notice.className = 'notice error'; notice.textContent = e.message; save.disabled = false }
  }, 'primary')
  pane.body.append(notice)
  pane.foot.append(save)
}
async function planEditor(pane, api, signal, plan) {
  const [models, tools] = await Promise.all([readPages(api, '/platform/models', signal), readPages(api, '/platform/tool-releases', signal)])
  const options = models.map(r => ({ value: r.id, label: r.display_name + ' · ' + r.id }))
  const m = select('model_id', '模型', options)
  const t = plan?.terms ?? {}
  const section = el('div')
  pane.body.append(section)
  const form = renderForm(section, { mode: 'edit', sections: [{ fields: [
    { key: 'name', label: '方案名称' },
    ...(plan ? [select('publication', '发布到', [{ value: 'version', label: '原方案的新版本' }, { value: 'copy', label: '独立方案（可单独签发给租户）' }])] : []),
    amount('grant', '每月发放（粒）'), amount('fee', '月费（元）'),
    amount('commitment', '承诺额度（粒）'), { ...ratio, key: 'commit_ratio', label: '承诺额度内折扣系数' },
  ] }], values: { name: plan?.name, publication: 'version', grant: formatMilli(t.monthly_grant_milli ?? 0), fee: (t.monthly_fee_fen ?? 0) / 100,
    commitment: t.commitment ? formatMilli(t.commitment.up_to_milli) : '', commit_ratio: t.commitment ? t.commitment.ratio_ppm / 1000000 : '' } })
  const levels = repeated(pane.body, '阶梯', [amount('from', '起始用量（粒）'), ratio],
    (t.tiers ?? []).map(r => ({ from: formatMilli(r.from_milli), ratio: r.ratio_ppm / 1000000 })))
  const rates = priceRows(pane.body, api, signal, models, (t.model_prices ?? []).map(priceRowFromSaved))
  const budgets = repeated(pane.body, '单模型月预算', [m, amount('monthly', '每月额度（粒）')],
    (t.model_budgets ?? []).map(r => ({ model_id: r.model_id, monthly: formatMilli(r.monthly_milli) })))
  const fees = repeated(pane.body, '工具调用费', [
    select('release_id', '计费工具发行', tools.filter(r => ['mcp', 'http_search'].includes(r.kind) && r.status === 'published')
      .map(r => ({ value: r.id, label: r.name + ' · ' + r.version + ' · ' + (r.kind === 'http_search' ? 'HTTP 搜索' : r.os + '/' + r.arch) }))),
    amount('price', '每次费用（粒）'),
  ], (t.tool_prices ?? []).map(r => ({ release_id: r.release_id, price: formatMilli(r.per_call_milli) })))
  saver(pane, '发布方案', () => {
    const f = form.collect()
    if (!!f.commitment !== !!f.commit_ratio && (f.commitment != null || f.commit_ratio != null)) throw new Error('承诺额度及其系数须同时填写')
    const terms = { monthly_grant_milli: eraserMilli(f.grant, '月包'), monthly_fee_fen: decimal(f.fee, 2, '月费'),
      commitment: f.commitment == null ? null : { up_to_milli: eraserMilli(f.commitment, '承诺额度'), ratio_ppm: coefficient(f.commit_ratio) },
      tiers: levels().map(r => ({ from_milli: eraserMilli(r.from, '阶梯起点'), ratio_ppm: coefficient(r.ratio) })),
      model_prices: rates().map(r => modelPriceBody(r, eraserMilli)),
      model_budgets: budgets().map(r => ({ model_id: r.model_id, monthly_milli: eraserMilli(r.monthly, '模型预算') })),
      tool_prices: fees().map(r => ({ release_id: r.release_id, per_call_milli: eraserMilli(r.price, '调用费') })) }
    const update = plan && f.publication === 'version'
    return { body: { ...(update && { plan_id: plan.plan_id }), expected_version: update ? plan.version : 0, name: f.name, terms },
      send: (b, key) => api.post(base + '/plans', b, { signal, idempotencyKey: key }) }
  })
}
async function tierEditor(pane, api, signal) {
  const [cfg, models] = await Promise.all([api.get(base + '/model-tiers', { signal }), readPages(api, '/platform/models', signal)])
  const options = models.map(m => ({ value: m.id, label: m.display_name + ' · ' + m.id }))
  const root = el('div')
  pane.body.append(root)
  const form = renderForm(root, { mode: 'edit', values: cfg, sections: [{ fields: [select('floor_model_id', '倍率基准模型', options)] }] })
  const list = repeated(pane.body, '模型档位', [select('model_id', '模型', options),
    select('tier', '档位', Object.entries(tierNames).map(([value, label]) => ({ value, label })))], cfg.models)
  table(pane.body, '当前输出倍率', ['模型', '档位', '倍率'], cfg.models.map(r => [r.model_id, tierNames[r.tier], r.display_multiplier == null ? '暂无费率' : r.display_multiplier + '×']))
  saver(pane, '保存档位', () => ({ body: { expected_revision: cfg.revision, ...form.collect(), models: list() },
    send: (body, key) => api.put(base + '/model-tiers', body, { signal, idempotencyKey: key }) }))
}
export function commercePage(host, api, signal) {
  let list, canPublish = false
  const open = detailPanel(host, () => list)
  list = createLedger(host, { title: '商业计费方案', signal, createLabel: '发布方案', createAction: 'publish',
    onCreate: () => open('发布计费方案', p => planEditor(p, api, signal, null)),
    onOpen: r => open(r.name + ' · v' + r.version, p => {
      if (canPublish) return planEditor(p, api, signal, r)
      table(p.body, '模型协议价（粒／百万 Token）', ['模型', ...labels], (r.terms.model_prices ?? []).map(rate =>
        [rate.model_id, ...prices.map(key => rateBlocks(rate[key + '_milli_per_mtok']))]))
    }),
    columns: [{ key: 'name', title: '方案' }, { key: 'version', title: '版本' }, { title: '每月发放', render: r => blocks(r.terms.monthly_grant_milli) },
      { title: '月费', render: r => (r.terms.monthly_fee_fen / 100).toFixed(2) + ' 元' }, { title: '发布时间', render: r => formatDateTime(r.created_at) }],
    fetchPage: async ({ q, limit, cursor, signal }) => {
      const page = await api.get(base + '/plans', { params: { q, limit, cursor }, signal })
      canPublish = page.actions?.includes('publish') === true
      return page
    } })
  host.querySelector('.toolbar')?.append(button('模型档位', () => open('模型价格档位', p => tierEditor(p, api, signal))))
}
function table(host, title, headers, rows) {
  host.append(el('h3', null, title))
  if (!rows.length) { host.append(el('p', 'muted', '暂无记录')); return }
  const t = el('table'), head = el('tr'), body = el('tbody')
  for (const label of headers) head.append(el('th', null, label))
  const thead = el('thead'); thead.append(head)
  for (const row of rows) { const tr = el('tr'); for (const v of row) tr.append(el('td', null, v)); body.append(tr) }
  t.append(thead, body); host.append(t)
}
export async function commerceAccountPanel(pane, api, tenantId, signal) {
  const host = pane.body ?? pane
  const r = await api.get(tenantId ? base + '/tenants/' + encodeURIComponent(tenantId) : '/commerce/account', { signal })
  if (signal?.aborted) return
  host.replaceChildren()
  const fields = ['计费方案', '当前月份', '月包可用', '永久余额可用', '已预留', '本月已扣月包', '本月已扣永久余额']
  const values = [r.plan ? r.plan.name + ' v' + r.plan.version : '按平台基础费率', r.month, blocks(r.package_available_milli), blocks(r.permanent_available_milli), blocks(r.reserved_milli),
    blocks(r.monthly_sources.package_used_milli), blocks(r.monthly_sources.permanent_used_milli)]
  editForm({ body: host, foot: el('div') }, { mode: 'view', fields: fields.map((label, i) => ({ label, key: String(i) })), values })
  if (tenantId && r.actions?.includes('read_statement')) {
    const open = detailPanel(host)
    host.prepend(button('查看账单明细', () => open('账单明细', detail =>
      commerceStatementPage(detail.body, api, AbortSignal.any([signal, detail.signal].filter(Boolean)), tenantId)), 'link'))
  }
  table(host, '月包记录', ['月份', '发放额度', '已用', '预留', '到期未用', '月费'], r.packages.map(v => [v.month, blocks(v.grant_milli), blocks(v.used_milli), blocks(v.reserved_milli), blocks(v.expired_milli), (v.fee_fen / 100).toFixed(2) + ' 元']))
  table(host, '模型月预算', ['模型', '预算', '已用', '预留'], r.model_budgets.map(v => [v.model_id, blocks(v.monthly_milli), blocks(v.used), blocks(v.reserved)]))
  table(host, '模型档位', ['模型', '档位', '输出倍率'], r.tiers.models.map(v => [v.model_id, tierNames[v.tier], v.display_multiplier == null ? '暂无费率' : v.display_multiplier + '×']))
  const statuses = { charged: '已扣费', awaiting_result: '等待结果', failed: '调用失败', pending_funds: '待补足余额' }
  table(host, '工具调用记录', ['发行', '类型', '调用编号', '费用', '状态', '时间'], r.tool_calls.map(v =>
    [v.release_id, v.source_kind === 'http_search' ? 'HTTP 搜索' : 'MCP', v.native_id, blocks(v.fee_milli), statuses[v.status], formatDateTime(v.called_at)]))
}
export function commerceAccountPage(host, api, signal) { return commerceAccountPanel(host, api, null, signal) }
