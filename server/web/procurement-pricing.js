import { createLedger } from './ledger.js'
import { button, detailPanel, editForm, el } from './panel.js'
import { formatDateTime } from './format.js'
import { formatMicro, formatMultiplier, isoInput, parseMicro, RATE_FIELDS } from './routing-format.js'
import { hasAction } from './policy-controls.js'

const enc = encodeURIComponent
const microText = value => value == null ? '' : formatMicro(value, null, 0).trim()
const ratioText = value => Number.isSafeInteger(value) ? formatMultiplier(value).slice(0, -1) : ''
const range = (row) => formatDateTime(row.valid_from) + ' 至 ' + (row.valid_until ? formatDateTime(row.valid_until) : '不限')

function currency(value) {
  const code = String(value ?? '').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('请输入三位币种代码')
  return code
}

function ratio(value, field) {
  const parsed = parseMicro(value, field)
  const ppm = Number(parsed)
  if (parsed === null || !Number.isSafeInteger(ppm) || ppm < 0) throw new Error('请填写有效的' + field)
  return ppm
}

function safeLink(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:') {
      const link = el('a', null, url.href)
      link.href = url.href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      return link
    }
  } catch {}
  return raw ?? '—'
}

function facts(host, values) {
  const box = el('dl', 'policy-facts')
  for (const [label, value] of values) {
    const row = el('div'), detail = el('dd')
    detail.append(value ?? '—')
    row.append(el('dt', null, label), detail)
    box.append(row)
  }
  host.append(box)
}

export function officialPricesTab(host, api, model, signal) {
  const path = '/platform/models/' + enc(model.id) + '/official-prices'
  let ledger, head = null
  const open = detailPanel(host, () => ledger)
  function display(pane, price) {
    pane.setTitle('官方标价 v' + price.revision)
    pane.body.replaceChildren()
    pane.foot.replaceChildren()
    facts(pane.body, [
      ['官方型号', price.model_reference], ['原厂出处', safeLink(price.source_url)], ['定价页', safeLink(price.pricing_url)],
      ['币种', price.currency], ['有效期', range(price)],
      ...RATE_FIELDS.map(([dim, label]) => [label + '／百万 Token', price.prices[dim] == null ? '未公布' : formatMicro(price.prices[dim], price.currency)])
    ])
  }
  function create(pane) {
    const base = head
    const current = base.applicable
    const active = AbortSignal.any([signal, pane.signal])
    editForm(pane, {
      mode: 'create', label: '发布官方标价',
      values: { model_reference: current?.model_reference ?? model.display_name, source_url: current?.source_url,
        pricing_url: current?.pricing_url, currency: current?.currency ?? 'CNY', valid_from: new Date().toISOString(),
        ...Object.fromEntries(RATE_FIELDS.map(([dim]) => [dim, microText(current?.prices?.[dim])])) },
      fields: [
        { key: 'model_reference', label: '官方型号' }, { key: 'source_url', label: '原厂出处 URL' },
        { key: 'pricing_url', label: '官方定价 URL' }, { key: 'currency', label: '标价币种' },
        { key: 'valid_from', label: '生效时间（UTC）' }, { key: 'valid_until', label: '失效时间（UTC，可空）' },
        ...RATE_FIELDS.map(([dim, label]) => ({ key: dim, label: label + '标价／百万 Token', hint: '留空表示未公布，0 表示官方零价' }))
      ],
      submit: (v, opts) => api.post(path, {
        expected_revision: base.head_revision, model_identity_revision: base.model_identity_revision,
        model_reference: v.model_reference, source_url: v.source_url, pricing_url: v.pricing_url, currency: currency(v.currency),
        prices: Object.fromEntries(RATE_FIELDS.map(([dim,label]) => [dim, parseMicro(v[dim], label + '标价')])),
        valid_from: isoInput(v.valid_from, '生效时间'), ...(v.valid_until && { valid_until: isoInput(v.valid_until, '失效时间') })
      }, { ...opts, signal: active }),
      done: price => { if (!active.aborted) display(pane, price) }
    })
  }
  ledger = createLedger(host, {
    title: '官方标价', signal, searchable: false, rowKey: 'revision', createAction: 'publish_official_price',
    createLabel: '发布官方标价', emptyText: '尚无官方标价记录',
    columns: [
      { title: '版本', render: row => 'v' + row.revision + (head?.applicable?.revision === row.revision ? ' · 当前适用' : '') },
      { key: 'model_reference', title: '官方型号' }, { key: 'currency', title: '币种' }, { title: '有效期', render: range },
      ...RATE_FIELDS.map(([dim,label]) => ({ title: label + '／百万 Token', render: row => row.prices[dim] == null ? '未公布' : formatMicro(row.prices[dim], row.currency) }))
    ],
    fetchPage: async ({ cursor, limit, signal }) => {
      const page = await api.get(path, { params: { cursor, limit }, signal })
      head = page
      return page
    },
    onOpen: row => open('官方标价 v' + row.revision, async pane => {
      const active = AbortSignal.any([signal, pane.signal])
      const price = await api.get(path + '/' + row.revision, { signal: active })
      if (!active.aborted) display(pane, price)
    }),
    onCreate: () => open('发布官方标价', create)
  })
}

export async function procurementDefault(pane, api, provider, account, signal, back) {
  const path = '/platform/providers/' + enc(provider.id) + '/accounts/' + enc(account.account_id) + '/procurement-default'
  pane.setTitle(account.label + ' / 账户采购倍率')
  pane.headActions.replaceChildren(button('返回渠道资金', back))
  pane.foot.replaceChildren()
  pane.body.replaceChildren(el('p', 'muted', '正在读取采购倍率…'))
  try {
    const current = await api.get(path, { signal })
    if (signal.aborted) return
    const values = { currency: current.currency, ...Object.fromEntries(RATE_FIELDS.map(([dim]) =>
      [dim, ratioText(current.multiplier_ppm?.[dim] ?? current.multiplier_ppm)])) }
    const fields = [
      { key: 'currency', label: '采购币种', hint: '留空沿用官方标价币种', nullText: '沿用官方标价币种' },
      ...RATE_FIELDS.map(([dim,label]) => ({ key: dim, label: label + '采购倍率', placeholder: '如 0.8' }))
    ]
    function paint(edit) {
      editForm(pane, { fields, values, mode: edit ? 'edit' : 'view', label: '保存采购倍率',
        submit: (v, opts) => api.put(path, { expected_revision: current.revision, currency: v.currency?.trim() ? currency(v.currency) : null,
          multiplier_ppm: Object.fromEntries(RATE_FIELDS.map(([dim,label]) => [dim, ratio(v[dim], label + '采购倍率')])) }, { ...opts, signal }),
        done: () => { if (!signal.aborted) back('已保存账户采购倍率') }
      })
      if (!edit && hasAction(current, 'update_procurement_default')) pane.foot.append(button('编辑账户采购倍率', () => paint(true), 'primary'))
      if (edit) pane.foot.prepend(button('取消', () => paint(false)))
    }
    paint(false)
  } catch (e) {
    if (!signal.aborted) pane.body.replaceChildren(el('p', 'error-row', e.message))
  }
}

export async function procurementOverride(pane, api, deployment, signal, back) {
  const path = '/platform/deployments/' + enc(deployment.id) + '/procurement-override'
  pane.body.replaceChildren(el('p', 'muted', '正在读取采购覆盖…'))
  pane.foot.replaceChildren()
  try {
    const current = await api.get(path, { signal })
    if (signal.aborted) return
    const kinds = [{ value: 'default', label: '继承账户默认' }, { value: 'ratio', label: '覆盖倍率' }, { value: 'absolute', label: '固定原币单价' }]
    const fields = [], values = {}
    for (const [dim, label] of RATE_FIELDS) {
      const override = current.overrides?.[dim]
      fields.push({ key: dim + '_kind', label: label + '覆盖方式', type: 'select', allowEmpty: false, options: kinds },
        { key: dim + '_amount', label: label + '覆盖数值', hint: '固定单价的单位为原币／百万 Token' },
        { key: dim + '_currency', label: label + '固定价币种' })
      values[dim + '_kind'] = override?.kind ?? 'default'
      values[dim + '_amount'] = override?.kind === 'ratio' ? ratioText(override.ratio_ppm) : microText(override?.rate_micro)
      values[dim + '_currency'] = override?.currency
    }
    function paint(edit) {
      editForm(pane, { fields, values, mode: edit ? 'edit' : 'view', label: '保存型号采购覆盖',
        submit: (v, opts) => {
          const overrides = {}
          for (const [dim,label] of RATE_FIELDS) {
            const kind = v[dim + '_kind'], value = v[dim + '_amount']
            overrides[dim] = null
            if (kind === 'ratio') overrides[dim] = { kind, ratio_ppm: ratio(value, label + '采购倍率') }
            if (kind === 'absolute') {
              const rate_micro = parseMicro(value, label + '固定采购单价')
              if (rate_micro === null) throw new Error('请填写' + label + '固定采购单价')
              overrides[dim] = { kind, currency: currency(v[dim + '_currency']), rate_micro }
            }
          }
          return api.put(path, { expected_revision: current.revision, deployment_revision: current.deployment_revision, overrides }, { ...opts, signal })
        }, done: () => { if (!signal.aborted) back() }
      })
      pane.foot.prepend(button(edit ? '取消' : '返回报价', edit ? () => paint(false) : back))
      if (!edit && hasAction(current, 'update_procurement_override')) pane.foot.append(button('编辑型号采购覆盖', () => paint(true), 'primary'))
    }
    paint(false)
  } catch (e) {
    if (!signal.aborted) pane.body.replaceChildren(el('p', 'error-row', e.message))
    pane.foot.append(button('返回报价', back))
  }
}
