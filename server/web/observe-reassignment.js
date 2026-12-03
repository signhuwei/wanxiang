import { createLedger } from './ledger.js'
import { el, button } from './panel.js'
import { idempotencyKey } from './idempotency.js'
import { showToast } from './toast.js'

export function reassignmentColumn(open) {
  return {
    title: '空间归属',
    render(session) {
      if (!session.actions?.includes('reassign_workspace')) return '—'
      return button('重归档', event => {
        event.stopPropagation()
        open(session)
      }, 'link')
    },
    update(current, next) { current.onclick = next.onclick }
  }
}

export function reassignmentPanel(pane, api, session, signal, refresh) {
  const path = '/observe/sessions/' + encodeURIComponent(session.id)
  const choice = el('span', 'muted', '请选择目标工作空间')
  const notice = el('span', 'muted')
  const confirm = button('确认重归档', save, 'primary')
  confirm.disabled = true
  pane.foot.append(choice, notice, confirm)
  pane.body.classList.add('child-ledger')
  let target, key, saving = false, conflicted = false
  createLedger(pane.body, {
    title: '目标工作空间', searchLabel: '查询空间名称或 ID', openLabel: '选择', signal,
    columns: [{ key:'display_name', title:'工作空间' }, { key:'id', title:'空间 ID' }, { key:'device_id', title:'设备 ID' }],
    fetchPage: ({ q, cursor, limit, signal }) => api.get(path + '/workspace-options', { params:{q,cursor,limit}, signal }),
    onOpen: item => {
      if (saving || conflicted) return
      if (item.id !== target?.id) key = idempotencyKey()
      target = item
      choice.textContent = '目标：' + item.display_name + ' · ' + item.id
      notice.textContent = ''
      confirm.disabled = false
    }
  })
  async function save() {
    if (!target || saving || conflicted) return
    saving = true
    confirm.disabled = true
    pane.body.inert = true
    notice.textContent = ''
    try {
      await api.put(path + '/workspace', { workspace_id: target.id, revision: session.revision }, { idempotencyKey:key, signal })
      if (signal.aborted) return
      pane.close()
      refresh()
      showToast('会话已归入' + target.display_name)
    } catch (e) {
      if (signal.aborted) return
      if (e.status === 409) {
        conflicted = true
        notice.textContent = '会话已变更，请返回列表并重新选择目标。'
        refresh()
      } else {
        notice.textContent = e.message
      }
    } finally {
      saving = false
      pane.body.inert = conflicted
      confirm.disabled = conflicted
    }
  }
}
