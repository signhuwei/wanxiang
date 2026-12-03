import { button, el } from './panel.js'
import { inputField } from './policy-controls.js'
import { agentLabel, formatDateTime } from './format.js'

export function pagedChoice(host, label, signal, fetchPage, describe, onChange = () => {}) {
  const choice = el('select'), status = el('p', 'muted')
  status.setAttribute('role', 'status')
  choice.add(new Option('请选择', ''))
  const rows = new Map()
  let cursor
  const more = button('读取更多', () => load(), 'link')
  choice.onchange = () => onChange(rows.get(choice.value))
  host.append(inputField(label, choice, true), status, more)
  async function load() {
    more.disabled = true
    more.hidden = true
    status.textContent = '正在读取…'
    try {
      const page = await fetchPage(cursor)
      if (signal.aborted) return
      for (const item of page.items) {
        const option = describe(item)
        if (!option || rows.has(option[0])) continue
        rows.set(option[0], item)
        choice.add(new Option(option[1], option[0]))
      }
      cursor = page.next_cursor
      status.textContent = rows.size ? '' : '暂无可选项'
      more.hidden = !cursor
      more.textContent = '读取更多'
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error.message
      more.textContent = '重试读取'
      more.hidden = false
    } finally { more.disabled = false }
  }
  void load()
  return choice
}

function messageText(event) {
  return typeof event.payload?.content === 'string' && !event.payload.system_injected ? event.payload.content : ''
}

export function caveSource(host, api, session, signal, maxExcerpt) {
  const sessions = el('div'), messages = el('div'), selection = el('div')
  host.append(sessions, messages, selection)
  let sessionId, selected, eventsController, excerpt
  pagedChoice(sessions, '来源会话', signal, cursor => api.get('/observe/sessions', {
    params: { user_id: session.user.id, cursor, limit: 30 }, signal
  }), row => row.user_id === session.user.id && row.actions.includes('read_content') && row.actions.includes('share')
    ? [row.id, [agentLabel(row.agent), formatDateTime(row.started_at), row.model, row.device_id].filter(Boolean).join(' · ')]
    : null, row => {
      eventsController?.abort()
      sessionId = row?.id
      selected = excerpt = undefined
      messages.replaceChildren()
      selection.replaceChildren()
      if (!row) return
      eventsController = new AbortController()
      const local = AbortSignal.any([signal, eventsController.signal])
      pagedChoice(messages, '来源消息', local, cursor => api.get('/observe/sessions/' + encodeURIComponent(row.id) + '/events', {
        params: { cursor, limit: 40 }, signal: local
      }), event => {
        if (!['user_message', 'assistant_message'].includes(event.kind) || !messageText(event).trim()) return null
        const speaker = event.kind === 'user_message' ? '我' : '助手'
        return [String(event.seq), speaker + ' · ' + messageText(event).slice(0, 60)]
      }, event => {
        selected = event
        excerpt = undefined
        selection.replaceChildren()
        if (!event) return
        const original = el('textarea')
        original.readOnly = true
        original.value = messageText(event)
        excerpt = el('textarea')
        excerpt.maxLength = maxExcerpt
        selection.append(inputField('来源消息正文', original, true),
          button('采用所选文字', () => {
            excerpt.value = original.value.slice(original.selectionStart, original.selectionEnd)
            excerpt.dispatchEvent(new Event('input', { bubbles: true }))
          }, 'link'), inputField('向洞天成员分享的摘录', excerpt, true))
      })
    })
  return () => {
    const text = excerpt?.value.trim()
    if (!text || !selected || !messageText(selected).includes(text)) throw new Error('请从所选消息中摘录连续原文')
    if (text.length > maxExcerpt) throw new Error('摘录最多 ' + maxExcerpt + ' 字符')
    return { session_id: sessionId, seq: selected.seq, excerpt: text }
  }
}
