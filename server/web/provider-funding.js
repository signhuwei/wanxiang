import { button, editForm, el } from './panel.js'
import { createPager } from './pager.js'
import { formatDateTime } from './format.js'
import { hasAction, inputField, optionSelect } from './policy-controls.js'
import { formatMicro, formatRatio, parseMicro } from './routing-format.js'
import { balanceOverview, channelBalance } from './provider-balance.js'
import { procurementDefault } from './procurement-pricing.js'

const recordTypes = {
  recharge: { path: 'recharges', action: 'recharge', label: '渠道充值', entryLabel: '登记渠道充值' },
  balance_observation: { path: 'observations', action: 'record_balance', label: '余额核对', entryLabel: '核对渠道余额' },
  expense: { path: 'expenses', action: 'record_expense', label: '采购扣费', entryLabel: '登记渠道扣费' }
}
const recordSources = { manual: '人工登记', upstream: '上游核验', routing: '路由结算' }
const costStatus = { allocated: '已分摊', partial: '部分已分摊', uncosted: '未分摊' }

function amount(input, field, allowZero) {
  const parsed = parseMicro(input, field)
  const value = Number(parsed)
  if (parsed === null || !Number.isSafeInteger(value) || (!allowZero && value === 0)) {
    throw new Error(field + (allowZero ? '须在可登记范围内' : '须为正数且在可登记范围内'))
  }
  return value
}

function table(head, rows, label = '渠道资金流水') {
  const wrap = el('div', 'routing-table')
  const table = el('table')
  table.setAttribute('aria-label', label)
  const thead = el('thead'), titles = el('tr'), tbody = el('tbody')
  titles.append(...head.map(name => el('th', null, name)))
  thead.append(titles)
  for (const values of rows) {
    const row = el('tr')
    for (const value of values) {
      const cell = el('td')
      cell.append(value ?? '—')
      row.append(cell)
    }
    tbody.append(row)
  }
  table.append(thead, tbody)
  wrap.append(table)
  return wrap
}

function fundingFacts(host, entries) {
  const facts = el('dl', 'policy-facts')
  for (const [label, value] of entries) {
    const row = el('div')
    row.append(el('dt', null, label), el('dd', null, value ?? '—'))
    facts.append(row)
  }
  host.append(facts)
}

function rechargeBatch(pane, row, back) {
  const batch = row.recharge_batch
  pane.setTitle('渠道充值批次 / ' + batch.batch_id)
  pane.headActions.replaceChildren(button('返回渠道资金', back))
  pane.body.replaceChildren()
  pane.foot.replaceChildren()
  fundingFacts(pane.body, [
    ['充值流水', row.id], ['凭证', row.reference], ['备注', row.note], ['到账时间', formatDateTime(row.recorded_at)],
    ['实付人民币', formatMicro(batch.paid_cny_micro, 'CNY')], ['原币到账', formatMicro(batch.received_micro, row.currency)],
    ['实际充值汇率', '1 ' + row.currency + ' = ¥' + formatRatio(batch.rate_numerator, batch.rate_denominator)],
    ['剩余原币', formatMicro(batch.remaining_micro, row.currency)], ['剩余人民币成本', formatMicro(batch.remaining_cny_micro, 'CNY')]
  ])
}

async function expenseDetail(pane, api, base, row, signal, back) {
  const path = base + '/expenses/' + encodeURIComponent(row.id)
  pane.setTitle('采购扣费 / ' + row.id)
  pane.headActions.replaceChildren(button('返回渠道资金', back))
  pane.body.replaceChildren(el('p', 'muted', '正在读取扣费成本…'))
  pane.foot.replaceChildren()
  function paint(data, message) {
    if (signal.aborted || !pane.body.isConnected) return
    const { entry, allocations, route } = data
    const basis = entry.cost_basis ?? {}
    const received = entry.reconciliation
    const original = value => formatMicro(value, entry.currency)
    const yuan = value => formatMicro(value, 'CNY')
    pane.body.replaceChildren()
    pane.foot.replaceChildren()
    if (message) pane.body.append(el('p', 'notice', message))
    fundingFacts(pane.body, [
      ['凭证', entry.reference], ['扣费时间', formatDateTime(entry.recorded_at)],
      ['原币预估扣费', original(entry.amount_micro)], ['报价人民币估算', yuan(basis.quote_cny_micro)],
      ['充值批次成本', yuan(basis.cost_cny_micro)], ['分摊状态', costStatus[basis.status]],
      ['未分摊的原币金额', original(basis.unallocated_micro)],
      ...(route ? [['采购报价', route.quote_id + ' v' + route.quote_revision]] : []),
      ...(received ? [
        ['账单实际原币', original(received.actual_amount_micro)], ['账单实际人民币', yuan(received.actual_cny_micro)],
        ['原币差额（实际减预估）', original(received.actual_amount_micro - entry.amount_micro)],
        ...(received.actual_cny_micro != null && basis.status === 'allocated' && basis.cost_cny_micro != null
          ? [['人民币差额（实际减批次成本）', yuan(received.actual_cny_micro - basis.cost_cny_micro)]] : []),
        ['账单凭证', received.reference], ['核对备注', received.note], ['核对时间', formatDateTime(received.reconciled_at)]
      ] : [])
    ])
    if (allocations.length) {
      pane.body.append(el('h3', null, '充值批次分摊'), table(['批次', '充值流水', '阶段', '原币用量', '人民币成本'], allocations.map(slice =>
        [slice.batch_id, slice.recharge_id, slice.phase === 'adjustment' ? '核对补差' : '预估', original(slice.amount_micro), yuan(slice.cost_cny_micro)]), '采购扣费批次分摊'))
    }
    if (hasAction(entry, 'reconcile')) pane.foot.append(button('按供应商账单对账', () => edit(data), 'primary'))
  }
  function edit(data) {
    const currency = data.entry.currency
    editForm(pane, {
      mode: 'create', label: '确认账单对账',
      fields: [
        { key: 'actual', label: '账单实际扣费（' + currency + '）' },
        { key: 'cny', label: '账单实际人民币（元，可空）', hint: '账单未给出人民币金额时留空' },
        { key: 'reference', label: '供应商账单凭证' }, { key: 'note', label: '核对备注', type: 'textarea', wide: true }
      ],
      submit(values, options) {
        if (!values.reference?.trim() || !values.note?.trim()) throw new Error('请填写供应商账单凭证和核对备注')
        return api.post(path + '/reconcile', { actual_amount_micro: amount(values.actual, '账单实际扣费', true),
          actual_cny_micro: values.cny == null ? null : amount(values.cny, '账单实际人民币', true),
          reference: values.reference.trim(), note: values.note.trim() }, { ...options, signal })
      },
      done: result => paint(result, '已按供应商账单完成对账。')
    })
    pane.foot.prepend(button('取消核对', () => paint(data)))
  }
  try { paint(await api.get(path + '/cost', { signal })) }
  catch (e) { if (!signal.aborted) pane.body.replaceChildren(el('p', 'error-row', e.message)) }
}

function editMovement(pane, api, path, account, kind, signal, back, done) {
  const spec = recordTypes[kind]
  const observation = kind === 'balance_observation'
  const field = observation ? '核对余额' : kind === 'recharge' ? '充值金额' : '扣费金额'
  pane.setTitle(account.label + ' / ' + spec.entryLabel)
  pane.foot.replaceChildren()
  editForm(pane, {
    mode: 'create', label: '保存登记', values: { account: account.label, currency: account.currency ?? 'CNY' },
    fields: [
      { key: 'account', label: '渠道账户', readonly: true },
      { key: 'currency', label: '币种', readonly: Boolean(account.currency), hint: '使用三位原币代码' },
      { key: 'amount', label: field, hint: '按实际到账的原币金额输入，最多 6 位小数' },
      ...(kind === 'recharge' ? [{ key: 'paid_cny', label: '实际支付（人民币元）', hint: '填写与实际到账金额对应的人民币付款' }] : []),
      { key: 'reference', label: '账单或交易凭证' },
      { key: 'note', label: '备注', type: 'textarea', wide: true }
    ],
    submit(values, options) {
      const currency = String(values.currency ?? '').trim().toUpperCase()
      const reference = String(values.reference ?? '').trim()
      const note = String(values.note ?? '').trim()
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error('请填写三位币种代码')
      if (!reference) throw new Error('请填写账单或交易凭证')
      if (!note) throw new Error('请填写备注')
      const payload = { account_id: account.account_id, currency, reference, note }
      payload[observation ? 'balance_micro' : 'amount_micro'] = amount(values.amount, field, observation)
      if (kind === 'recharge' && values.paid_cny != null) payload.paid_cny_micro = amount(values.paid_cny, '实付人民币', false)
      return api.post(path + '/' + spec.path, payload, { ...options, signal })
    }, done: () => { if (!signal.aborted) done('已保存' + spec.label) }
  })
  pane.foot.prepend(button('取消登记', back))
}

const fundingPath = provider => '/platform/providers/' + encodeURIComponent(provider.id) + '/channel-ledger'

export async function fundingOverview(host, api, provider, signal, open) {
  const section = el('section', 'deployment-section')
  const facts = el('dl', 'policy-facts')
  host.append(section)
  section.append(el('h3', null, '渠道资金'), facts)
  try {
    const data = await api.get(fundingPath(provider), { params: { limit: 1 }, signal })
    if (signal.aborted || !section.isConnected) return
    if (!data.accounts?.length) facts.append(el('p', 'muted', '暂无渠道账户'))
    const wallets = new Set()
    for (const account of data.accounts ?? []) {
      if (wallets.has(account.funding_id)) continue
      wallets.add(account.funding_id)
      const row = el('div')
      const value = key => formatMicro(account[key], account.currency)
      row.append(el('dt', null, account.label), el('dd', null,
        '账面余额 ' + value('balance_micro') + ' · 累计充值 ' + value('credited_micro') + ' · 累计采购扣费 ' + value('spent_micro')))
      facts.append(row)
    }
    if (hasAction(data, 'read')) section.append(button('查看资金流水', open, 'link'))
  } catch (error) {
    if (!signal.aborted && section.isConnected) facts.append(el('p', 'muted', '资金摘要读取失败。' + error.message))
  }
}

export function channelFunding(pane, api, provider, signal, back, initial = {}) {
  const base = fundingPath(provider)
  pane.setTitle(provider.name + ' / 渠道资金')
  pane.headActions.replaceChildren(button('返回渠道', back))
  pane.foot.replaceChildren()
  const notice = el('p', 'notice', initial.message)
  notice.setAttribute('role', 'status')
  const accountsHost = el('div')
  const summary = el('dl', 'policy-facts')
  const balanceHost = el('section', 'deployment-section')
  const rowsHost = el('div')
  const navigation = el('div', 'card-pager')
  const prev = button('上一页流水', () => { if (pager.prev()) load() })
  const next = button('下一页流水', () => { if (pager.next()) load() })
  navigation.append(prev, next)
  pane.body.replaceChildren(notice, accountsHost, summary, balanceHost, el('h3', null, '渠道资金流水'), rowsHost, navigation)
  let pager = createPager(), accountId = initial.accountId, controller
  let balanceAccount, balanceController

  function pause() {
    controller?.abort()
    balanceController?.abort()
  }

  function openRecord(draw) {
    pause()
    const detail = new AbortController()
    const active = AbortSignal.any([signal, detail.signal])
    const resume = message => {
      detail.abort()
      channelFunding(pane, api, provider, signal, back, { accountId, message })
    }
    draw(active, resume)
  }

  function select(id) {
    if (id === accountId) return
    accountId = id
    pager = createPager()
    balanceController?.abort()
    balanceAccount = undefined
    balanceHost.replaceChildren()
    pane.foot.replaceChildren()
    load()
  }

  function draw(data) {
    const accounts = data.accounts ?? []
    const account = accounts.find(row => row.account_id === accountId)
    if (!accountId && accounts.length) { select(accounts[0].account_id); return }
    accountsHost.replaceChildren()
    pane.foot.replaceChildren()
    if (accounts.length) {
      const selector = optionSelect(accounts.map(row => [row.account_id, row.label]), accountId)
      selector.addEventListener('change', () => select(selector.value))
      accountsHost.append(inputField('渠道账户', selector))
    }
    summary.replaceChildren()
    if (account) {
      const money = key => formatMicro(account[key], account.currency)
      for (const [label, value] of [['账面余额', money('balance_micro')], ['最近台账核对余额', money('observed_balance_micro')],
        ['台账核对时间', account.observed_at ? formatDateTime(account.observed_at) : '—'],
        ['累计渠道充值', money('credited_micro')], ['累计采购扣费', money('spent_micro')]]) {
        const row = el('div')
        row.append(el('dt', null, label), el('dd', null, value))
        summary.append(row)
      }
      for (const [kind, spec] of Object.entries(recordTypes)) {
        if (!hasAction(data, spec.action) || (account.actions && !hasAction(account, spec.action))) continue
        const resume = message => channelFunding(pane, api, provider, signal, back, { accountId, message })
        pane.foot.append(button(spec.entryLabel, () => {
          pause()
          editMovement(pane, api, base, account, kind, signal, () => resume(), resume)
        }, 'primary'))
      }
      if (hasAction(account, 'read_procurement_default')) {
        pane.foot.append(button('渠道采购折扣', () => openRecord((active, resume) =>
          procurementDefault(pane, api, provider, account, active, resume))))
      }
    }
    if (account?.account_id !== balanceAccount) {
      balanceController?.abort()
      balanceHost.replaceChildren()
      balanceAccount = account?.account_id
      if (account) {
        balanceController = new AbortController()
        const selected = AbortSignal.any([signal, balanceController.signal])
        balanceOverview(balanceHost, api, provider, account, selected, () => {
          pause()
          channelBalance(pane, api, provider, account, signal, () => channelFunding(pane, api, provider, signal, back, { accountId }))
        })
      }
    }
    const items = data.items ?? []
    function inspect(row) {
      if (!row.recharge_batch && !hasAction(row, 'read_cost')) return '—'
      return button(row.recharge_batch ? '查看充值批次' : '查看扣费成本', () => openRecord((active, resume) => {
        if (row.recharge_batch) rechargeBatch(pane, row, resume)
        else expenseDetail(pane, api, base, row, active, resume)
      }), 'link')
    }
    rowsHost.replaceChildren(items.length ? table(['登记时间', '类型', '来源', '原币金额', '人民币实付／成本', '账户资金范围', '凭证', '备注', '操作'], items.map(row => [
      formatDateTime(row.recorded_at), recordTypes[row.kind]?.label ?? row.kind, recordSources[row.source] ?? '—', formatMicro(row.amount_micro, row.currency),
      row.recharge_batch ? formatMicro(row.recharge_batch.paid_cny_micro, 'CNY') :
        row.cost_basis ? formatMicro(row.reconciliation?.actual_cny_micro ?? row.cost_basis.cost_cny_micro, 'CNY') + (row.reconciliation ? ' · 已对账' : '') : '—',
      row.funding_id, row.reference || '—', row.note || '—', inspect(row)
    ])) : el('p', 'muted', accounts.length ? '暂无渠道资金记录' : '该 Provider 暂无渠道账户'))
  }

  async function load() {
    controller?.abort()
    const current = controller = new AbortController()
    const requestSignal = AbortSignal.any([current.signal, signal])
    prev.disabled = next.disabled = true
    rowsHost.replaceChildren(el('p', 'muted', '正在读取渠道资金…'))
    try {
      const data = await api.get(base, { params: { account_id: accountId, cursor: pager.cursor(), limit: 20 }, signal: requestSignal })
      if (requestSignal.aborted || !rowsHost.isConnected) return
      pager.applyResult(data.next_cursor ?? null)
      draw(data)
    } catch (error) {
      if (!requestSignal.aborted && rowsHost.isConnected) {
        rowsHost.replaceChildren(el('p', 'error-row', '渠道资金读取失败。' + error.message), button('重新读取', load))
      }
    } finally {
      if (controller === current) { prev.disabled = !pager.canPrev(); next.disabled = !pager.canNext() }
    }
  }
  load()
}
