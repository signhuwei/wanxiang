import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { inputField } from './policy-controls.js'
import { idempotencyKey } from './idempotency.js'

const base = '/lntn/drafts'
const path = id => base + '/' + encodeURIComponent(id)
const home = '#/tenant/work'

export function draftEditor(pane, api, signal, { recipientPicker, caveId, draft, onTask, onSave, reload }) {
  const fields = el('div', 'form-grid')
  const notice = el('p', 'notice')
  notice.setAttribute('role', 'status')
  if (draft && !draft.actions.includes('submit')) notice.textContent = '这份草稿目前不能派发，请核对接收人的灵通资格和洞天流程。'
  const recipient = recipientPicker(fields, api, signal, { caveId, dispatch: true, selected: draft?.assignee_id })
  const title = el('input'), description = el('textarea'), session = el('input')
  const renew = el('input')
  renew.type = 'checkbox'
  title.name = 'title'
  title.maxLength = 160
  title.value = draft?.title || ''
  description.name = 'description'
  description.maxLength = 4096
  description.value = draft?.description || ''
  fields.append(inputField('标题', title, true), inputField('任务说明', description, true))
  if (caveId) {
    session.maxLength = 128
    session.value = draft?.inspect_session_id || ''
    fields.append(inputField('可核对本版草稿的本人会话 ID（可选）', session, true))
    if (draft?.inspect_session_id) fields.append(inputField('允许原会话继续查看此次修改的材料', renew, true))
  }
  pane.body.replaceChildren(notice, fields,
    el('p', 'muted', '派发后，接收人可看到标题和任务说明。' + (caveId ? '指定的会话也可核对这版草稿。' : '保存草稿不会通知接收人。')))
  const controls = []
  function add(label, send, style) {
    const control = button(label, () => save(send), style)
    controls.push(control)
    pane.foot.append(control)
  }
  pane.foot.replaceChildren()
  if (!draft || draft.actions.includes('edit')) add('保存草稿', false)
  if (!draft || draft.actions.includes('submit')) add('派发任务', true, 'primary')
  if (draft && reload) pane.headActions.replaceChildren(button('重新载入草稿', reload, 'link'))
  let lastBody, key
  async function save(send) {
    if (!recipient.value || !title.value.trim()) {
      notice.textContent = '请选择接收人并填写标题'
      const missing = recipient.value ? title : recipient
      missing.focus()
      return
    }
    const body = { assignee_id: recipient.value, title: title.value, description: description.value,
      cave_id: caveId || null, inspect_session_id: session.value.trim() || null }
    if (draft && body.inspect_session_id === draft.inspect_session_id && !renew.checked &&
      ['title', 'description', 'assignee_id', 'cave_id'].some(k => body[k] !== draft[k])) body.inspect_session_id = null
    const values = JSON.stringify(body)
    const inputs = [...fields.querySelectorAll('input,textarea,select,button'), ...controls]
    const enabled = inputs.filter(node => !node.disabled)
    for (const node of enabled) node.disabled = true
    try {
      if (!draft) {
        if (lastBody !== values) { lastBody = values; key = idempotencyKey() }
        draft = await api.post(base, body, { idempotencyKey: key, signal })
        if (signal.aborted) return
        if (draft.status !== 'submitted' && Object.entries(body).some(([k, v]) => v !== draft[k])) {
          onSave(draft)
          return
        }
      } else if (draft.status !== 'submitted' && Object.entries(body).some(([k, v]) => v !== draft[k])) {
        draft = await api.request(path(draft.id), { method: 'PATCH', body: { ...body, revision: draft.revision }, signal })
      }
      if (signal.aborted) return
      session.value = draft.inspect_session_id || ''
      renew.checked = false
      if (send && draft.status !== 'submitted') {
        draft = await api.post(path(draft.id) + '/submit', { revision: draft.revision }, { signal })
      }
      if (signal.aborted) return
      pane.changed()
      if (draft.task_id) {
        const task = await api.get('/member-tasks/' + encodeURIComponent(draft.task_id), { signal })
        if (!signal.aborted) onTask(task)
      } else onSave(draft)
    } catch (error) {
      if (!signal.aborted) {
        if (error.status === 409) notice.textContent = '草稿版本已变化，请重新载入并核对后再派发。'
        else if (error.detail?.reason === 'recipient_lntn_required') notice.textContent = '接收人当前没有灵通接单资格，请重新选择接收人。'
        else notice.textContent = error.message
        if (error.status === 409 && draft) pane.headActions.replaceChildren(button('重新载入草稿', () => onSave(draft), 'link'))
      }
    } finally {
      for (const node of enabled) node.disabled = false
    }
  }
}

export function draftPage(host, api, signal, caveId, selected, recipientPicker) {
  let list
  const open = detailPanel(host, () => list, { live: true })
  function entry(item) {
    open(item?.title || '新建派工草稿', async pane => {
      const local = AbortSignal.any([signal, pane.signal])
      const draft = item && await api.get(path(item.id), { signal: local })
      if (local.aborted) return
      if (draft?.status === 'submitted') {
        pane.body.append(el('p', null, '已派发给 ' + draft.assignee_id), el('p', 'issue-content', draft.description))
        pane.foot.append(button('查看任务', () => { location.hash = home + '?task=' + encodeURIComponent(draft.task_id) }))
        return
      }
      draftEditor(pane, api, local, { recipientPicker, caveId: draft ? draft.cave_id : caveId, draft,
        onTask: task => { location.hash = home + '?task=' + encodeURIComponent(task.id) },
        onSave: saved => { list.setSelected(saved.id); list.reloadInBackground(); entry(saved) },
        reload: () => entry(item) })
    })
  }
  list = createLedger(host, {
    title: '派工草稿', signal, searchLabel: '查找草稿', emptyText: '暂无草稿',
    columns: [{ key: 'title', title: '标题' }, { key: 'assignee_id', title: '接收人' },
      { key: 'revision', title: '版本' }, { key: 'status', title: '状态', render: d => d.task_id ? '已派发' : '草稿' }],
    fetchPage: ({ q, cursor, limit, signal }) => api.get(base, { params: { cave_id: caveId, q, cursor, limit }, signal }),
    onOpen: entry, createAction: 'create', createLabel: '新建草稿', onCreate: () => entry(null)
  })
  host.querySelector('.toolbar').append(button('返回任务', () => {
    location.hash = caveId ? home + '?view=caves&tasks=' + encodeURIComponent(caveId) : home
  }), button('刷新草稿', () => list.reload()))
  if (selected) entry({ id: selected, title: '派工草稿' })
}
