import { button, el } from './panel.js'
import { inputField } from './policy-controls.js'
import { formatDateTime, formatMilli, parseEraserMilli } from './format.js'
import { idempotencyKey } from './idempotency.js'

export async function showTaskDelegations(host, api, task, signal, refresh) {
  const path = '/member-tasks/' + encodeURIComponent(task.id) + '/delegations'
  const notice = el('p', 'notice error')
  notice.setAttribute('role', 'alert')
  let busy = false
  let previous, key
  async function submit(endpoint, body) {
    if (busy) return
    const request = JSON.stringify([endpoint, body])
    if (request !== previous) {
      previous = request
      key = idempotencyKey()
    }
    busy = true
    try {
      await api.post(endpoint, body, { signal, idempotencyKey: key })
      if (host.isConnected && !signal.aborted) refresh()
    } catch (error) {
      if (!signal.aborted) notice.textContent = error.status === 409 ? '任务已更新，请刷新详情后重试。' : error.message
    } finally {
      busy = false
    }
  }
  try {
    const first = await api.get(path, { params: { limit: 10 }, signal })
    if (!host.isConnected || signal.aborted || (!first.total && !first.actions.includes('delegate'))) return
    host.append(el('h3', null, '受管 Agent 委派'), notice)
    if (first.actions.includes('delegate')) {
      const budget = el('input')
      budget.name = 'delegation_budget'
      budget.inputMode = 'decimal'
      const start = button('授权 Codex', () => {
        const milli = parseEraserMilli(budget.value)
        if (!milli || milli < 1) {
          notice.textContent = '请输入大于零的预算，精确到 0.001 粒。'
          budget.focus()
          return
        }
        return submit(path, { revision: first.revision, agent: 'codex', budget_milli: milli })
      })
      host.append(inputField('本次委派预算（粒橡皮）', budget), start)
    }
    const rows = el('div')
    host.append(rows)
    function append(items) {
      for (const grant of items) {
        const card = el('section', 'section')
        const state = grant.result ? '已返回答复' : grant.stopped_at ? '已停止' : grant.device_id ? '已绑定设备' : '待启动'
        card.append(el('strong', null, 'Codex · ' + state), el('div', 'muted', formatDateTime(grant.created_at)),
          el('p', null, '预算 ' + formatMilli(grant.budget_milli) + ' 粒，已用 ' + formatMilli(grant.used_milli)
            + ' 粒，待核销 ' + formatMilli(grant.reserved_milli) + ' 粒。'))
        if (grant.overage_milli) card.append(el('p', 'notice error', '实耗超预算 ' + formatMilli(grant.overage_milli) + ' 粒，需核对。'))
        if (grant.actions.includes('read_result')) {
          const read = button('查看最终答复', async () => {
            read.disabled = true
            try {
              const result = await api.get(path + '/' + encodeURIComponent(grant.id) + '/result', { signal })
              if (signal.aborted || !card.isConnected) return
              const answer = el('p', 'issue-content', result.content)
              read.replaceWith(answer)
              const draft = host.closest('.inline-pane')?.querySelector('textarea[name=content]')
              if (draft && !draft.value) {
                const use = button('填入交付草稿', () => {
                  if (draft.value) { notice.textContent = '已有交付草稿，请手工合并答复。'; return }
                  draft.value = result.content
                  draft.focus()
                  use.remove()
                })
                card.append(use)
              }
            } catch (error) { if (!signal.aborted) notice.textContent = error.message }
            finally { read.disabled = false }
          })
          card.append(read)
        }
        if (grant.actions.includes('launch')) {
          card.append(el('p', null, '在已登录本账号的 Edge 工作目录执行'), el('code', 'issue-content', 'onex run codex --delegation ' + grant.id))
        }
        if (grant.actions.includes('stop')) {
          card.append(button('停止委派', () => submit(path + '/' + encodeURIComponent(grant.id) + '/stop', { revision: first.revision })))
        }
        rows.append(card)
      }
    }
    append(first.items)
    let cursor = first.next_cursor
    if (cursor) {
      const more = button('更早的委派', async () => {
        more.disabled = true
        try {
          const page = await api.get(path, { params: { limit: 10, cursor }, signal })
          if (signal.aborted || !host.isConnected) return
          append(page.items)
          cursor = page.next_cursor
          if (!cursor) more.remove()
        } catch (error) {
          if (!signal.aborted) notice.textContent = error.message
        } finally { more.disabled = false }
      })
      host.append(more)
    }
  } catch (error) {
    if (!signal.aborted && host.isConnected) {
      notice.textContent = '读取 Agent 委派失败：' + error.message
      host.append(notice)
    }
  }
}
