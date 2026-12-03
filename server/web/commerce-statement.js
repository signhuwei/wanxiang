import { kinds } from './billing.js'
import { formatDateTime, formatMilli } from './format.js'
import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { inputField, mountTabs } from './policy-controls.js'
import { formatMicro, RATE_FIELDS, rateBlocks } from './routing-format.js'

const states = { settled: '已结算', pending: '待结算', unverified: '待核验' }
const repricingStates = { recomputed: '已重算', estimated: '估算', pending: '待核验' }
const repricingReasons = {
  incomplete_usage: 'Token 用量记录不完整', missing_model: '缺少可识别的模型', missing_price: '缺少重算所需的费率',
  provider_unknown: '无法确认供应商', highest_known_rates: '供应商未记录，逐维采用最高已知销售费率',
  cache_write_duration_assumed: '缓存写入时长缺失，按重算假设估算',
  pricing_overflow: '重算金额超出可登记范围'
}
const cacheHours = { '1h': 1, '12h': 12 }
const erasers = value => Number.isSafeInteger(value) ? formatMilli(value) : '—'
const change = value => (Number.isSafeInteger(value) && value > 0 ? '+' : '') + erasers(value)
const timestamp = value => value ? formatDateTime(value) : '—'
const units = value => Number.isSafeInteger(value) ? value.toLocaleString('zh-CN') : '—'

function facts(host, rows) {
  const list = el('dl', 'policy-facts')
  for (const [title, value] of rows) {
    const row = el('div')
    const detail = el('dd')
    detail.append(value ?? '—')
    row.append(el('dt', null, title), detail)
    list.append(row)
  }
  host.append(list)
}

function usageTable(host, title, headings, rows) {
  const table = el('table')
  table.setAttribute('aria-label', title)
  const head = table.createTHead().insertRow()
  head.append(...headings.map(label => el('th', null, label)))
  const items = table.createTBody()
  for (const values of rows) items.insertRow().append(...values.map(value => el('td', null, value)))
  const scroll = el('div', 'routing-table')
  scroll.append(table)
  host.append(el('h3', null, title), scroll)
}

function dimensionCost(tokens, rate) {
  if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isSafeInteger(rate) || rate < 0) return '—'
  const cost = BigInt(tokens) * BigInt(rate)
  const denominator = 1000000000n
  const fraction = (cost % denominator).toString().padStart(9, '0').replace(/0+$/, '')
  return (cost / denominator).toString() + (fraction ? '.' + fraction : '')
}

function repricingSummary(result) {
  if (!result) return '—'
  const status = repricingStates[result.status] ?? '待核验'
  return Number.isSafeInteger(result.recomputed_milli) ? status + ' · ' + erasers(result.recomputed_milli) + ' 粒' : status
}

function pricingLink(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) {
      const link = el('a', null, '查看官方定价')
      link.href = url.href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      return link
    }
  } catch {}
  return null
}

function repricingDetail(body, row, price = row.repricing) {
  const basis = price.sale_basis
  const cacheDuration = cacheHours[basis?.cache_write_duration]
  const pricing = pricingLink(basis?.pricing_url)
  body.append(el('h3', null, '历史重算'), el('p', 'muted', '重算金额供对账使用。'))
  facts(body, [
    ['重算批次', price.batch_id + ' · v' + price.batch_revision], ['重算状态', repricingStates[price.status]],
    ...(price.reason_code ? [['依据或缺项', repricingReasons[price.reason_code] ?? price.reason_code]] : []),
    ['原账本扣款（粒）', erasers(price.original_charged_milli)], ['重算金额（粒）', erasers(price.recomputed_milli)],
    ['差额（重算减原扣款，粒）', change(price.delta_milli)],
    ...(basis ? [
      ['定价依据', basis.pricing === 'highest_known' ? '最高已知销售费率' : '官方锚价'],
      ...(basis.anchor_revision != null ? [['官方锚价版本', 'v' + basis.anchor_revision]] : []),
      ...(basis.fx_revision != null ? [['汇率版本', 'v' + basis.fx_revision]] : []),
      ...(basis.model_reference ? [['官方型号', basis.model_reference]] : []),
      ...(pricing ? [['官方来源', pricing]] : []),
      ...(basis.context_tier === 'long' ? [['上下文档位', '长上下文价格']] : []),
      ...(cacheDuration ? [['缓存写计价假设', '按 ' + cacheDuration + ' 小时缓存写入费率重算']] : []),
      ...(basis.basis_note ? [['依据说明', basis.basis_note]] : [])
    ] : [])
  ])
  usageTable(body, 'Token 与重算费率', ['计价维度', 'Token 数', '重算费率（粒／百万 Token）', '维度金额（粒，未取整）'],
    RATE_FIELDS.map(([key, label]) => {
      const tokens = row[key + '_tokens']
      const rate = price.rates?.[key + '_milli_per_mtok']
      return [label, units(tokens), rateBlocks(rate), dimensionCost(tokens, rate)]
    }))
  if (price.rates) body.append(el('p', 'muted', '四项金额相加后，每次请求向上取整至 0.001 粒。'))
}

function usageDetail(pane, row, platform) {
  const body = pane.body
  facts(body, [
    ['请求 ID', row.request_id], ['模型', row.model ?? row.model_id], ['成员', row.user_id], ['使用时间', timestamp(row.at)],
    ['结算状态', states[row.settlement_status]], ['结算时间', timestamp(row.settled_at)], ['结算流水', row.settlement_id],
    ['租约 ID', row.lease_id], ['合约版本', row.platform_revision == null ? '—' : 'v' + row.platform_revision], ['冻结费率版本', row.rate_version_id],
    ['用量费用（粒）', erasers(row.cost_milli)], ['实际扣款（粒）', erasers(row.charged_milli)],
    ['取整方式', row.rounding === 'ceil_milli_per_request' ? '每次请求向上取整至 0.001 粒' : row.rounding]
  ])
  usageTable(body, 'Token 与冻结费率', ['计价维度', 'Token 数', '冻结售价（粒／百万 Token）'], RATE_FIELDS.map(([key, label]) =>
    [label, units(row[key + '_tokens']), rateBlocks(row.rates?.[key + '_milli_per_mtok'])]))
  if (row.repricing) repricingDetail(body, row)
  if (platform && row.procurement) {
    const purchase = row.procurement
    body.append(el('h3', null, '关联渠道采购扣费'))
    facts(body, [
      ['渠道扣费流水', purchase.expense_id], ['渠道账户', purchase.account_id], ['采购报价', purchase.quote_id + ' v' + purchase.quote_revision],
      ['预估原币金额', formatMicro(purchase.amount_micro, purchase.currency)], ['报价人民币估算', formatMicro(purchase.amount_cny_micro, 'CNY')],
      ['账单实际原币', formatMicro(purchase.actual_amount_micro, purchase.currency)],
      ['账单实际人民币', formatMicro(purchase.actual_cny_micro, 'CNY')], ['供应商凭证', purchase.supplier_reference],
      ['核对时间', timestamp(purchase.reconciled_at)]
    ])
  }
}

function ledgerDetail(pane, row) {
  facts(pane.body, [
    ['流水号', row.id], ['发生时间', timestamp(row.at)], ['类型', kinds[row.kind] ?? row.kind],
    ['金额（粒）', erasers(row.amount_milli)], ['业务参考', row.request_ref], ['租约 ID', row.lease_id],
    ['成员', row.user_id], ['备注', row.note]
  ])
}

function statementLedger(host, api, endpoint, kind, signal, platform) {
  const filters = el('div', 'form-grid')
  const notice = el('p', 'notice')
  const start = el('input'), end = el('input')
  start.type = end.type = 'date'
  let dates = {}, ledger
  const refresh = button('查询账单', () => {
    if (start.value && end.value && start.value > end.value) {
      notice.textContent = '结束日期须在开始日期之后。'
      notice.className = 'notice error'
      return
    }
    dates = { from: start.value, to: end.value }
    notice.textContent = ''
    ledger.refresh()
  })
  notice.setAttribute('role', 'status')
  filters.append(inputField('开始日期', start), inputField('结束日期', end))
  host.append(filters, refresh, notice)
  const list = el('div')
  host.append(list)
  const open = detailPanel(list, () => ledger)
  const usage = kind === 'usage'
  const at = { title: '时间', render: row => timestamp(row.at) }
  ledger = createLedger(list, { title: usage ? '模型用量账单' : '账本流水', signal,
    searchLabel: usage ? '按请求 ID 或模型查询' : '按流水号、类型或业务参考查询',
    filters: usage ? [{ key: 'repricing_status', label: '重算状态', options: [
      ['', '全部重算状态'], ...Object.entries(repricingStates), ['none', '未纳入重算']
    ].map(([value, label]) => ({ value, label })) }] : [],
    emptyText: '所选期间暂无记录',
    columns: usage ? [at, { title: '模型', render: row => row.model ?? row.model_id }, { key: 'request_id', title: '请求 ID' },
      { title: '结算状态', render: row => states[row.settlement_status] ?? '—' },
      { title: '用量费用（粒）', render: row => erasers(row.cost_milli) },
      { title: '实际扣款（粒）', render: row => erasers(row.charged_milli) },
      { title: '历史重算', render: row => repricingSummary(row.repricing) }] :
      [at, { title: '类型', render: row => kinds[row.kind] ?? row.kind }, { title: '金额（粒）', render: row => erasers(row.amount_milli) },
        { key: 'request_ref', title: '业务参考' }],
    fetchPage: ({ q, filters, cursor, limit, signal }) => api.get(endpoint, { params: { kind, ...dates, ...filters, q, cursor, limit }, signal }),
    onOpen: row => open(usage ? '模型用量 / ' + row.request_id : '账本流水 / ' + row.id,
      pane => usage ? usageDetail(pane, row, platform) : ledgerDetail(pane, row))
  })
}

function repricingBatchLedger(host, api, endpoint, signal) {
  let batches
  const open = detailPanel(host, () => batches)
  const path = endpoint + '/repricing'
  batches = createLedger(host, {
    title: '历史重算批次', signal, searchLabel: '按批次编号或说明查询', emptyText: '暂无历史重算批次',
    columns: [
      { key: 'id', title: '批次编号' }, { title: '版本', render: batch => 'v' + batch.revision },
      { key: 'through', title: '截止时点（UTC，含）' }, { title: '用量记录数', render: batch => units(batch.usage_count) },
      { title: '已重算或估算', render: batch => units(batch.repriced_count) }, { title: '待核验', render: batch => units(batch.pending_count) },
      { title: '重算金额（粒）', render: batch => erasers(batch.repriced_milli) }
    ],
    fetchPage: ({ q, cursor, limit, signal }) => api.get(path, { params: { q, cursor, limit }, signal }),
    onOpen: batch => open('重算批次 / ' + batch.id, pane => {
      const active = AbortSignal.any([signal, pane.signal])
      facts(pane.body, [
        ['版本', 'v' + batch.revision], ['截止时点（UTC，含）', batch.through], ['发布时间', timestamp(batch.published_at)], ['批次说明', batch.reason],
        ['用量记录数', units(batch.usage_count)], ['已重算', units(batch.by_status?.recomputed)],
        ['估算', units(batch.by_status?.estimated)], ['待核验', units(batch.pending_count)],
        ['可归属原扣款记录数', units(batch.old_attributable_rows)], ['可归属原账本扣款（粒）', erasers(batch.old_attributable_milli)],
        ['重算总额（粒）', erasers(batch.repriced_milli)], ['有前后可比金额的记录数', units(batch.delta_comparable_rows)],
        ['可比记录差额（粒）', change(batch.delta_comparable_milli)]
      ])
      const reasons = Object.entries(batch.pending_reasons ?? {})
      if (reasons.length) usageTable(pane.body, '待核验原因', ['原因', '记录数'], reasons.map(([reason, count]) =>
        [repricingReasons[reason] ?? reason, units(count)]))
      const host = el('section')
      pane.body.append(host)
      let requests
      const openRequest = detailPanel(host, () => requests)
      requests = createLedger(host, {
        title: '批次用量明细', signal: active, searchLabel: '按请求 ID 或模型查询', emptyText: '所选批次无匹配用量',
        columns: [
          { key: 'request_id', title: '请求 ID' }, { key: 'model_id', title: '模型' },
          { title: '用量时间', render: row => timestamp(row.at) }, { title: '前序扣款（粒）', render: row => erasers(row.original_charged_milli) },
          { title: '重算结果', render: repricingSummary }, { title: '差额（粒）', render: row => change(row.delta_milli) }
        ],
        fetchPage: ({ q, cursor, limit, signal }) => api.get(path + '/' + encodeURIComponent(batch.id), { params: { q, cursor, limit }, signal }),
        onOpen: row => openRequest('重算请求 / ' + row.request_id, request =>
          repricingDetail(request.body, row, { ...row, batch_id: batch.id, batch_revision: batch.revision }))
      })
    })
  })
}

export function commerceStatementPage(host, api, signal, tenantId) {
  const platform = tenantId != null
  const endpoint = platform ? '/platform/commerce/tenants/' + encodeURIComponent(tenantId) + '/statement' : '/commerce/statement'
  mountTabs(host, [
    ['usage', '模型用量', (area, local) => statementLedger(area, api, endpoint, 'usage', local, platform)],
    ['ledger', '账本流水', (area, local) => statementLedger(area, api, endpoint, 'ledger', local, platform)],
    ...(platform ? [['repricing', '历史重算批次', (area, local) => repricingBatchLedger(area, api, endpoint, local)]] : [])
  ], signal)
}
