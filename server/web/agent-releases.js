import { createLedger } from './ledger.js'
import { button, detailPanel, editForm, el } from './panel.js'
import { AGENT_LABELS, formatBytes } from './format.js'
import { idempotencyKey } from './idempotency.js'

const path = '/platform/agent-releases'
const agentLabel = agent => AGENT_LABELS[agent] ?? agent
const cacheText = cached => cached ? '已校验并缓存' : '待缓存'
const systems = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const platformName = record => (systems[record.os] ?? record.os) + ' / ' + record.arch
const searchKeys = new Map(Object.entries({ ...AGENT_LABELS, ...systems }).map(([key, label]) => [label.toLowerCase(), key]))
const searchQuery = text => searchKeys.get(text.toLowerCase()) ?? text
function stateText(record) {
  if (record.qualification_required) return '待原生运行验证'
  if (record.status === 'active') return '已启用'
  return record.actions.includes('activate') ? '可启用' : '未启用'
}
const options = values => values.map(value => ({ value, label: value }))
const select = (key, label, values) => ({ key, label, type: 'select', allowEmpty: false, options: options(values) })
const source = { key: 'url', label: '厂商源地址（供 Server 拉取）', placeholder: 'https://…' }
const fields = [
  { ...select('agent', 'Agent', Object.keys(AGENT_LABELS)), options: Object.entries(AGENT_LABELS).map(([value,label]) => ({ value, label })) }, { key: 'version', label: '版本' },
  select('os', '系统', ['darwin','win32','linux']), select('arch', '架构', ['arm64','x64']), source,
  { key: 'sha256', label: 'SHA-256', wide: true }, { key: 'size', label: '原始大小（字节）', type: 'number' },
]

async function releasePanel(pane, api, row, agent, changed) {
  let record = row
  const detail = () => path + '/' + encodeURIComponent(record.id)
  const notice = el('div', 'notice')
  notice.setAttribute('role', 'status')
  const notify = (message, failure = false) => {
    notice.textContent = message
    notice.className = failure ? 'notice error' : 'notice'
  }
  let busy = false
  const update = async (operation, message) => {
    if (busy) return
    busy = true
    const actions = [...pane.foot.querySelectorAll('button'), ...pane.headActions.querySelectorAll('button')]
    for (const action of actions) action.disabled = true
    try {
      const result = await operation()
      changed()
      if (!pane.body.isConnected) return
      record = await api.get(detail(), { signal: pane.signal })
      const restoreFocus = pane.body.contains(document.activeElement) || actions.includes(document.activeElement)
      notify(typeof message === 'function' ? message(result) : message)
      render()
      if (restoreFocus || document.activeElement === document.body) {
        const next = pane.headActions.querySelector('button') ?? pane.foot.querySelector('button')
        next?.focus({ preventScroll: true })
      }
    } catch (error) {
      if (error.status === 409 && pane.body.isConnected) {
        try {
          record = await api.get(detail(), { signal: pane.signal })
          render()
          changed()
        } catch { /* The operation error is still actionable if the refresh fails. */ }
      }
      notify(error?.detail?.reason === 'source_unavailable' ? '厂商地址无法拉取，可以改用手动上传' : error.message, true)
    } finally {
      busy = false
      for (const action of actions) action.disabled = false
    }
  }
  async function previewPush(push) {
    push.disabled = true
    try {
      const preview = await api.get(detail() + '/push-preview', { signal: pane.signal })
      if (!pane.body.isConnected || !push.isConnected) return
      pane.headActions.replaceChildren()
      editForm(pane, { mode: 'view', values: {
        release: agentLabel(record.agent) + ' ' + record.version, platform: platformName(record),
        tenants: preview.eligible_tenants, members: preview.eligible_members,
      }, fields: [
        { key: 'release', label: '推送版本' }, { key: 'platform', label: '适用平台' },
        { key: 'tenants', label: '符合条件的租户' }, { key: 'members', label: '符合条件的成员' },
      ] })
      pane.body.append(el('p', null, '推送后，已获此 Agent 和目标平台授权的成员可在兼容的 Edge 上更新。'), notice)
      notify('')
      const key = idempotencyKey()
      const confirm = button('确认推送', () => update(() => api.post(detail() + '/push',
        { revision: preview.revision }, { idempotencyKey: key }), result =>
        '已推送，' + result.affected_tenants + ' 个租户中的 ' + result.affected_members + ' 名成员新获本版本。'), 'primary')
      const cancel = button('返回版本详情', () => { notify(''); render(); pane.headActions.querySelector('button')?.focus() })
      pane.foot.append(cancel, confirm)
      cancel.focus({ preventScroll: true })
    } catch (error) { if (!pane.signal.aborted) notify(error.message, true) }
    finally { push.disabled = false }
  }
  function render() {
    const runtime = record.runtime
    pane.headActions.replaceChildren()
    editForm(pane, { mode: 'view', values: { ...record, size: formatBytes(record.size),
      status_text: stateText(record),
      cache_text: cacheText(record.artifact_cached),
      runtime_status: cacheText(runtime?.artifact_cached),
      runtime_size: formatBytes(runtime?.size),
      runtime_sha256: runtime?.sha256 }, fields: [
      ...fields, { key: 'status_text', label: '发行状态' }, { key: 'cache_text', label: 'Server 制品' },
      ...(runtime ? [
        { key: 'runtime_status', label: 'Code 引擎缓存' }, { key: 'runtime_size', label: 'Code 引擎大小' },
        { key: 'runtime_sha256', label: 'Code 引擎 SHA-256', wide: true },
      ] : []),
    ] })
    if (record.status === 'disabled') {
      const pending = []
      if (!record.artifact_cached) pending.push('上传或拉取制品并通过校验')
      if (runtime && !runtime.artifact_cached) pending.push('上传并校验 Code 引擎')
      if (record.qualification_required) pending.push('完成该平台和构建的原生运行验收')
      if (pending.length) pane.body.append(el('p', 'muted', '启用前还需' + pending.join('、') + '。'))
    }
    pane.body.append(notice)
    if (record.actions.includes('upload_artifact')) {
      const label = el('label', 'field wide', record.part_bytes ? '原厂完整安装包' : '原始可执行文件或它的 .gz')
      const input = el('input')
      input.type = 'file'
      const upload = button('上传并校验', () => {
        const file = input.files?.[0]
        if (!file) { notify('请选择制品文件', true); return }
        notify('正在上传并校验…')
        return update(async () => {
          const endpoint = detail() + '/artifact'
          if (!record.part_bytes) return api.putBinary(endpoint, file, {
            contentType: file.name.endsWith('.gz') ? 'application/gzip' : 'application/octet-stream',
          })
          if (file.size !== record.size) throw new Error('安装包大小与登记值不符')
          const count = Math.ceil(file.size / record.part_bytes)
          for (let part = 0; part < count; part++) {
            notify(`正在上传第 ${part + 1} / ${count} 段…`)
            const result = await api.putBinary(endpoint, file.slice(part * record.part_bytes, (part + 1) * record.part_bytes),
              { params: { part, revision: record.revision } })
            if (result.artifact_cached) return
          }
          throw new Error('Server 尚未完成整包校验')
        }, 'Server 缓存已就绪')
      })
      label.append(input)
      pane.body.append(label)
      pane.foot.append(upload)
    }
    if (runtime && record.actions.includes('upload_runtime')) {
      const label = el('label', 'field wide', '原厂 Code 引擎（.tar.zst）')
      const input = el('input')
      input.type = 'file'
      input.accept = '.zst'
      const upload = button('上传 Code 引擎', () => {
        const file = input.files?.[0]
        if (!file) { notify('请选择 Code 引擎制品', true); return }
        if (file.size !== runtime.size) { notify('Code 引擎大小与发行要求不符', true); return }
        notify('正在上传并校验 Code 引擎…')
        return update(async () => {
          const result = await api.putBinary(detail() + '/runtime', file, { params: { revision: record.revision } })
          if (!result?.artifact_cached) throw new Error('Server 尚未完成 Code 引擎校验')
        }, 'Code 引擎已校验并缓存')
      })
      label.append(input)
      pane.body.append(label)
      pane.foot.append(upload)
    }
    if (record.actions.includes('pull_artifact')) {
      const pull = button('从官方源拉取', () => {
        notify('正在从官方源拉取…')
        return update(() => api.post(detail() + '/pull', {}), 'Server 缓存已就绪')
      })
      pane.foot.append(pull)
    }
    if (record.actions.includes('push')) {
      const pilot = el('p', 'muted')
      const contracts = el('a', null, '平台合约')
      contracts.href = '#/platform/contracts'
      pilot.append('分批试用时，先在租户的组配置或个人配置中固定对照组的旧版，再到', contracts, '为目标租户签发新版。')
      pane.body.append(pilot)
      const push = button('推送更新', () => previewPush(push), 'primary')
      pane.headActions.append(push)
      pane.body.append(el('p', 'muted', '已启用的版本可按租户、分组或成员配发。推送更新可一次分发给符合条件的成员。'))
    }
    for (const [action, status, label] of [['activate','active','启用'], ['disable','disabled','停用']]) {
      if (!record.actions.includes(action)) continue
      const control = button(label, () => update(() => api.post(detail(), {
        status, revision: record.revision,
      }, { idempotencyKey: idempotencyKey() }), '发行状态已更新'), action === 'activate' ? 'primary' : '')
      if (action === 'activate') pane.headActions.append(control)
      else pane.foot.append(control)
    }
    if (record.actions.includes('update')) pane.foot.append(button('编辑来源', () => {
      pane.headActions.replaceChildren()
      editForm(pane, { mode: 'edit', fields: [source], values: record,
        submit: (value, opts) => api.post(detail(), { ...value, revision: record.revision }, opts),
        done: saved => { record = saved; changed(); notify('来源已保存'); render() } })
    }))
  }
  if (row) {
    record = await api.get(detail(), { signal: pane.signal })
    if (pane.body.isConnected) render()
    return
  }
  editForm(pane, { mode: 'create', fields: fields.map(f => agent && f.key === 'agent' ? { ...f, readonly: true } : f),
    values: { agent: agent ?? 'claude-code', os:'darwin', arch:'arm64' },
    submit: (value, opts) => api.post(path, { ...value, status: 'disabled' }, opts),
    done: saved => { record = saved; changed(); pane.setTitle(agentLabel(record.agent) + ' ' + record.version); render() } })
}

export function agentReleasesPage(host, api, signal) {
  host.classList.add('agent-release-page')
  const openFamily = detailPanel(host, () => families, { live: true })
  function showRelease(open, row, agent, changed) {
    open(row ? agentLabel(row.agent) + ' ' + row.version : '登记 Agent 发行',
      pane => releasePanel(pane, api, row, agent, changed))
  }
  function showFamily(family) {
    openFamily(agentLabel(family.agent), pane => {
      pane.body.classList.add('child-ledger')
      const open = detailPanel(pane.body, () => versions, { live: true })
      const changed = () => { versions.reloadInBackground(); families.reloadInBackground() }
      const versions = createLedger(pane.body, {
        title: '各平台版本', signal: AbortSignal.any([signal, pane.signal]), searchLabel: '查询版本、系统或架构',
        columns: [
          { key: 'version', title: '版本' }, { title: '系统 / 架构', render: platformName },
          { title: 'Server 制品', render: row => row.runtime && !row.runtime.artifact_cached
            ? cacheText(row.artifact_cached) + ' · 引擎待缓存' : cacheText(row.artifact_cached) },
          { title: '发行状态', render: stateText },
        ],
        createLabel: '登记新版本', createAction: 'create_agent_release',
        onCreate: () => showRelease(open, null, family.agent, changed),
        openLabel: '管理版本', onOpen: row => showRelease(open, row, family.agent, changed),
        fetchPage: ({ q, limit, cursor, signal }) => api.get(path, { params: { agent: family.agent, q: searchQuery(q), limit, cursor }, signal }),
      })
    })
  }
  const families = createLedger(host, {
    title: 'Agent 制品', createLabel: '登记发行', createAction: 'create_agent_release',
    onCreate: () => showRelease(openFamily, null, null, () => families.reloadInBackground()),
    onOpen: showFamily, openLabel: '查看版本', signal, searchLabel: '查询 Agent、版本或系统',
    columns: [
      { title: 'Agent 品类', render: row => agentLabel(row.agent) },
      { title: '发行数', key: 'release_count' }, { title: '已启用', key: 'active_count' },
    ],
    fetchPage: ({ q, limit, cursor, signal }) => api.get('/platform/agent-families', { params: { q: searchQuery(q), limit, cursor }, signal }),
  })
}
