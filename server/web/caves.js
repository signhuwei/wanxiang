import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { inputField } from './policy-controls.js'
import { idempotencyKey } from './idempotency.js'
import { formatDateTime } from './format.js'
import { eventText } from './observation.js'
import { memberWorkPage, recipientPicker } from './member-work.js'
import { materialClaimsPage } from './material-claims.js'
import { spaceWorkPage } from './space-work.js'
import { draftPage } from './lntn-drafts.js'
import { directoryPage } from './lntn-directories.js'
import { selfRequestPage } from './lntn-self-requests.js'
import { caveSource, pagedChoice } from './cave-source.js'
import { pendingCaveDraft, saveCaveDraft, dropCaveDraft } from './cave-draft.js'

const templates = { discussion: '讨论', personal: '个人委托', review: '协作评审' }
const roles = { creator: '创建者', member: '已加入', invited: '待接受邀请' }
const home = '#/tenant/work', caveHome = home + '?view=caves'
const cavePath = id => '/caves/' + encodeURIComponent(id)

function inviteField(host, api, signal) {
  const people = new Map(), entries = el('ul')
  const choice = recipientPicker(host, api, signal, { label: '受邀成员' })
  const add = button('加入邀请名单', () => {
    if (!choice.value || people.has(choice.value)) return
    const id = choice.value, name = choice.selectedOptions[0].textContent
    const row = el('li', null, name + ' ')
    people.set(id, name)
    row.append(button('移除', () => { people.delete(id); row.remove() }, 'link'))
    entries.append(row)
    choice.value = ''
  })
  host.append(add, entries)
  return () => [...people.keys()]
}

function creationForm(pane, api, session, signal, saved, existing, rescan) {
  const notice = el('p', 'notice')
  notice.setAttribute('role', 'status')
  let draft = existing
  function renderPending() {
    pane.setTitle('待确认的洞天')
    const summary = el('section')
    summary.append(el('h3', null, draft.body.title), el('p', null, templates[draft.body.template] + ' · ' + formatDateTime(draft.body.occurred_at)))
    if (draft.body.source) summary.append(el('h4', null, '将分享的摘录'), el('p', 'issue-content', draft.body.source.excerpt))
    if (draft.body.invitee_ids?.length) summary.append(el('p', null, '受邀成员 ' + draft.body.invitee_ids.length + ' 人'))
    pane.body.replaceChildren(notice, summary)
    const retry = button('确认并重试', () => send(), 'primary')
    const cancel = button('放弃本机待办', () => {
      dropCaveDraft(session, draft.key)
      pane.close()
      void rescan()
    })
    pane.foot.replaceChildren(retry, cancel)
  }
  async function send() {
    if (signal.aborted) return
    const controls = [...pane.foot.querySelectorAll('button')]
    controls.forEach(control => { control.disabled = true })
    notice.textContent = '正在确认创建…'
    try {
      const cave = await api.post('/caves', draft.body, { idempotencyKey: draft.key, signal })
      dropCaveDraft(session, draft.key)
      if (!signal.aborted) saved(cave)
    } catch (error) {
      if (!signal.aborted) notice.textContent = error.message + '。重试将核对同一次创建。放弃本机待办后，可到洞天列表核实结果。'
    } finally { controls.forEach(control => { control.disabled = false }) }
  }
  if (draft) {
    renderPending()
    notice.textContent = '上次创建尚待确认。'
    return
  }

  const title = el('input'), template = el('select'), fields = el('div', 'form-grid')
  title.maxLength = 200
  for (const [id, label] of Object.entries(templates)) template.add(new Option(label, id))
  fields.append(inputField('洞天名称', title, true), inputField('工作模板', template, true))
  const sourceFields = el('div'), invites = el('div')
  const withSource = el('input')
  withSource.type = 'checkbox'
  const withInvites = el('input')
  withInvites.type = 'checkbox'
  let readSource, readInvites
  withSource.onchange = () => {
    sourceFields.hidden = !withSource.checked
    if (withSource.checked && !readSource) readSource = caveSource(sourceFields, api, session, signal, 2048)
  }
  withInvites.onchange = () => {
    invites.hidden = !withInvites.checked
    if (withInvites.checked && !readInvites) readInvites = inviteField(invites, api, signal)
  }
  pane.body.replaceChildren(notice, fields, inputField('分享本人会话摘录', withSource), sourceFields,
    inputField('邀请成员', withInvites), invites)
  const submit = button('创建洞天', async () => {
    if (!title.value.trim()) {
      notice.textContent = '请填写洞天名称'
      return title.focus()
    }
    submit.disabled = true
    try {
      const body = { title: title.value.trim(), template: template.value, occurred_at: new Date().toISOString() }
      if (withSource.checked) body.source = readSource()
      if (withInvites.checked) {
        body.invitee_ids = readInvites()
        if (!body.invitee_ids.length) throw new Error('请选择成员并加入邀请名单')
        if (body.invitee_ids.length > 32) throw new Error('一次最多邀请 32 人')
      }
      draft = { key: idempotencyKey(), body }
      await saveCaveDraft(session, draft, signal)
      if (signal.aborted) return
      renderPending()
      void rescan()
      await send()
    } catch (error) { if (!signal.aborted) notice.textContent = error.message }
    finally { submit.disabled = false }
  }, 'primary')
  pane.foot.replaceChildren(submit)
}

function workMessages(host, api, signal, caveId) {
  const list = el('div'), status = el('p', 'muted')
  status.setAttribute('role', 'status')
  const labels = { user_message: '用户', assistant_message: '助手', system_message: '系统' }
  let cursor
  const read = button('读取跨端消息', async () => {
    read.disabled = true
    status.textContent = '正在读取消息…'
    try {
      const page = await api.get('/observe/work/' + encodeURIComponent(caveId) + '/events', {
        params: { q: 'message', limit: 20, cursor }, signal
      })
      if (signal.aborted) return
      const rows = page.items.map(item => {
        const row = el('article', 'message')
        row.append(el('header', 'message-meta', [labels[item.kind] || item.kind, formatDateTime(item.at), item.device_id, item.session_id].join(' · ')),
          el('div', 'message-body', eventText(item)))
        return row
      })
      list.replaceChildren(...rows)
      status.textContent = page.total ? '本页 ' + rows.length + ' 条，共 ' + page.total + ' 条可读消息' : '暂无可读消息'
      cursor = page.next_cursor
      read.textContent = cursor ? '读取下一页消息' : '重新读取跨端消息'
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error.message
      if ([401,403,404].includes(error.status)) {
        list.replaceChildren()
        read.hidden = true
      }
    } finally { read.disabled = false }
  })
  host.append(el('h3', null, '跨端消息'), read, status, list)
}

function caveDetail(pane, api, signal, cave, saved, tasks) {
  pane.setTitle(cave.title)
  const notice = el('p', 'notice')
  notice.setAttribute('role', 'status')
  pane.body.replaceChildren(notice, el('p', 'kv', templates[cave.template] + ' · ' + roles[cave.membership]),
    el('p', 'muted', '工作发起于 ' + formatDateTime(cave.occurred_at) + '，服务端确认于 ' + formatDateTime(cave.created_at)))
  pane.foot.replaceChildren()
  const allowed = action => cave.actions.includes(action)
  function action(label, endpoint, payload, style) {
    let previous, key
    return button(label, async event => {
      const control = event.currentTarget
      control.disabled = true
      try {
        const body = payload(), fingerprint = JSON.stringify(body)
        if (previous !== fingerprint) { previous = fingerprint; key = idempotencyKey() }
        const result = await api.post(cavePath(cave.id) + '/' + endpoint, body, { idempotencyKey: key, signal })
        if (!signal.aborted) saved(result)
      } catch (error) {
        if (signal.aborted) return
        notice.textContent = error.message
        if (endpoint === 'template' && error.status === 409) {
          try {
            const latest = await api.get(cavePath(cave.id), { signal })
            if (signal.aborted) return
            saved(latest)
            pane.body.querySelector('[role=status]').textContent = '模板已变更，请核对当前规则后重新选择。'
          } catch (readError) { if (!signal.aborted) notice.textContent = readError.message }
        }
      }
      finally { control.disabled = false }
    }, style)
  }
  if (allowed('accept_invite')) pane.foot.append(action('接受邀请', 'accept-invite', () => ({}), 'primary'))
  if (cave.membership === 'invited') return
  if (cave.gngn) {
    const workflow = el('section')
    workflow.append(el('h3', null, '共工工作流'), el('p', null, cave.gngn.enabled ? '本洞天已启用共工' : '本洞天尚未启用共工'))
    if (allowed('start_gngn_task') || allowed('start_gngn_cave')) {
      const instructions = el('details')
      instructions.append(el('summary', null, '在已绑定的 Edge 目录启动共工'))
      if (allowed('start_gngn_task')) instructions.append(el('p', null, '为一项工作建立小洞天'), el('code', null, 'onex lntn gngn start --task <新建子目录名>'))
      if (allowed('start_gngn_cave')) instructions.append(el('p', null, '为整个当前洞天启用'), el('code', null, 'onex lntn gngn start --cave'))
      workflow.append(instructions)
    }
    pane.body.append(workflow)
  }
  const openCave = id => { location.hash = caveHome + '&open=' + encodeURIComponent(id) }
  if (cave.parent_cave?.actions?.includes('read')) {
    pane.body.append(button('上级洞天 · ' + cave.parent_cave.title, () => openCave(cave.parent_cave.id), 'link'))
  }
  if (allowed('read_subcaves')) {
    const children = el('section')
    pagedChoice(children, '下级洞天', signal,
      cursor => api.get(cavePath(cave.id) + '/subcaves', { params:{cursor,limit:30}, signal }),
      child => child.actions?.includes('read') ? [child.id,child.title] : null,
      child => { if (child) openCave(child.id) })
    pane.body.append(children)
  }
  if (cave.rules) {
    const instructions = el('ul')
    for (const text of cave.rules.instructions) instructions.append(el('li', null, text))
    pane.body.append(el('h3', null, '洞天规则'), el('p', null, cave.rules.purpose), instructions)
  }
  if (allowed('change_template')) {
    const form = el('details', 'section'), template = el('select')
    for (const [id, name] of Object.entries(templates)) template.add(new Option(name, id))
    template.value = cave.template
    form.append(el('summary', null, '调整工作模板'), inputField('新工作模板', template),
      action('保存工作模板', 'template', () => ({ template: template.value, revision: cave.revision })))
    pane.body.append(form)
  }
  if (cave.origin?.kind === 'task_accepted') {
    pane.body.append(el('p', 'muted', '由本人签收任务时启用的规则创建，规则版本 ' + cave.origin.rule_revision),
      button('查看来源任务与签收凭据', () => { location.hash = home + '?task=' + encodeURIComponent(cave.origin.task_id) }, 'link'))
  }
  if (cave.excerpt) pane.body.append(el('h3', null, '共享摘录'), el('p', 'issue-content', cave.excerpt))
  const members = el('ul')
  members.setAttribute('aria-label', '洞天成员')
  for (const m of cave.members) members.append(el('li', null, (m.name || m.user_id) + ' · ' + roles[m.status]))
  pane.body.append(el('h3', null, '洞天成员'), members)
  if (allowed('invite')) {
    const box = el('details', 'section'), fields = el('div')
    box.append(el('summary', null, '邀请新成员'), fields)
    pane.body.append(box)
    box.ontoggle = () => {
      if (!box.open || fields.childElementCount) return
      const choice = recipientPicker(fields, api, signal, { label: '受邀成员' })
      fields.append(action('发出邀请', 'invitations', () => {
        if (!choice.value) throw new Error('请选择受邀成员')
        return { user_id: choice.value }
      }))
    }
  }
  const spaces = el('ul')
  for (const w of cave.workspaces) spaces.append(el('li', null, w.display_name + ' · ' + w.device_id))
  pane.body.append(el('h3', null, '我的执行位置'), cave.workspaces.length ? spaces : el('p', 'muted', '尚未绑定工作空间'))
  if (allowed('bind_workspace')) {
    const box = el('details', 'section'), fields = el('div')
    box.append(el('summary', null, '绑定我的工作空间'), fields)
    pane.body.append(box)
    box.ontoggle = () => {
      if (!box.open || fields.childElementCount) return
      const bound = new Set(cave.workspaces.map(w => w.id))
      const choice = pagedChoice(fields, '我的工作空间', signal, cursor => api.get('/caves/workspaces', { params: { cursor, limit: 30 }, signal }),
        w => bound.has(w.id) ? null : [w.id, w.display_name + ' · ' + w.device_id])
      fields.append(action('绑定执行位置', 'workspaces', () => {
        if (!choice.value) throw new Error('请选择自己的工作空间')
        return { workspace_id: choice.value }
      }))
    }
  }
  if (allowed('read_work_events')) workMessages(pane.body, api, signal, cave.id)
  if (allowed('read_tasks')) pane.foot.append(button('任务与交付', () => tasks(cave), 'primary'))
}

async function creationRule(pane, api, signal) {
  function display(rule) {
    pane.body.replaceChildren(el('p', null, '签收未归属洞天的任务后，为我创建私人评审洞天。'),
      el('p', 'kv', rule.enabled ? '规则已启用' : '规则已关闭'))
    pane.foot.replaceChildren()
    if (!rule.actions?.includes('configure')) return
    const notice = el('p', 'notice')
    notice.setAttribute('role', 'status')
    pane.body.append(notice)
    const key = idempotencyKey()
    const change = button(rule.enabled ? '关闭规则' : '启用规则', async () => {
      change.disabled = true
      try {
        const result = await api.post('/cave-creation-rule', { enabled: !rule.enabled, revision: rule.revision }, { signal, idempotencyKey: key })
        if (!signal.aborted) display(result)
      } catch (error) {
        if (signal.aborted) return
        notice.textContent = error.message
        pane.foot.append(button('重新读取规则', () => creationRule(pane, api, signal).catch(e => { notice.textContent = e.message })))
      } finally { change.disabled = false }
    })
    pane.foot.append(change)
  }
  const rule = await api.get('/cave-creation-rule', { signal })
  if (!signal.aborted) display(rule)
}

function caveList(host, api, session, signal, params, initial) {
  let list
  const open = detailPanel(host, () => list, { live: true })
  const details = item => open(item.title, async pane => {
    const local = AbortSignal.any([signal, pane.signal])
    const result = await api.get(cavePath(item.id), { signal: local })
    if (!local.aborted) display(pane, local, result)
  })
  function display(pane, local, cave) {
    const saved = next => {
      pane.changed()
      list.setSelected(next.id)
      list.reloadInBackground()
      display(pane, local, next)
    }
    caveDetail(pane, api, local, cave, saved, c => { location.hash = caveHome + '&tasks=' + encodeURIComponent(c.id) })
  }
  async function openCreate() {
    const draft = await pendingCaveDraft(session)
    if (signal.aborted) return
    open(draft ? '待确认的洞天' : '创建洞天', pane => {
      const local = AbortSignal.any([signal, pane.signal])
      creationForm(pane, api, session, local, cave => {
        pane.changed()
        list.setSelected(cave.id)
        list.reloadInBackground()
        void rescan()
        display(pane, local, cave)
      }, draft, rescan)
    })
  }
  list = createLedger(host, {
    title: '洞天', signal, searchLabel: '查找洞天', emptyText: '暂无洞天或待接受的邀请',
    columns: [{ key: 'title', title: '洞天名称' }, { key: 'template', title: '模板', render: c => templates[c.template] },
      { key: 'membership', title: '我的身份', render: c => roles[c.membership] },
      { key: 'created_at', title: '成立时间', render: c => formatDateTime(c.created_at) }],
    fetchPage: ({ cursor, limit, q, signal }) => api.get('/caves', { params: { cursor, limit, q }, signal }),
    createAction: 'create', createLabel: '创建洞天', onCreate: openCreate, onOpen: details
  })
  const toolbar = host.querySelector('.toolbar')
  const pending = button('继续待确认的创建', openCreate)
  pending.hidden = true
  toolbar.append(button('返回我的工作', () => { location.hash = home }), button('刷新洞天', () => list.reload()), pending)
  if (initial?.actions.includes('create')) toolbar.append(button('自动创建规则', () => open('自动创建规则',
    pane => creationRule(pane, api, AbortSignal.any([signal, pane.signal])))))
  let scan = 0
  async function rescan() {
    const request = ++scan
    const draft = await pendingCaveDraft(session)
    if (!signal.aborted && request === scan) pending.hidden = !draft
  }
  void rescan()
  if (params.get('open')) details({ id: params.get('open'), title: '洞天详情' })
}

export async function memberWorkHome(host, api, session, signal, params) {
  if (params.get('view') === 'self-requests') return selfRequestPage(host, api, signal, params)
  if (params.get('view') === 'drafts') return draftPage(host, api, signal, params.get('cave'), params.get('open'), recipientPicker)
  if (params.get('view') === 'directories') return directoryPage(host, api, signal)
  if (params.get('view') === 'material-claims') return materialClaimsPage(host, api, signal, params.get('delivery'))
  if (params.get('view') === 'space') return spaceWorkPage(host, api, signal, params.get('space_id'))
  const viewingCaves = params.get('view') === 'caves'
  if (!viewingCaves) memberWorkPage(host, api, signal, undefined, params.get('task'))
  let page
  try {
    page = await api.get('/caves', { params: { limit: 1 }, signal })
    if (signal.aborted) return
    if (!page.actions.includes('create') && !page.items.length) {
      if (viewingCaves) location.replace(home)
      return
    }
  } catch (error) {
    if (signal.aborted) return
    // An existing local intent can be opened during an outage. The server reauthorizes every attempt.
    if (error.status !== 0 || !await pendingCaveDraft(session)) {
      if (viewingCaves) host.append(el('p', 'error-row', error.message), button('返回我的工作', () => { location.hash = home }))
      return
    }
  }
  if (signal.aborted) return
  if (!viewingCaves) {
    host.querySelector('.toolbar').append(button('洞天', () => { location.hash = caveHome }))
    return
  }
  const id = params.get('tasks')
  if (!id) return caveList(host, api, session, signal, params, page)
  try {
    const cave = await api.get(cavePath(id), { signal })
    if (signal.aborted) return
    if (!cave.actions.includes('read_tasks')) { location.replace(caveHome); return }
    memberWorkPage(host, api, signal, cave)
    host.querySelector('.toolbar').append(button('返回洞天', () => { location.hash = caveHome + '&open=' + encodeURIComponent(id) }))
  } catch (error) {
    if (!signal.aborted) host.append(el('p', 'error-row', error.message), button('返回洞天', () => { location.hash = caveHome }))
  }
}
