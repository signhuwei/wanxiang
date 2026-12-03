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

function recipientPicker(host, api, signal) {
  const search = el('input')
  search.type = 'search'
  const select = el('select')
  select.name = 'assignee_id'
  select.required = true
  const message = el('div', 'muted')
  message.setAttribute('role', 'status')
  const more = button('更多成员', () => load(true), 'link')
  host.append(inputField('查找成员', search, true), inputField('接收人', select, true), message, more)
  let controller, timer, cursor
  function reset() {
    clearTimeout(timer)
    controller?.abort()
    cursor = null
    search.setAttribute('aria-busy', 'true')
    select.replaceChildren(new Option('请选择接收人', ''))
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
        params: { q: search.value.trim(), cursor: append ? cursor : null, limit: 30 }, signal: local
      })
      if (local.aborted) return
      for (const member of page.items) select.add(new Option(member.name + ' · ' + member.id, member.id))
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
  reset()
  void load()
  search.addEventListener('input', () => {
    reset()
    timer = setTimeout(load, 250)
  })
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  return select
}

function createTask(pane, api, signal, onSaved) {
  const fields = el('div', 'form-grid')
  const notice = el('p', 'notice error')
  notice.setAttribute('role', 'alert')
  const recipient = recipientPicker(fields, api, signal)
  const title = input('input', 'title', 160)
  const description = input('textarea', 'description', 4096)
  fields.append(inputField('标题', title, true), inputField('任务说明', description, true))
  pane.body.append(notice, fields)
  const send = writeTask(api, signal)
  const submit = button('派发任务', async () => {
    if (!recipient.value || !title.value.trim()) {
      notice.textContent = '请选择接收人并填写标题'
      const missing = recipient.value ? title : recipient
      missing.focus()
      return
    }
    submit.disabled = true
    try {
      const task = await send(base, { assignee_id: recipient.value, title: title.value, description: description.value })
      if (!signal.aborted) onSaved(task)
    } catch (error) {
      if (!signal.aborted) notice.textContent = error.message
    } finally { submit.disabled = false }
  }, 'primary')
  pane.foot.replaceChildren(submit)
}

function deliveryHistory(task) {
  const section = el('section')
  for (const delivery of [...task.deliveries].sort((a, b) => b.version - a.version)) {
    const version = el('details', 'section')
    version.dataset.version = delivery.version
    version.open = delivery.version === task.delivery_version
    version.append(el('summary', null, '交付 v' + delivery.version + ' · ' + formatDateTime(delivery.created_at)),
      el('p', 'issue-content', delivery.content))
    if (delivery.return_reason) version.append(el('h4', null, '退回原因'), el('p', 'issue-content', delivery.return_reason))
    section.append(version)
  }
  if (task.receipt) {
    const { version, accepted_by, accepted_at, sha256 } = task.receipt
    const signer = accepted_by === task.issuer_id ? task.issuer_name : accepted_by
    section.append(el('h3', null, '签收凭据'), el('p', null, '已签收 v' + version + ' · ' + signer + ' · ' + formatDateTime(accepted_at)),
      el('p', 'issue-content muted', 'SHA-256 ' + sha256))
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
  pane.body.append(deliveryHistory(task))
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
      const controls = [...pane.foot.querySelectorAll('button'), ...pane.body.querySelectorAll('textarea'), reload]
      for (const control of controls) control.disabled = true
      try {
        const result = await send(base + '/' + encodeURIComponent(task.id) + '/' + action, { revision: task.revision, ...payload() })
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
    addAction('deliver', '交付成果', content, () => ({ content: content.value }))
  }
  if (task.actions.includes('return')) {
    const reason = input('textarea', 'reason', 1024)
    pane.body.append(inputField('退回原因', reason, true))
    addAction('return', '退回修改', reason, () => ({ delivery_version: task.delivery_version, reason: reason.value }))
  }
  if (task.actions.includes('accept')) addAction('accept', '签收', null, () => ({ delivery_version: task.delivery_version }))
}

export function memberWorkPage(host, api, signal) {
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
      if (!item) return createTask(pane, api, local, saved)
      const task = await api.get(base + '/' + encodeURIComponent(item.id), { signal: local })
      if (!local.aborted) taskDetail(pane, api, local, task, saved, () => entry(task))
    })
  }
  list = createLedger(host, {
    title: '我的工作', signal, searchLabel: '查找任务', emptyText: '暂无任务', filters: [
      { key: 'box', label: '任务范围', options: [
        { value: '', label: '全部任务' }, { value: 'inbox', label: '我收到的' }, { value: 'sent', label: '我派发的' }
      ] }
    ],
    columns: [
      { key: 'title', title: '标题' }, { key: 'issuer_name', title: '派发人' },
      { key: 'assignee_name', title: '接收人' }, { key: 'status', title: '状态', render: t => states[t.status] || t.status },
      { key: 'updated_at', title: '更新时间', render: t => formatDateTime(t.updated_at) }
    ],
    fetchPage: ({ filters, q, cursor, limit, signal }) => api.get(base, { params: { ...filters, q, cursor, limit }, signal }),
    onOpen: entry, onCreate: () => entry(null), createAction: 'create_member_task', createLabel: '派发任务'
  })
  host.querySelector('.toolbar').append(button('刷新任务', () => list.reload()))
  window.addEventListener('focus', () => list.reloadInBackground(), { signal })
}
