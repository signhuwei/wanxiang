import { pagedChoice } from './cave-source.js'
import { formatDateTime, formatMilli, parseEraserMilli } from './format.js'
import { idempotencyKey } from './idempotency.js'
import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { inputField } from './policy-controls.js'

const base = '/lntn/self-requests'
const detailPath = id => base + '/' + encodeURIComponent(id)
const states = { draft: '待核对', confirmed: '已授权，待启动', bound: '已绑定，等待模型请求',
  running: '执行中', stopped: '已停止', completed: '已有答复' }

function targetPicker(host, api, signal, onChange, initialCave) {
  const caves = el('div'), devices = el('div'), directories = el('div'), binding = el('div')
  host.append(caves, devices, directories, binding)
  let deviceController, folderController
  function chooseCave(cave) {
    deviceController?.abort()
    onChange(null)
    devices.replaceChildren()
    directories.replaceChildren()
    binding.replaceChildren()
    if (!cave) return
    deviceController = new AbortController()
    const local = AbortSignal.any([signal, deviceController.signal])
    pagedChoice(devices, '执行 Edge', local,
      cursor => api.get('/lntn/directories', { params: { limit: 30, cursor }, signal: local }),
      d => d.actions.includes('browse') ? [d.device_id, [d.name, d.os, d.device_id, d.online ? '在线' : '离线'].join(' · ')] : null,
      device => {
        folderController?.abort()
        onChange(null)
        directories.replaceChildren()
        binding.replaceChildren()
        if (!device) return
        folderController = new AbortController()
        const current = AbortSignal.any([local, folderController.signal])
        const path = '/lntn/directories/' + encodeURIComponent(device.device_id)
        let release
        const releaseInfo = el('p', 'muted')
        directories.append(releaseInfo)
        pagedChoice(directories, '执行目录', current, async cursor => {
          const page = await api.get(path, { params: { cave_id: cave.id, snapshot_id: device.snapshot_id, cursor, limit: 30 }, signal: current })
          if (!current.aborted) {
            release = page.agent_release
            releaseInfo.textContent = release ? '受管 Codex ' + release.version + ' · 快照有效至 ' + formatDateTime(device.expires_at)
              : '这份快照没有可验证的 Codex 执行能力，请在目标 Edge 核对灵通签发、宿主版本后重新发布。'
          }
          return page
        }, item => item.actions?.includes('select') ? [item.relative_path, device.root_name + ' / ' + item.relative_path] : null,
        item => {
          binding.replaceChildren()
          if (!item || !release) { onChange(null); return }
          const target = { cave_id: cave.id, device_id: device.device_id, snapshot_id: device.snapshot_id,
            relative_path: item.relative_path, root_hash: item.root_hash, directory_id: item.directory_id,
            agent: release.agent, release_id: release.id, bind_if_missing: false }
          if (item.binding === 'needs_binding') {
            const allow = el('input')
            allow.type = 'checkbox'
            binding.append(inputField('同意在目标目录加入此洞天', allow, true),
              el('p', 'muted', '目标 Edge 启动时会核实目录，并在需要时写入 .lntn 绑定。'))
            allow.onchange = () => onChange({ ...target, bind_if_missing: allow.checked })
          }
          onChange(target)
        })
      })
  }
  if (initialCave) {
    caves.append(el('p', null, '洞天 · ' + initialCave.title + ' · ' + initialCave.id))
    chooseCave(initialCave)
  } else pagedChoice(caves, '目标洞天', signal,
    cursor => api.get('/caves', { params: { cursor, limit: 30 }, signal }),
    cave => cave.actions.includes('bind_workspace') ? [cave.id, cave.title + ' · ' + cave.id] : null, chooseCave)
  host.append(el('p', 'muted', '目录来自本人在目标 Edge 运行 onex lntn directories publish <目录> 发布的快照。'))
}

function requestForm(pane, api, signal, draft, initialCave, saved) {
  const fields = el('div', 'form-grid'), location = el('section'), notice = el('p', 'notice error')
  notice.setAttribute('role', 'alert')
  const title = el('input'), description = el('textarea'), budget = el('input')
  title.maxLength = 160
  description.maxLength = 4096
  budget.inputMode = 'decimal'
  if (draft) {
    title.value = draft.title
    description.value = draft.description
    budget.value = formatMilli(draft.budget_milli)
  }
  fields.append(inputField('任务标题', title, true), inputField('交给 Agent 的任务说明', description, true),
    inputField('本次预算（粒橡皮）', budget, true))
  let target = null, picking = !draft
  let bindingConsent = draft?.bind_if_missing
  function pick() {
    picking = true
    location.replaceChildren()
    targetPicker(location, api, signal, value => { target = value }, initialCave)
  }
  if (draft) {
    location.append(el('p', null, '当前目标 · ' + draft.device_id + ' · ' + draft.relative_path))
    if (draft.target.binding === 'needs_binding') {
      const consent = el('input')
      consent.type = 'checkbox'
      consent.checked = bindingConsent
      consent.onchange = () => { bindingConsent = consent.checked }
      location.append(inputField('同意在目标目录加入此洞天', consent, true))
    }
    location.append(button('重新选择执行位置', pick, 'link'))
  } else pick()
  pane.body.replaceChildren(notice, fields, location)
  pane.headActions.replaceChildren()
  let previous, key, busy = false
  const save = button('保存待确认请求', async () => {
    if (busy) return
    const amount = parseEraserMilli(budget.value)
    if (!title.value.trim() || !amount || (picking && !target)) {
      notice.textContent = '请填写标题和正数预算，并选好执行位置。'
      return
    }
    const body = { title: title.value, description: description.value, budget_milli: amount,
      ...(picking ? target : {bind_if_missing:bindingConsent}) }
    const fingerprint = JSON.stringify(body)
    if (previous !== fingerprint) { key = idempotencyKey(); previous = fingerprint }
    busy = true
    save.disabled = true
    try {
      const result = draft ? await api.request(detailPath(draft.id), { method: 'PATCH', body: { ...body, revision: draft.revision }, signal })
        : await api.post(base, body, { signal, idempotencyKey: key })
      if (!signal.aborted) saved(result)
    } catch (error) {
      if (!signal.aborted) {
        notice.textContent = error.status === 409 ? '请求或目标已变化，请重新载入请求或选择最新目录。' : error.message
        if (draft && error.status === 409) pane.headActions.replaceChildren(button('重新载入请求', () => saved(draft), 'link'))
      }
    } finally { busy = false; save.disabled = false }
  }, 'primary')
  pane.foot.replaceChildren(save)
}

function review(pane, api, signal, row, edit, refresh) {
  pane.setTitle(row.title)
  const notice = el('p', 'notice'), target = row.target
  notice.setAttribute('role', 'status')
  if (row.status === 'draft' && !row.actions.includes('confirm')) {
    notice.textContent = target.binding === 'needs_binding' && !row.bind_if_missing
      ? '此目录需要加入洞天。可在「修改请求」中同意绑定，或改选目录。'
      : '请在「修改请求」中核对最新洞天材料、Agent 资格和目录快照，再确认。'
  }
  if (row.status === 'confirmed' && !row.actions.includes('launch')) {
    notice.textContent = '原授权的目标或材料已变化。可停止此授权，重新核对最新位置与材料。'
  }
  pane.body.replaceChildren(notice, el('p', 'kv', states[row.status] + ' · 修订 ' + row.revision))
  pane.foot.replaceChildren()
  pane.headActions.replaceChildren(button('刷新请求', refresh, 'link'))
  const data = el('dl', 'kv')
  const line = (label, value) => data.append(el('dt', null, label), el('dd', null, value))
  line('执行 Edge', [target.device_name, row.device_id].filter(Boolean).join(' · '))
  line('目标洞天', row.cave_id)
  line('执行目录', [target.root_name, row.relative_path].filter(Boolean).join(' / '))
  line('目录绑定', target.binding === 'bound' ? '已加入洞天' : row.bind_if_missing ? '同意目标 Edge 核实后加入' : '待确认加入')
  line('执行 Agent', '受管 Codex ' + target.agent_release.version)
  line('本次预算', formatMilli(row.budget_milli) + ' 粒橡皮')
  if (row.delegation_id) {
    line('已用', formatMilli(row.used_milli ?? 0) + ' 粒橡皮')
    line('待核销', formatMilli(row.reserved_milli ?? 0) + ' 粒橡皮')
  }
  const identifiers = el('details', 'section')
  identifiers.append(el('summary', null, '核对发布回执与制品摘要'), el('p', 'issue-content', '目录发布回执 · ' + target.snapshot_id),
    el('p', 'issue-content', '目录对象 · ' + target.directory_id), el('p', 'issue-content', 'Codex SHA-256 · ' + target.agent_release.sha256))
  pane.body.append(data, identifiers, el('h3', null, '交给 Agent 的任务说明'), el('p', 'issue-content', row.description || '（仅标题）'))
  const cave = row.cave_context
  if (cave) {
    const rules = el('ul')
    for (const instruction of cave.rules.instructions) rules.append(el('li', null, instruction))
    pane.body.append(el('h3', null, '随任务提供的洞天规约'), el('p', null, cave.rules.purpose), rules)
    if (cave.excerpt) pane.body.append(el('h3', null, '随任务提供的摘录'), el('p', 'issue-content', cave.excerpt))
  }
  const path = detailPath(row.id)
  let busy = false
  function command(action, label) {
    if (!row.actions.includes(action)) return
    const key = idempotencyKey()
    const run = button(label, async () => {
      if (busy) return
      busy = true
      run.disabled = true
      try {
        await api.post(path + '/' + action, { revision: row.revision }, { signal, idempotencyKey: key })
        if (!signal.aborted) { pane.changed(); refresh() }
      } catch (error) {
        if (!signal.aborted) notice.textContent = error.status === 409 ? '请求、材料或目标已经变化，请刷新并重新核对。' : error.message
      } finally { busy = false; run.disabled = false }
    }, action === 'confirm' ? 'primary' : '')
    pane.foot.append(run)
  }
  if (row.actions.includes('edit')) pane.foot.append(button('修改请求', edit))
  command('confirm', '确认此版并授权')
  command('stop', '停止授权')
  if (row.actions.includes('launch')) pane.body.append(el('p', null, '在所选 Edge 的目标目录运行'), el('code', null, 'onex run codex --delegation ' + row.delegation_id))
  if (row.actions.includes('read_result')) {
    const read = button('读取最终答复', async () => {
      read.disabled = true
      try {
        const result = await api.get(path + '/result', { signal })
        if (!signal.aborted) read.replaceWith(el('p', 'issue-content', result.content))
      } catch (error) { if (!signal.aborted) notice.textContent = error.message }
      finally { read.disabled = false }
    })
    pane.foot.append(read)
  }
}

export function selfRequestPage(host, api, signal, params) {
  let list
  const caveId = params.get('cave')
  const open = detailPanel(host, () => list, { live: true })
  function entry(item) {
    open(item?.title || '派给我的 Agent', async pane => {
      const local = AbortSignal.any([signal, pane.signal])
      const row = item && await api.get(detailPath(item.id), { signal: local })
      if (local.aborted) return
      function saved(next) {
        pane.changed()
        list.setSelected(next.id)
        list.reloadInBackground()
        entry(next)
      }
      async function edit() {
        const cave = caveId ? await api.get('/caves/' + encodeURIComponent(caveId), { signal: local }) : null
        if (!local.aborted) requestForm(pane, api, local, row, cave, saved)
      }
      if (!row) await edit()
      else review(pane, api, local, row, () => edit().catch(error => {
        if (!local.aborted) pane.body.prepend(el('p', 'notice error', error.message))
      }), () => entry(row))
    })
  }
  list = createLedger(host, {
    title: '派给我的 Agent', signal, searchable: false, emptyText: '暂无本人 Agent 执行请求',
    columns: [{ key: 'title', title: '标题' }, { key: 'agent', title: 'Agent' },
      { key: 'status', title: '状态', render: row => states[row.status] || row.status }, { key: 'revision', title: '修订' }],
    fetchPage: ({ cursor, limit, signal }) => api.get(base, { params: { cursor, limit, cave_id: caveId }, signal }),
    onOpen: entry, onCreate: () => entry(null), createAction: 'create', createLabel: '新建执行请求'
  })
  host.querySelector('.toolbar').append(button('刷新请求列表', () => list.reload()),
    button('返回任务', () => { location.hash = caveId ? '#/tenant/work?view=caves&tasks=' + encodeURIComponent(caveId) : '#/tenant/work' }))
}
