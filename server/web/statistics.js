import { el, button } from './panel.js'
import { agentLabel, AGENT_OPTIONS, formatMilli } from './format.js'

const columns = [['active_people', '活跃人数'], ['sessions', '新会话'], ['events', '会话事件'], ['turns', '对话轮数'], ['requests', '模型请求'],
  ['input_tokens', '输入 token'], ['output_tokens', '输出 token'], ['cached_tokens', '缓存 token'],
  ['cost_milli', '橡皮（粒）'], ['pending_usage', '待结算笔数']]
const modelColumns = [['active_people', '活跃人数'], ['requests', '模型请求'], ['input_tokens', '输入 Token'], ['output_tokens', '输出 Token'],
  ['cache_read_tokens', '缓存读 Token'], ['cache_write_tokens', '缓存写 Token'], ['cost_milli', '原用量记录费用（粒）'], ['pending_usage', '待核对请求']]
const repricingColumns = [['repriced_requests', '重算覆盖请求'], ['recomputed_milli', '历史重算金额（粒）']]
const snapshotTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })
const number = new Intl.NumberFormat('zh-CN')
function metric(key, value) {
  if (value == null) return '—'
  return key.endsWith('_milli') ? formatMilli(value) : number.format(value)
}

function modelName(row) {
  const display = row.model || row.model_id || '未归属模型'
  if (!row.model_id || row.model_id === display) return display
  const name = document.createDocumentFragment()
  name.append(el('span', 'row-title', display), el('span', 'muted', ' · ' + row.model_id))
  return name
}

function table(label, dimension, rows, format, metrics = columns, empty = '此区间暂无活动') {
  const section = el('section', 'statistics-table')
  section.append(el('h2', null, label))
  if (!rows.length) {
    section.append(el('p', 'muted', empty))
    return section
  }
  const container = el('div', 'statistics-scroll')
  const grid = el('table')
  grid.setAttribute('aria-label', label)
  const head = el('thead'), header = el('tr')
  for (const title of [dimension, ...metrics.map(column => column[1])]) {
    const cell = el('th', null, title)
    cell.scope = 'col'
    header.append(cell)
  }
  head.append(header)
  const body = el('tbody')
  for (const record of rows) {
    const row = el('tr')
    const name = el('th')
    name.append(format(record))
    name.scope = 'row'
    row.append(name, ...metrics.map(([key]) => el('td', null, metric(key, record[key]))))
    body.append(row)
  }
  grid.append(head, body)
  container.append(grid)
  section.append(container)
  return section
}

export function statisticsPage(host, api, signal, userId) {
  host.classList.add('page')
  host.append(el('h1', null, userId ? '个人统计' : '监察统计'))
  if (userId) {
    const overview = el('a', 'link', '返回统计总览')
    overview.href = '#/tenant/statistics'
    host.append(overview)
  }
  const form = el('form', 'statistics-filters')
  function input(label) {
    const field = el('label', null, label), control = el('input')
    control.type = 'date'
    field.append(control)
    form.append(field)
    return control
  }
  const from = input('开始日期'), to = input('结束日期')
  const agentLabelField = el('label', null, 'Agent'), agent = el('select')
  agent.setAttribute('aria-label', 'Agent')
  for (const item of [{ value: '', label: '全部 Agent' }, ...AGENT_OPTIONS, { value: 'unknown', label: '未归属' }]) {
    const option = el('option', null, item.label)
    option.value = item.value
    agent.append(option)
  }
  agentLabelField.append(agent)
  const submit = el('button', 'primary', '查询')
  submit.type = 'submit'
  const exportButton = button('导出 Parquet', download)
  exportButton.type = 'button'
  exportButton.hidden = true
  form.append(agentLabelField, submit, exportButton)
  const status = el('p', 'muted')
  status.setAttribute('role', 'status')
  const content = el('div', 'statistics-content')
  host.append(form, status, content)
  let selected
  const filters = () => ({ from: from.value, to: to.value, agent: agent.value, user_id: userId })
  form.addEventListener('submit', event => { event.preventDefault(); void load() })
  async function load() {
    submit.disabled = exportButton.disabled = true
    status.textContent = '正在读取统计…'
    try {
      const data = await api.get('/observe/statistics', { params: filters(), signal })
      if (signal.aborted) return
      from.value = data.from
      to.value = data.to
      selected = { from: data.from, to: data.to, agent: data.agent, user_id: userId }
      exportButton.hidden = !data.actions?.includes('export_parquet')
      const totals = el('dl', 'statistics-totals')
      for (const [key, label] of columns) {
        const item = el('div')
        item.append(el('dt', null, label), el('dd', null, metric(key, data.totals[key])))
        totals.append(item)
      }
      status.textContent = '北京时间 · 数据截至 ' + snapshotTime.format(new Date(data.as_of))
      const models = data.models ?? []
      const fields = models.some(row => Object.hasOwn(row, 'repriced_requests') || Object.hasOwn(row, 'recomputed_milli'))
        ? [...modelColumns, ...repricingColumns] : modelColumns
      content.replaceChildren(totals, table('按模型统计', '模型', models, modelName, fields, '此区间暂无模型用量'),
        table('每日统计', '日期', data.daily, row => row.day),
        table('按 Agent 统计', 'Agent', data.agents, row => row.agent === 'unknown' ? '未归属' : agentLabel(row.agent)))
    } catch(error) {
      if (!signal.aborted) status.textContent = error.message
    } finally { submit.disabled = exportButton.disabled = false }
  }
  async function download() {
    if (!selected) return
    const original = selected
    exportButton.disabled = true
    try {
      const blob = await api.download('/observe/statistics/parquet', { params: original, signal })
      if (signal.aborted) return
      const url = URL.createObjectURL(blob)
      const link = el('a')
      link.href = url
      link.download = `OneX-statistics-${original.from}-${original.to}.parquet`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch(error) {
      if (!signal.aborted) status.textContent = error.message
    } finally { exportButton.disabled = false }
  }
  void load()
}
