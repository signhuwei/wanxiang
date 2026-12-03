import { createLedger } from './ledger.js'
import { button, detailPanel, editForm, el } from './panel.js'
import { formatDateTime } from './format.js'
import { formatMicro, formatPricePercent, isoInput, parseMicro, parsePricePercent, pricingReason, RATE_FIELDS, unitPriceText } from './routing-format.js'
import { hasAction } from './policy-controls.js'

const enc = encodeURIComponent
const microText = value => value == null ? '' : formatMicro(value, null, 0).trim()
const percentInput = value => Number.isSafeInteger(value) ? formatPricePercent(value).slice(0, -1) : ''
const range = (row) => formatDateTime(row.valid_from) + ' 至 ' + (row.valid_until ? formatDateTime(row.valid_until) : '不限')

function currency(value) {
  const code = String(value ?? '').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('请输入三位币种代码')
  return code
}

function accountMultiplier(config, dimension) {
  const value = config?.multiplier_ppm
  return typeof value === 'number' ? value : value?.[dimension]
}

function uniformMultiplier(config) {
  const factor = accountMultiplier(config, 'input')
  return Number.isSafeInteger(factor) && RATE_FIELDS.every(([dim]) => accountMultiplier(config, dim) === factor) ? factor : null
}

export function purchaseRatioSummary(config) {
  if (!config) return '—'
  const factor = uniformMultiplier(config)
  return factor === null
    ? RATE_FIELDS.map(([dim,label]) => label + ' ' + formatPricePercent(accountMultiplier(config, dim))).join(' · ')
    : '统一采购价比例 ' + formatPricePercent(factor)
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

function ruleText(rule) {
  if (rule?.source === 'absolute') return formatMicro(rule.rate_micro, rule.currency) + '／百万 Token'
  return formatPricePercent(rule?.multiplier_ppm)
}

function effectivePurchaseRatio(row) {
  const factor = row.purchase_rules?.input?.multiplier_ppm
  if (Number.isSafeInteger(factor) && RATE_FIELDS.every(([dim]) => row.purchase_rules[dim]?.multiplier_ppm === factor)) {
    return formatPricePercent(factor)
  }
  return RATE_FIELDS.map(([dim,label]) => label + ' ' + ruleText(row.purchase_rules?.[dim])).join(' · ')
}

const purchaseSource = { absolute: '型号固定单价', model_ratio: '型号覆盖比例', channel_default: '渠道默认', unavailable: '待配置' }
const deploymentMatch = { exact: '精确匹配', missing: '暂无精确匹配的部署', ambiguous: '多个部署符合名称，待确认' }

function quoteStatus(row) {
  if (row.quote) return 'v' + row.quote.quote_revision
  return row.quote_reason ? pricingReason(row.quote_reason) : '—'
}

export function modelChannelPricingTab(host, api, model, signal) {
  const path = '/platform/models/' + enc(model.id) + '/channel-pricing'
  let ledger
  const open = detailPanel(host, () => ledger)
  ledger = createLedger(host, {
    title: '关联渠道采购折扣', signal, searchable: false, emptyText: '该签约型号尚未关联采购渠道',
    columns: [
      { key: 'provider_name', title: '供应渠道' }, { key: 'association', title: '关联来源' },
      { title: '渠道默认采购折扣', render: row => purchaseRatioSummary(row.account_default) },
      { title: '型号有效采购配置', render: effectivePurchaseRatio },
      { title: '当前生效报价', render: quoteStatus }
    ],
    async fetchPage({ signal }) {
      const data = await api.get(path, { signal })
      const access = hasAction(data, 'read') ? ['read'] : []
      const rows = (data.pool ?? []).map(row => ({ ...row, id: 'pool:' + row.deployment_id, actions: access,
        association: '模型池 v' + data.pool_revision + ' · 优先级 ' + row.priority }))
      if (data.legacy) rows.unshift({ ...data.legacy, id: 'legacy', actions: access, association: '直接关联' })
      return { items: rows, total: rows.length, next_cursor: null }
    },
    onOpen: row => open(row.provider_name ?? row.provider_id, pane => {
      const rules = row.purchase_rules
      const quote = row.quote
      facts(pane.body, [
        ['关联来源', row.association], ['渠道账户', row.account_id], ['渠道默认采购折扣', purchaseRatioSummary(row.account_default)],
        ['渠道原始型号', row.raw_model],
        ['部署匹配', deploymentMatch[row.deployment_match]], ['部署', row.deployment_id ? row.deployment_id + ' v' + row.deployment_revision : '—'],
        ['型号覆盖修订', row.deployment_override && row.deployment_override.override_deployment_revision === row.deployment_revision
          ? 'v' + row.deployment_override.revision : '—'],
        ['当前生效报价', quoteStatus(row)]
      ])
      const items = new Map((quote?.items ?? []).map(item => [item.dimension, item]))
      const table = el('table')
      table.setAttribute('aria-label', '型号各维度采购配置')
      table.createTHead().insertRow().append(...['计价维度', '配置来源', '采购价比例或固定价', '当前报价'].map(label => el('th', null, label)))
      const body = table.createTBody()
      for (const [dim, label] of RATE_FIELDS) {
        const rule = rules?.[dim]
        body.insertRow().append(...[label, purchaseSource[rule?.source] ?? '—', ruleText(rule),
          quote ? unitPriceText(items.get(dim), quote.currency) : '—'].map(value => el('td', null, value)))
      }
      const wrap = el('div', 'routing-table')
      wrap.append(table)
      pane.body.append(wrap)
    })
  })
}

export async function procurementDefault(pane, api, provider, account, signal, back, backLabel = '返回渠道资金') {
  const path = '/platform/providers/' + enc(provider.id) + '/accounts/' + enc(account.account_id) + '/procurement-default'
  pane.setTitle((account.label ?? account.name) + ' / 渠道采购折扣')
  pane.headActions.replaceChildren(button(backLabel, () => back()))
  pane.foot.replaceChildren()
  pane.body.replaceChildren(el('p', 'muted', '正在读取采购折扣…'))
  try {
    const current = await api.get(path, { signal })
    if (signal.aborted) return
    const factor = uniformMultiplier(current)
    const values = { currency: current.currency, mode: factor === null ? 'dimensions' : 'uniform',
      unified: percentInput(factor), ...Object.fromEntries(RATE_FIELDS.map(([dim]) => [dim, percentInput(accountMultiplier(current, dim))])) }
    const currencyField = { key: 'currency', label: '采购币种', hint: '留空沿用官方标价币种', nullText: '沿用官方标价币种' }
    const dimensionFields = RATE_FIELDS.map(([key,label]) => ({ key, label: label + '采购价比例（%）', placeholder: '如 7.51' }))
    const fields = [currencyField,
      { key: 'mode', label: '采购价配置方式', type: 'select', allowEmpty: false,
        options: [{ value: 'uniform', label: '输入、输出、缓存读写统一' }, { value: 'dimensions', label: '各维度分别设置' }] },
      { key: 'unified', label: '统一采购价比例（%）', placeholder: '如 7.51', hint: '7.51% 表示采购单价为官方标价的 7.51%' },
      ...dimensionFields
    ]
    function paint(edit) {
      if (!edit) {
        pane.body.replaceChildren()
        pane.foot.replaceChildren()
        facts(pane.body, [['渠道默认采购折扣', purchaseRatioSummary(current)], ['采购币种', current.currency ?? currencyField.nullText]])
        if (hasAction(current, 'update_procurement_default')) pane.foot.append(button('编辑渠道采购折扣', () => paint(true), 'primary'))
        return
      }
      editForm(pane, { fields, values, label: '保存渠道采购折扣',
        submit: (v, opts) => api.put(path, { expected_revision: current.revision, currency: v.currency?.trim() ? currency(v.currency) : null,
          multiplier_ppm: v.mode === 'uniform' ? parsePricePercent(v.unified, '统一采购价比例') :
            Object.fromEntries(dimensionFields.map(({ key, label }) => [key, parsePricePercent(v[key], label)])) }, { ...opts, signal }),
        done: () => { if (!signal.aborted) back('已保存渠道采购折扣') }
      })
      const field = key => pane.body.querySelector('[data-field="' + key + '"]')
      const mode = field('mode')
      function showMode() {
        const uniform = mode.value === 'uniform'
        field('unified').closest('.field').hidden = !uniform
        for (const { key } of dimensionFields) field(key).closest('.field').hidden = uniform
      }
      mode.addEventListener('change', showMode)
      showMode()
      pane.foot.prepend(button('取消', () => paint(false)))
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
    const kinds = [{ value: 'default', label: '继承渠道默认' }, { value: 'ratio', label: '覆盖采购价比例' }, { value: 'absolute', label: '固定原币单价' }]
    const fields = [], values = {}
    for (const [dim, label] of RATE_FIELDS) {
      const override = current.overrides?.[dim]
      fields.push({ key: dim + '_kind', label: label + '覆盖方式', type: 'select', allowEmpty: false, options: kinds },
        { key: dim + '_ratio', label: label + '覆盖采购价比例（%）', placeholder: '如 7.51' },
        { key: dim + '_amount', label: label + '固定采购单价（原币／百万 Token）' },
        { key: dim + '_currency', label: label + '固定价币种' })
      values[dim + '_kind'] = override?.kind ?? 'default'
      values[dim + '_ratio'] = percentInput(override?.ratio_ppm)
      values[dim + '_amount'] = microText(override?.rate_micro)
      values[dim + '_currency'] = override?.currency
    }
    function paint(edit) {
      editForm(pane, { fields, values, mode: edit ? 'edit' : 'view', label: '保存型号采购覆盖',
        submit: (v, opts) => {
          const overrides = {}
          for (const [dim,label] of RATE_FIELDS) {
            const kind = v[dim + '_kind'], value = v[dim + '_amount']
            overrides[dim] = null
            if (kind === 'ratio') overrides[dim] = { kind, ratio_ppm: parsePricePercent(v[dim + '_ratio'], label + '采购价比例') }
            if (kind === 'absolute') {
              const rate_micro = parseMicro(value, label + '固定采购单价')
              if (rate_micro === null) throw new Error('请填写' + label + '固定采购单价')
              overrides[dim] = { kind, currency: currency(v[dim + '_currency']), rate_micro }
            }
          }
          return api.put(path, { expected_revision: current.revision, deployment_revision: current.deployment_revision, overrides }, { ...opts, signal })
        }, done: () => { if (!signal.aborted) back() }
      })
      for (const [dim] of RATE_FIELDS) {
        const field = suffix => pane.body.querySelector('[data-field="' + dim + '_' + suffix + '"]')
        const kind = field('kind')
        function showKind() {
          const selected = edit ? kind.value : values[dim + '_kind']
          field('ratio').closest('.field').hidden = selected !== 'ratio'
          field('amount').closest('.field').hidden = selected !== 'absolute'
          field('currency').closest('.field').hidden = selected !== 'absolute'
        }
        if (edit) kind.addEventListener('change', showKind)
        else if (values[dim + '_kind'] === 'ratio') field('ratio').textContent += '%'
        showKind()
      }
      pane.foot.prepend(button(edit ? '取消' : '返回报价', edit ? () => paint(false) : back))
      if (!edit && hasAction(current, 'update_procurement_override')) pane.foot.append(button('编辑型号采购覆盖', () => paint(true), 'primary'))
    }
    paint(false)
  } catch (e) {
    if (!signal.aborted) pane.body.replaceChildren(el('p', 'error-row', e.message))
    pane.foot.append(button('返回报价', back))
  }
}
