// 移动端随身确认：任务、审批、会话和材料。
import { createApi } from './api.js'
import { createSessionStore } from './session.js'
import { approvalPage } from './work-items.js'
import { idempotencyKey } from './idempotency.js'
import { agentLabel, formatDateTime } from './format.js'

const approvalId = new URLSearchParams(location.search).get('approval_id')
let approvalView

const store = createSessionStore()
const host = document.getElementById('app')
const who = document.getElementById('who')
const logoutButton = document.getElementById('logout')

const statusText = { assigned: '待接单', working: '进行中', submitted: '待签收', accepted: '已签收' }
const clock = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

let session = store.load()
let pending = null
let busy = false

const api = createApi({
  getToken: () => session?.token || pending?.token || null,
  onUnauthorized: () => { if (session) signOut(false) },
})

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(label, onClick, className) {
  const node = el('button', 'm-btn' + (className ? ' ' + className : ''), label)
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}

const key = () => crypto.randomUUID()
const sessionMessageState = new Map()
let lastMessageTimestamp = 0

async function sessionMessageHash(value) {
  const bytes = new TextEncoder().encode(value)
  if (crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  // Non-security fingerprint for HTTP LAN deployments, where SubtleCrypto is unavailable.
  let hash = 0xcbf29ce484222325n
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return hash.toString(16).padStart(16, '0')
}

async function newSessionMessageKey(sessionId, content) {
  lastMessageTimestamp = Math.max(Date.now(), lastMessageTimestamp + 1)
  const timestamp = lastMessageTimestamp
  const hash = await sessionMessageHash(content)
  const id = encodeURIComponent(sessionId)
  const key = `sm:${id}:${timestamp}:${hash}`
  return key.length <= 128 ? key : `sm@${(await sessionMessageHash(sessionId)).slice(0, 32)}:${timestamp}:${hash}`
}

function signOut(remote = true) {
  approvalView?.abort()
  const token = session?.token
  sessionMessageState.clear()
  session = null
  pending = null
  store.clear()
  logoutButton.hidden = true
  who.textContent = '随身确认'
  if (remote && token) {
    createApi({ getToken: () => token }).post('/auth/logout', undefined).catch(() => {})
  }
  renderLogin()
}

function errorText(error) {
  if (error?.status === 409) return '任务已更新，请刷新后重试。'
  return error?.message || '操作失败，请稍后重试。'
}

function renderLogin() {
  host.replaceChildren()
  const panel = el('section', 'm-login')
  const title = el('h2', null, '登录')
  const hint = el('p', 'm-muted', '使用同一账号在手机上确认：签收、打回或停止正在跑的委派。')
  const targetLabel = el('label', null, '邮箱或手机号')
  const target = el('input')
  target.type = 'text'
  target.autocomplete = 'username'
  target.name = 'target'
  targetLabel.appendChild(target)
  const codeLabel = el('label', null, '验证码')
  const code = el('input')
  code.type = 'text'
  code.inputMode = 'numeric'
  code.autocomplete = 'one-time-code'
  code.maxLength = 6
  code.name = 'code'
  codeLabel.appendChild(code)
  const send = button('发送验证码')
  const submit = button('登录')
  const notice = el('p', 'm-error')
  notice.setAttribute('role', 'alert')
  let left = 0
  let timer

  function countdown() {
    left = 60
    send.disabled = true
    send.textContent = `${left} 秒后可重发`
    timer = setInterval(() => {
      left -= 1
      if (left <= 0) {
        clearInterval(timer)
        send.disabled = false
        send.textContent = '发送验证码'
      } else send.textContent = `${left} 秒后可重发`
    }, 1000)
  }

  send.addEventListener('click', async () => {
    notice.textContent = ''
    if (!target.value.trim()) { notice.textContent = '请填写邮箱或手机号'; return }
    send.disabled = true
    try {
      await api.post('/auth/code', { target: target.value.trim() })
      countdown()
      code.focus()
    } catch (error) {
      notice.textContent = errorText(error)
      send.disabled = false
    }
  })

  submit.addEventListener('click', async () => {
    notice.textContent = ''
    const unit = target.value.trim()
    if (!unit) { notice.textContent = '请填写邮箱或手机号'; return }
    if (!/^\d{6}$/.test(code.value.trim())) { notice.textContent = '请输入 6 位验证码'; return }
    submit.disabled = true
    try {
      const login = await api.post('/auth/login', { target: unit, code: code.value.trim(), kind: 'web' })
      pending = { token: login.token, user: login.user }
      const tenants = Array.isArray(login.tenants) ? login.tenants : []
      if (tenants.length === 1) return await chooseTenant(tenants[0])
      if (tenants.length === 0) { notice.textContent = '当前账号没有可用租户。'; submit.disabled = false; return }
      renderTenants(tenants)
    } catch (error) {
      notice.textContent = errorText(error)
      submit.disabled = false
    }
  })

  panel.append(title, hint, targetLabel, send, codeLabel, submit, notice)
  host.appendChild(panel)
}

function renderTenants(tenants) {
  host.replaceChildren()
  const panel = el('section', 'm-login')
  panel.appendChild(el('h2', null, '选择租户'))
  const notice = el('p', 'm-error')
  notice.setAttribute('role', 'alert')
  for (const tenant of tenants) {
    panel.appendChild(button(tenant.name || tenant.id, async () => {
      try { await chooseTenant(tenant) } catch (error) { notice.textContent = errorText(error) }
    }, 'secondary'))
  }
  panel.appendChild(notice)
  host.appendChild(panel)
}

async function chooseTenant(tenant) {
  const selected = await api.post('/auth/select-tenant', { tenant_id: tenant.id, kind: 'web' })
  session = { token: selected.token, user: pending?.user, tenant: { id: tenant.id, name: tenant.name || tenant.id } }
  pending = null
  store.save(session)
  await render()
}

function shell(children) {
  // 请求途中收到 401 会先清空会话；此时回到登录面板，而不是白屏。
  if (!session) return renderLogin()
  host.replaceChildren()
  who.textContent = [session.user?.name, session.tenant?.name].filter(Boolean).join(' · ') || '随身确认'
  logoutButton.hidden = false
  for (const child of children) host.appendChild(child)
}

function routeLink(label, href) {
  const link = el('a', 'm-link m-route', label)
  link.href = href
  return link
}

function topBar(reload, navigation) {
  const row = el('div', 'm-row')
  row.style.alignItems = 'center'
  row.style.justifyContent = 'space-between'
  row.appendChild(navigation || el('span', 'm-muted', '只读 · 手机上确认关键动作'))
  const refresh = el('button', 'm-link', '刷新')
  refresh.type = 'button'
  refresh.addEventListener('click', () => { void reload() })
  row.appendChild(refresh)
  return row
}

function decisionLabel(decision) {
  if (decision === 'approved') return '已批准'
  if (decision === 'rejected') return '已拒绝'
  return '待处理'
}

function approvalCard(approval, reload, signal) {
  const card = el('article', 'm-card')
  card.dataset.approvalId = approval.id
  const head = el('h3', null, '批准请求 ' + approval.id)
  const status = el('span', 'm-chip' + (approval.decision ? ' live' : ' warn'), decisionLabel(approval.decision))
  head.append(' ', status)
  card.appendChild(head)
  card.appendChild(el('p', 'm-muted', `实例 ${approval.instance_id || '未知'} · 原生请求 ${approval.native_request_id || '未知'}`))
  card.appendChild(el('p', 'm-muted', '创建时间：' + clock.format(new Date(approval.created_at))))
  const notice = el('p', 'm-error')
  notice.setAttribute('role', 'alert')
  const actions = el('div', 'm-row')
  if (!approval.decision) {
    for (const [label, decision] of [['批准', 'approved'], ['拒绝', 'rejected']]) {
      const opKey = idempotencyKey()
      const action = button(label, async () => {
        if (busy || signal.aborted) return
        busy = true
        action.disabled = true
        actions.querySelectorAll('button').forEach(item => { item.disabled = true })
        notice.textContent = ''
        try {
          await api.post(`/approvals/${encodeURIComponent(approval.id)}/decision`, { decision },
            { signal, idempotencyKey: opKey })
          if (!signal.aborted) await reload()
        } catch (error) {
          if (!signal.aborted) {
            if (error.code === 'conflict' && error.detail?.reason === 'already_decided') {
              notice.textContent = `已有决定：${decisionLabel(error.detail.decision)}`
              status.textContent = decisionLabel(error.detail.decision)
              status.className = 'm-chip live'
              actions.remove()
            } else {
              notice.textContent = errorText(error)
              actions.querySelectorAll('button').forEach(item => { item.disabled = false })
            }
          }
        } finally { busy = false }
      }, 'secondary')
      actions.appendChild(action)
    }
    card.appendChild(actions)
  }
  card.appendChild(notice)
  return card
}

function approvalList(page, loadPage, reload, signal) {
  const section = el('section')
  section.dataset.approvalList = 'true'
  section.appendChild(el('h2', null, '待处理批准'))
  const items = Array.isArray(page?.items) ? page.items : []
  if (!items.length) section.appendChild(el('p', 'm-empty', '暂无待处理批准。'))
  for (const approval of items) section.appendChild(approvalCard(approval, reload, signal))
  addNextPage(section, page?.next_cursor, loadPage, next => approvalList(next, loadPage, reload, signal), signal)
  return section
}

function addNextPage(section, cursor, loadPage, renderPage, signal) {
  if (!cursor) return
  const notice = el('p', 'm-error')
  notice.setAttribute('role', 'alert')
  const next = button('下一页', async () => {
    next.disabled = true
    notice.textContent = ''
    try {
      const page = await loadPage(cursor)
      if (!signal.aborted) section.replaceWith(renderPage(page))
    } catch (error) {
      if (!signal.aborted) {
        notice.textContent = errorText(error)
        next.disabled = false
      }
    }
  }, 'secondary')
  section.append(next, notice)
}

function sessionPage(page, loadPage, signal, spaceId, offset = 0) {
  const section = el('section')
  section.appendChild(el('h2', null, '会话'))
  if (spaceId) section.appendChild(el('p', 'm-space-title', '空间 ' + spaceId))
  const items = page.sessions ?? page.items ?? []
  const groups = new Map()
  for (const item of items) {
    if (item.status !== 'active' || (spaceId && item.space_id !== spaceId)) continue
    const space = item.space_id || null
    let group = groups.get(space)
    if (!group) {
      group = el('section')
      groups.set(space, group)
      if (!spaceId) {
        const title = el('h3', 'm-space-title')
        title.append(space ? routeLink('空间 ' + space, '#/sessions?' + new URLSearchParams({ space_id: space })) : '未绑定空间')
        group.appendChild(title)
      }
      section.appendChild(group)
    }
    const card = el('article', 'm-card')
    const sessionId = item.id ?? item.session_id
    card.dataset.sessionId = sessionId ?? ''
    const head = el(spaceId ? 'h3' : 'h4')
    const title = agentLabel(item.agent)
    const query = spaceId ? '?' + new URLSearchParams({ space_id: spaceId }) : ''
    head.append(sessionId ? routeLink(title, '#/sessions/' + encodeURIComponent(sessionId) + query) : title,
      ' ', el('span', 'm-chip live', item.status))
    card.append(head,
      el('p', 'm-session-meta', '开始时间：' + formatDateTime(item.started_at)),
      el('p', 'm-session-meta', '最近活动：' + formatDateTime(item.last_active_at)),
      el('p', 'm-session-meta', '空间：' + (item.space_id || spaceId || '未绑定')))
    group.appendChild(card)
  }
  if (!groups.size) section.appendChild(el('p', 'm-empty', '暂无运行中的会话。'))
  const nextOffset = offset + items.length
  // The shared API encodes the row offset as a cursor. Prefer an explicit cursor when supplied.
  const nextCursor = Object.hasOwn(page, 'next_cursor') ? page.next_cursor
    : items.length && nextOffset < page.total && btoa(String(nextOffset)).replace(/=+$/, '')
  addNextPage(section, nextCursor, loadPage, next => sessionPage(next, loadPage, signal, spaceId, nextOffset), signal)
  return section
}

const materialAudienceLabels = { private: '仅本人', cave_members: '洞天成员', explicit: '指定接收人' }

function materialAudienceChips(parent, audiences) {
  const row = el('div', 'm-material-audiences')
  row.setAttribute('aria-label', '可见范围')
  const values = Array.isArray(audiences) ? audiences : []
  if (!values.length) row.appendChild(el('span', 'm-muted', '未标注'))
  for (const audience of values) {
    const chip = el('span', 'm-chip m-material-audience', `${audience} · ${materialAudienceLabels[audience] || audience}`)
    chip.dataset.materialAudience = audience
    row.appendChild(chip)
  }
  parent.appendChild(row)
}

function materialList(page, loadPage, signal) {
  const section = el('section')
  section.dataset.materialList = 'true'
  section.appendChild(el('h2', null, '材料'))
  const items = Array.isArray(page?.items) ? page.items : []
  if (!items.length) section.appendChild(el('p', 'm-empty', '暂无材料。'))
  for (const material of items) {
    const card = el('article', 'm-card')
    card.dataset.materialId = material.id || ''
    const title = routeLink(material.title || material.id || '未命名材料', '#/materials/' + encodeURIComponent(material.id))
    title.classList.add('m-material-link')
    const heading = el('h3')
    heading.appendChild(title)
    card.append(heading,
      el('p', 'm-muted', '类型：' + (material.kind || '未知')))
    materialAudienceChips(card, material.audiences)
    section.appendChild(card)
  }
  addNextPage(section, page?.next_cursor, loadPage,
    next => materialList(next, loadPage, signal), signal)
  return section
}

function materialDetail(material) {
  const card = el('section', 'm-card')
  card.dataset.materialDetail = material.id || ''
  card.append(
    el('h2', null, material.title || '材料详情'),
    el('p', 'm-muted', '类型：' + (material.kind || '未知')),
  )
  materialAudienceChips(card, material.audiences)
  const content = String(material.content ?? '')
  const summary = content.length > 280 ? content.slice(0, 280) + '…' : content
  const body = el('p', 'm-material-summary', summary || '（无正文）')
  body.dataset.materialContent = 'true'
  card.append(el('h3', null, '正文摘要'), body)
  return card
}

function materialError(error) {
  const notFound = error?.status === 404
  const notice = el('p', 'm-error', notFound ? '材料不存在或无权访问' : errorText(error))
  notice.setAttribute('role', 'alert')
  notice.dataset.materialError = notFound ? 'not-found' : 'load-failed'
  return notice
}

function sessionMessageDetail(sessionId, state, page, loadMessages, sendMessage, signal) {
  let messages = [...page.items]
  let cursor = page.next_cursor
  const section = el('section')
  section.dataset.sessionDetail = sessionId
  section.append(el('h2', null, '会话消息'), el('p', 'm-muted', sessionId))

  const list = el('section')
  list.setAttribute('aria-label', '消息列表')
  function renderMessages() {
    list.replaceChildren()
    if (!messages.length) list.appendChild(el('p', 'm-empty', '暂无消息。'))
    for (const message of messages) {
      const item = el('article', 'm-card')
      item.dataset.messageId = message.id
      item.append(
        el('p', 'm-muted', formatDateTime(message.created_at)),
        el('p', 'm-session-message', message.content),
      )
      list.appendChild(item)
    }
  }
  renderMessages()

  const pageError = el('p', 'm-error')
  pageError.setAttribute('role', 'alert')
  const older = button('加载更早消息', async () => {
    older.disabled = true
    pageError.textContent = ''
    try {
      const next = await loadMessages(cursor)
      if (signal.aborted) return
      const seen = new Set(messages.map(message => message.id))
      messages.push(...next.items.filter(message => !seen.has(message.id)))
      cursor = next.next_cursor
      older.hidden = !cursor
      renderMessages()
    } catch (error) {
      if (!signal.aborted) pageError.textContent = errorText(error)
    } finally {
      older.disabled = signal.aborted
    }
  }, 'secondary')
  older.hidden = !cursor

  const form = el('form')
  const label = el('label', null, '消息内容')
  const input = el('textarea')
  input.name = 'content'
  input.maxLength = 4096
  input.value = state.draft
  label.appendChild(input)
  const send = el('button', 'm-btn', '发送')
  send.type = 'submit'
  send.disabled = !input.value.trim()
  const notice = el('p', 'm-error')
  notice.setAttribute('role', 'alert')
  const receipt = el('p', 'm-session-message')
  receipt.setAttribute('role', 'status')

  input.addEventListener('input', () => {
    state.draft = input.value
    send.disabled = input.readOnly || !input.value.trim()
    notice.textContent = ''
    receipt.textContent = ''
  })

  form.addEventListener('submit', async event => {
    event.preventDefault()
    const content = input.value
    if (!content.trim() || input.readOnly || signal.aborted) return
    input.readOnly = true
    send.disabled = true
    notice.textContent = ''
    receipt.textContent = ''
    try {
      let idempotencyKey = state.pending.get(content)
      if (!idempotencyKey) {
        idempotencyKey = await newSessionMessageKey(sessionId, content)
        if (signal.aborted) return
        state.pending.set(content, idempotencyKey)
      }
      state.draft = content
      const result = await sendMessage(content, idempotencyKey)
      if (signal.aborted) return
      const message = result?.message
      if (!message?.id) throw new Error('未收到发送回执，请重试。')
      state.pending.delete(content)
      state.draft = ''
      input.value = ''
      messages = [message, ...messages.filter(item => item.id !== message.id)]
      renderMessages()
      receipt.textContent = `已发送，回执 ${message.id}`
    } catch (error) {
      if (signal.aborted) return
      if (error.status === 409) notice.textContent = '消息发送冲突，请编辑内容后重试。'
      else if (error.status === 403) notice.textContent = '只有会话所有者可以发送消息。'
      else notice.textContent = errorText(error)
    } finally {
      input.readOnly = false
      send.disabled = signal.aborted || !input.value.trim()
    }
  })

  form.append(label, send, notice, receipt)
  section.append(list, older, pageError, form)
  return section
}

async function render() {
  if (!session) return renderLogin()
  const [route, query] = location.hash.slice(1).split('?')
  const materialMatch = route.match(/^\/materials(?:\/([^/]+))?$/)
  if (approvalId !== null) {
    approvalView?.abort()
    approvalView = new AbortController()
    const card = el('section', 'm-card')
    shell([topBar(render), card])
    approvalPage(card, api, approvalView.signal, approvalId)
    return
  }
  shell([el('p', 'm-muted', '正在载入…')])
  const reload = () => render()
  const listController = new AbortController()
  approvalView?.abort()
  approvalView = listController
  if (materialMatch) {
    const materialId = materialMatch[1] ? decodeURIComponent(materialMatch[1]) : null
    const { signal } = listController
    const navigation = topBar(reload, materialId ? routeLink('全部材料', '#/materials') : routeLink('随身确认', '#/'))
    try {
      if (materialId) {
        const material = await api.get('/materials/' + encodeURIComponent(materialId), { signal })
        if (!signal.aborted) shell([navigation, materialDetail(material)])
      } else {
        const loadMaterials = cursor => api.get('/materials', { params: { limit: 25, cursor }, signal })
        const page = await loadMaterials(null)
        if (!signal.aborted) shell([navigation, materialList(page, loadMaterials, signal)])
      }
    } catch (error) {
      if (!signal.aborted) shell([navigation, materialError(error)])
    }
    return
  }
  const sessionMatch = route.match(/^\/sessions\/([^/]+)$/)
  if (sessionMatch) {
    const spaceId = new URLSearchParams(query).get('space_id')
    const back = spaceId ? '#/sessions?' + new URLSearchParams({ space_id: spaceId }) : '#/sessions'
    const navigation = routeLink('返回会话列表', back)
    try {
      const sessionId = decodeURIComponent(sessionMatch[1])
      const state = sessionMessageState.get(sessionId) ?? { draft: '', pending: new Map() }
      sessionMessageState.set(sessionId, state)
      const path = `/sessions/${encodeURIComponent(sessionId)}/messages`
      const { signal } = listController
      const loadMessages = cursor => api.get(path, { params: { limit: 25, cursor }, signal })
      const sendMessage = (content, idempotencyKey) => api.post(path, { content }, { signal, idempotencyKey })
      const page = await loadMessages(null)
      if (!signal.aborted) shell([navigation, sessionMessageDetail(sessionId, state, page, loadMessages, sendMessage, signal)])
    } catch (error) {
      if (listController.signal.aborted) return
      if (error instanceof URIError) shell([navigation, el('p', 'm-error', '无效的会话标识。')])
      else shell([navigation, el('p', 'm-error', errorText(error))])
    }
    return
  }
  if (route === '/sessions') {
    const spaceId = new URLSearchParams(query).get('space_id')
    const { signal } = listController
    const navigation = topBar(reload, spaceId ? routeLink('全部会话', '#/sessions') : routeLink('随身确认', '#/'))
    try {
      const userId = session.user?.id ?? (await api.get('/me', { signal })).user.id
      const loadSessions = cursor => api.get('/observe/sessions', {
        params: { user_id: userId, space_id: spaceId, status: 'active', limit: 25, cursor }, signal,
      })
      const page = await loadSessions(null)
      if (!signal.aborted) shell([navigation, sessionPage(page, loadSessions, signal, spaceId)])
    } catch (error) {
      if (!signal.aborted) shell([navigation, el('p', 'm-error', errorText(error))])
    }
    return
  }
  async function loadApprovals(cursor) {
    return api.get('/approvals', { params: { limit: 25, cursor }, signal: listController.signal })
  }
  try {
    const approvals = await loadApprovals(null)
    if (listController.signal.aborted) return
    // 不带 box：既看我发起的（批准/打回），也看指派给我的（停止委派）。
    const [tasks, sessions] = await Promise.all([
      api.get('/member-tasks', { params: { limit: 50 } }),
      api.get('/observe/sessions', { params: { limit: 10 } }).catch(() => ({ items: [] })),
    ])
    const items = Array.isArray(tasks.items) ? tasks.items : []
    const submitted = items.filter(task => task.status === 'submitted')
    const working = items.filter(task => task.status === 'working')
    const rest = items.filter(task => task.status !== 'submitted' && task.status !== 'working')
    const children = [topBar(reload), approvalList(approvals, loadApprovals, reload, listController.signal)]

    children.push(el('h2', null, '待签收'))
    if (!submitted.length) children.push(el('p', 'm-empty', '没有等你签收的任务。'))
    for (const task of submitted) children.push(await taskCard(task, reload))

    children.push(el('h2', null, '进行中'))
    if (!working.length) children.push(el('p', 'm-empty', '没有正在跑的任务。'))
    for (const task of working) children.push(await taskCard(task, reload))

    if (rest.length) {
      children.push(el('h2', null, '最近'))
      for (const task of rest.slice(0, 10)) children.push(taskCard(task, reload, false))
    }

    children.push(el('h2', null, '会话（只读）'))
    if (!sessions.items.length) children.push(el('p', 'm-empty', '暂无可查看的会话。'))
    for (const item of sessions.items) {
      const card = el('article', 'm-card')
      const head = el('h3')
      head.append(item.agent || 'Agent', ' ', el('span', 'm-chip' + (item.ended_at ? '' : ' live'), item.ended_at ? '已结束' : '运行中'))
      card.appendChild(head)
      card.appendChild(el('p', 'm-muted', [item.model, `${item.turn_count ?? 0} 轮`, clock.format(new Date(item.started_at))].filter(Boolean).join(' · ')))
      if (item.status === 'active') {
        const stopNotice = el('p', 'm-error')
        stopNotice.setAttribute('role', 'alert')
        card.appendChild(button('停止会话', async event => {
          const action = event.currentTarget
          if (busy || listController.signal.aborted) return
          busy = true
          action.disabled = true
          stopNotice.textContent = ''
          try {
            await api.post(`/edge/sessions/${encodeURIComponent(item.id)}/stop`, undefined,
              { signal: listController.signal, idempotencyKey: idempotencyKey() })
            if (!listController.signal.aborted) await reload()
          } catch (error) {
            if (!listController.signal.aborted) {
              stopNotice.textContent = errorText(error)
              action.disabled = false
            }
          } finally { busy = false }
        }, 'danger'))
        card.appendChild(stopNotice)
      }
      children.push(card)
    }
    shell(children)
  } catch (error) {
    shell([topBar(reload), el('p', 'm-error', errorText(error))])
  }
}

async function taskCard(task, reload, actionable = true) {
  const card = el('article', 'm-card')
  const head = el('h3')
  head.append(task.title || '未命名任务', ' ')
  head.appendChild(el('span', 'm-chip' + (task.status === 'submitted' ? ' warn' : task.status === 'working' ? ' live' : ''), statusText[task.status] || task.status))
  card.appendChild(head)
  card.appendChild(el('p', 'm-muted', `发起 ${task.issuer_name || task.issuer_id} · 执行 ${task.assignee_name || task.assignee_id}`))
  if (task.updated_at) card.appendChild(el('p', 'm-muted', `更新 ${clock.format(new Date(task.updated_at))}`))
  if (!actionable) return card

  const notice = el('p', 'm-error')
  notice.setAttribute('role', 'alert')

  if (task.status === 'submitted' && Array.isArray(task.actions)) {
    if (task.actions.includes('accept')) {
      card.appendChild(button('批准', () => act(button, async () => {
        await api.post(`/member-tasks/${encodeURIComponent(task.id)}/accept`, {
          revision: task.revision, delivery_version: task.delivery_version,
        }, { idempotencyKey: key() })
        await reload()
      }), 'secondary'))
    }
    if (task.actions.includes('return')) {
      card.appendChild(button('拒绝', () => {
        if (card.querySelector('textarea')) return
        const reason = el('textarea')
        reason.placeholder = '写清要改什么（会原样返回给执行人）'
        reason.maxLength = 1024
        const send = button('确认打回', () => act(send, async () => {
          if (!reason.value.trim()) { notice.textContent = '请填写打回原因。'; return }
          await api.post(`/member-tasks/${encodeURIComponent(task.id)}/return`, {
            revision: task.revision, delivery_version: task.delivery_version, reason: reason.value.trim(),
          }, { idempotencyKey: key() })
          await reload()
        }), 'danger')
        card.append(reason, send)
        reason.focus()
      }, 'danger'))
    }
  }

  if (task.status === 'working') {
    try {
      const grants = await api.get(`/member-tasks/${encodeURIComponent(task.id)}/delegations`, { params: { limit: 10 } })
      const grant = (grants.items || []).find(item => Array.isArray(item.actions) && item.actions.includes('stop'))
      if (grant) {
        card.appendChild(el('p', 'm-muted', `Codex 委派进行中 · 预算 ${grant.budget_milli ?? 0} 毫橡皮`))
        card.appendChild(button('停止', () => act(button, async () => {
          await api.post(`/member-tasks/${encodeURIComponent(task.id)}/delegations/${encodeURIComponent(grant.id)}/stop`,
            { revision: grants.revision }, { idempotencyKey: key() })
          await reload()
        }), 'danger'))
      }
    } catch {
      // 委派信息不可读时保持只读，页面不因单卡失败而整体失败。
    }
  }
  card.appendChild(notice)
  return card
}

async function act(buttonNode, run) {
  if (busy) return
  busy = true
  buttonNode.disabled = true
  try {
    await run()
  } catch (error) {
    const card = buttonNode.closest('.m-card')
    const notice = card?.querySelector('.m-error')
    if (notice) notice.textContent = errorText(error)
    buttonNode.disabled = false
  } finally {
    busy = false
  }
}

logoutButton.addEventListener('click', () => signOut(true))
window.addEventListener('hashchange', () => { void render() })
void render()
