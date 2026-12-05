import { showTaskDelegations } from './task-delegations.js'
import { draftEditor } from './lntn-drafts.js'
import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { inputField } from './policy-controls.js'
import { formatDateTime } from './format.js'
import { idempotencyKey } from './idempotency.js'

const base = '/member-tasks'
const states = { assigned: '待接单', working: '进行中', submitted: '待签收', accepted: '已签收' }

// Keep the operation key for a network retry, including when the first response was lost.
function writeTask(api, signal) {
  let previous, key
  return (path, body) => {
    const fingerprint = JSON.stringify([path, body])
    if (previous !== fingerprint) {
      previous = fingerprint
      key = idempotencyKey()
    }
    return api.post(path, body, { signal, idempotencyKey: key })
  }
}

function input(tag, name, limit) {
  const node = el(tag)
  node.name = name
  node.maxLength = limit
  return node
}

export function recipientPicker(host, api, signal, { caveId, label = '接收人', dispatch = false, selected } = {}) {
  const search = el('input')
  search.type = 'search'
  const select = el('select')
  select.name = 'assignee_id'
  select.required = true
  const message = el('div', 'muted')
  message.setAttribute('role', 'status')
  const more = button('更多成员', () => load(true), 'link')
  host.append(inputField('查找成员', search, true), inputField(label, select, true), message, more)
  let controller, timer, cursor
  function reset(initial = false) {
    clearTimeout(timer)
    controller?.abort()
    cursor = null
    search.setAttribute('aria-busy', 'true')
    select.replaceChildren(new Option('请选择接收人', ''))
    if (initial && selected) select.add(new Option(selected, selected, true, true))
    select.disabled = true
    message.textContent = '正在查找成员…'
    more.hidden = true
  }
  async function load(append = false) {
    controller?.abort()
    controller = new AbortController()
    const local = AbortSignal.any([signal, controller.signal])
    more.disabled = true
    search.setAttribute('aria-busy', 'true')
    try {
      const page = await api.get(base + '/recipients', {
        params: { cave_id: caveId, purpose:dispatch ? 'dispatch' : null, q: search.value.trim(), cursor: append ? cursor : null, limit: 30 }, signal: local
      })
      if (local.aborted) return
      for (const member of page.items) {
        const eligible = !dispatch || member.actions.includes('receive_task')
        const option = new Option(member.name + ' · ' + member.id + (eligible ? '' : '（未获灵通接单资格）'), member.id)
        option.disabled = !eligible
        const existing = [...select.options].find(o => o.value === member.id)
        if (existing) { existing.text = option.text; existing.disabled = !eligible }
        else select.add(option)
      }
      cursor = page.next_cursor
      select.disabled = select.options.length === 1
      message.textContent = select.disabled ? '没有符合条件的成员' : ''
      more.hidden = !cursor
      more.textContent = '更多成员'
    } catch (error) {
      if (local.aborted) return
      message.textContent = error.message
      more.textContent = '重试查找'
      more.hidden = false
    } finally {
      if (!local.aborted) {
        search.removeAttribute('aria-busy')
        more.disabled = false
      }
    }
  }
  reset(true)
  void load()
  search.addEventListener('input', () => {
    reset()
    timer = setTimeout(load, 250)
  })
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  return select
}

const maxBundleBytes = 4 * 1024 * 1024

async function bundlePayload(file) {
  if (!file) return {}
  if (file.size < 1 || file.size > maxBundleBytes) throw new Error('请选择不超过 4 MiB 的 Git bundle')
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('无法读取所选文件'))
    reader.readAsDataURL(file)
  })
  return { bundle_base64: data.slice(data.indexOf(',') + 1) }
}

function bundleDownload(task, delivery, api, signal, verified, notice) {
  const download = button('下载 Git bundle', async () => {
    download.disabled = true
    try {
      const path = base + '/' + encodeURIComponent(task.id) + '/deliveries/' + delivery.version + '/bundle'
      const blob = await api.download(path, { signal })
      if (blob.size !== delivery.bundle.size) throw new Error('附件大小与交付记录不符')
      if (crypto.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
        const sha = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
        if (sha !== delivery.bundle.sha256) throw new Error('附件摘要与交付记录不符')
        if (signal.aborted) return
        verified(delivery.version, sha)
      }
      if (signal.aborted) return
      const href = URL.createObjectURL(blob)
      const link = el('a')
      link.href = href
      link.download = task.id + '-v' + delivery.version + '.bundle'
      link.click()
      setTimeout(() => URL.revokeObjectURL(href), 1000)
    } catch (error) {
      if (!signal.aborted) notice.textContent = error.message
    } finally { download.disabled = false }
  }, 'link')
  return download
}

function deliveryHistory(task, api, signal, verified, notice) {
  const section = el('section')
  for (const delivery of [...task.deliveries].sort((a, b) => b.version - a.version)) {
    const version = el('details', 'section')
    version.dataset.version = delivery.version
    version.open = delivery.version === task.delivery_version
    version.append(el('summary', null, '交付 v' + delivery.version + ' · ' + formatDateTime(delivery.created_at)),
      el('p', 'issue-content', delivery.content))
    if (delivery.bundle) {
      version.append(el('p', 'issue-content muted', 'Git bundle · ' + delivery.bundle.size + ' 字节 · SHA-256 ' + delivery.bundle.sha256))
      if (delivery.bundle.actions.includes('download')) version.append(bundleDownload(task, delivery, api, signal, verified, notice))
    }
    if (delivery.return_reason) version.append(el('h4', null, '退回原因'), el('p', 'issue-content', delivery.return_reason))
    section.append(version)
  }
  if (task.receipt) {
    const { version, accepted_by, accepted_at, sha256 } = task.receipt
    const signer = accepted_by === task.issuer_id ? task.issuer_name : accepted_by
    section.append(el('h3', null, '签收凭据'), el('p', null, '已签收 v' + version + ' · ' + signer + ' · ' + formatDateTime(accepted_at)),
      el('p', 'issue-content muted', '正文 SHA-256 ' + sha256))
    if (task.receipt.bundle_sha256) section.append(el('p', 'issue-content muted', '附件 SHA-256 ' + task.receipt.bundle_sha256))
  }
  return section
}

function taskDetail(pane, api, signal, task, onSaved, refresh) {
  pane.setTitle(task.title)
  const notice = el('p', 'notice error')
  notice.setAttribute('role', 'alert')
  const meta = el('p', 'kv', (states[task.status] || task.status) + ' · ' + task.issuer_name + ' 派给 ' + task.assignee_name)
  pane.body.replaceChildren(notice, meta)
  if (task.description) pane.body.append(el('h3', null, '任务说明'), el('p', 'issue-content', task.description))
  const reviewed = input('input', 'bundle_sha256', 64)
  pane.body.append(deliveryHistory(task, api, signal, (version, sha) => {
    if (version === task.delivery_version) reviewed.value = sha
  }, notice))
  const delegationArea = el('section')
  pane.body.append(delegationArea)
  void showTaskDelegations(delegationArea, api, task, signal, refresh)
  const reload = button('刷新详情', refresh, 'link')
  pane.headActions.replaceChildren(reload)
  pane.foot.replaceChildren()
  const send = writeTask(api, signal)
  function addAction(action, label, field, payload) {
    const submit = button(label, async () => {
      if (field && !field.value.trim()) {
        notice.textContent = '请填写' + field.getAttribute('aria-label')
        field.focus()
        return
      }
      const controls = [...pane.foot.querySelectorAll('button'), ...pane.body.querySelectorAll('textarea,input'), reload]
      for (const control of controls) control.disabled = true
      try {
        const result = await send(base + '/' + encodeURIComponent(task.id) + '/' + action, { revision: task.revision, ...await payload() })
        if (!signal.aborted) onSaved(result)
      } catch (error) {
        if (signal.aborted) return
        notice.textContent = error.status === 409 ? '任务已更新，请刷新详情后核对。' : error.message
      } finally {
        for (const control of controls) control.disabled = false
      }
    }, action === 'return' ? '' : 'primary')
    pane.foot.append(submit)
  }
  if (task.actions.includes('claim')) addAction('claim', '接单', null, () => ({}))
  if (task.actions.includes('deliver')) {
    const content = input('textarea', 'content', 16384)
    pane.body.append(inputField('成果正文', content, true))
    const bundle = el('input')
    bundle.type = 'file'
    bundle.accept = '.bundle'
    pane.body.append(inputField('Git bundle（可选，最多 4 MiB）', bundle, true))
    addAction('deliver', '交付成果', content, async () => ({ content: content.value, ...await bundlePayload(bundle.files[0]) }))
  }
  if (task.actions.includes('return')) {
    const reason = input('textarea', 'reason', 1024)
    pane.body.append(inputField('退回原因', reason, true))
    addAction('return', '退回修改', reason, () => ({ delivery_version: task.delivery_version, reason: reason.value }))
  }
  if (task.actions.includes('accept')) {
    const bundle = task.deliveries.find(d => d.version === task.delivery_version)?.bundle
    if (bundle) {
      pane.body.append(inputField('已核验的附件 SHA-256', reviewed, true),
        el('p', 'muted', crypto.subtle ? '下载当前版本后会自动核验并填入摘要。' : '下载当前版本后，请用本机工具计算并填入 SHA-256。'))
    }
    addAction('accept', '签收', null, () => {
      if (bundle && reviewed.value.trim().toLowerCase() !== bundle.sha256) throw new Error('请先下载并核验当前版本的 Git bundle')
      return { delivery_version: task.delivery_version, ...(bundle && { bundle_sha256: bundle.sha256 }) }
    })
  }
}

export function memberWorkPage(host, api, signal, cave, selectedId) {
  let list
  const open = detailPanel(host, () => list, { live: true })
  function entry(item) {
    open(item?.title || '派发任务', async pane => {
      const local = AbortSignal.any([signal, pane.signal])
      function saved(task) {
        pane.changed()
        list.setSelected(task.id)
        list.reloadInBackground()
        taskDetail(pane, api, local, task, saved, () => entry(task))
      }
      if (!item) return draftEditor(pane, api, local, { recipientPicker, caveId: cave?.id, onTask: saved,
        onSave: draft => { location.hash = draftRoute() + '&open=' + encodeURIComponent(draft.id) } })
      const task = await api.get(base + '/' + encodeURIComponent(item.id), { signal: local })
      if (!local.aborted) taskDetail(pane, api, local, task, saved, () => entry(task))
    })
  }
  const draftRoute = () => '#/tenant/work?view=drafts' + (cave ? '&cave=' + encodeURIComponent(cave.id) : '')
  const drafts = button('派工草稿', () => { location.hash = draftRoute() })
  const directories = button('我的设备目录', () => { location.hash = '#/tenant/work?view=directories' })
  const selfRequests = button('派给我的 Agent', () => {
    location.hash = '#/tenant/work?view=self-requests' + (cave ? '&cave=' + encodeURIComponent(cave.id) : '')
  })
  drafts.hidden = true
  directories.hidden = true
  selfRequests.hidden = true
  list = createLedger(host, {
    title: cave ? cave.title + ' · 任务与交付' : '我的工作', signal, searchLabel: '查找任务', emptyText: '暂无任务', filters: [
      { key: 'box', label: '任务范围', options: [
        { value: '', label: '全部任务' }, { value: 'inbox', label: '我收到的' }, { value: 'sent', label: '我派发的' }
      ] }
    ],
    columns: [
      { key: 'title', title: '标题' }, { key: 'issuer_name', title: '派发人' },
      { key: 'assignee_name', title: '接收人' }, { key: 'status', title: '状态', render: t => states[t.status] || t.status },
      { key: 'updated_at', title: '更新时间', render: t => formatDateTime(t.updated_at) }
    ],
    fetchPage: async ({ filters, q, cursor, limit, signal }) => {
      const page = await api.get(base, { params: { ...filters, cave_id: cave?.id, q, cursor, limit }, signal })
      if (!signal.aborted) {
        drafts.hidden = !page.actions?.includes('list_member_task_drafts')
        directories.hidden = !page.actions?.includes('list_lntn_directories')
        selfRequests.hidden = !page.actions?.includes('list_self_requests')
      }
      return page
    },
    onOpen: entry, onCreate: !cave || cave.actions.includes('create_task') ? () => entry(null) : undefined,
    createAction: 'create_member_task', createLabel: '派发任务'
  })
  host.querySelector('.toolbar').append(drafts, selfRequests, directories, button('刷新任务', () => list.reload()))
  window.addEventListener('focus', () => list.reloadInBackground(), { signal })
  if (selectedId) entry({ id: selectedId, title: '任务详情' })
}
