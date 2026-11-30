import { kinds } from './billing.js'
import { formatDateTime, formatMilli } from './format.js'
import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { inputField, mountTabs } from './policy-controls.js'
import { formatMicro, RATE_FIELDS, rateBlocks } from './routing-format.js'

const states = { settled: '已结算', pending: '待结算', unverified: '待核验' }
const erasers = value => Number.isSafeInteger(value) ? formatMilli(value) : '—'
const timestamp = value => value ? formatDateTime(value) : '—'
const units = value => Number.isSafeInteger(value) ? value.toLocaleString('zh-CN') : '—'

function facts(host, rows) {
  const list = el('dl', 'policy-facts')
  for (const [title, value] of rows) {
    const row = el('div')
    row.append(el('dt', null, title), el('dd', null, value ?? '—'))
    list.append(row)
  }
  host.append(list)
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
  const title = el('h3', null, 'Token 与冻结费率')
  const table = el('table')
  table.setAttribute('aria-label', title.textContent)
  const head = table.createTHead().insertRow()
  for (const label of ['计价维度', 'Token 数', '冻结售价（粒／百万 Token）']) head.append(el('th', null, label))
  const items = table.createTBody()
  for (const [key, label] of RATE_FIELDS) {
    items.insertRow().append(el('td', null, label), el('td', null, units(row[key + '_tokens'])),
      el('td', null, rateBlocks(row.rates?.[key + '_milli_per_mtok'])))
  }
  body.append(title, table)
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
    emptyText: '所选期间暂无记录',
    columns: usage ? [at, { title: '模型', render: row => row.model ?? row.model_id }, { key: 'request_id', title: '请求 ID' },
      { title: '结算状态', render: row => states[row.settlement_status] ?? '—' },
      { title: '用量费用（粒）', render: row => erasers(row.cost_milli) },
      { title: '实际扣款（粒）', render: row => erasers(row.charged_milli) }] :
      [at, { title: '类型', render: row => kinds[row.kind] ?? row.kind }, { title: '金额（粒）', render: row => erasers(row.amount_milli) },
        { key: 'request_ref', title: '业务参考' }],
    fetchPage: ({ q, cursor, limit, signal }) => api.get(endpoint, { params: { kind, ...dates, q, cursor, limit }, signal }),
    onOpen: row => open(usage ? '模型用量 / ' + row.request_id : '账本流水 / ' + row.id,
      pane => usage ? usageDetail(pane, row, platform) : ledgerDetail(pane, row))
  })
}

export function commerceStatementPage(host, api, signal, tenantId) {
  const platform = tenantId != null
  const endpoint = platform ? '/platform/commerce/tenants/' + encodeURIComponent(tenantId) + '/statement' : '/commerce/statement'
  mountTabs(host, [
    ['usage', '模型用量', (area, local) => statementLedger(area, api, endpoint, 'usage', local, platform)],
    ['ledger', '账本流水', (area, local) => statementLedger(area, api, endpoint, 'ledger', local, platform)]
  ], signal)
}
