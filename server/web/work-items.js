// 工作项控制面：收件箱、审批页、我的 Edge 列表
// W2 验收：使用只读 Server 接口与本地 fixture

import { createLedger } from './ledger.js'
import { detailPanel, el, button } from './panel.js'
import { formatDateTime } from './format.js'
import { deliveryStatusText, notApplicableText, conflictReasonText } from './bus-status.js'
import { idempotencyKey } from './idempotency.js'

// 我的 Edge 列表
export function edgeListPage(host, api, signal) {
  const list = createLedger(host, {
    title: '我的 Edge 设备',
    signal,
    searchLabel: '查找设备',
    emptyText: '暂无设备',
    columns: [
      { key: 'name', title: '设备名' },
      { key: 'os', title: '系统' },
      { key: 'edge_version', title: 'Edge 版本' },
      { key: 'last_contact_at', title: '最近联络', render: d => formatDateTime(d.last_contact_at) },
      { key: 'instance_count', title: '实例数' }
    ],
    fetchPage: ({ q, cursor, limit, signal }) =>
      api.get('/edges', { params: { q, cursor, limit }, signal }),
    onOpen: item => openEdgeDetail(host, api, signal, list, item)
  })
}

function openEdgeDetail(host, api, signal, list, item) {
  const open = detailPanel(host, () => list)
  open(item.name, async pane => {
    const device = await api.get('/edges/' + encodeURIComponent(item.id), { signal })
    if (signal.aborted) return

    pane.body.append(
      el('p', null, `${device.os} ${device.arch} · Edge ${device.edge_version}`),
      el('p', 'muted', '最近联络：' + formatDateTime(device.last_contact_at)),
      el('p', null, `当前实例数：${device.instance_count || 0}`)
    )

    if (device.actions?.includes('list_instances')) {
      const instances = el('section')
      pane.body.append(el('h3', null, '运行实例'), instances)
      // 实例列表由 W2 后续补充
    }
  })
}

// 收件箱
export function inboxPage(host, api, signal) {
  const list = createLedger(host, {
    title: '收件箱',
    signal,
    searchLabel: '查找消息',
    emptyText: '暂无收件',
    columns: [
      { key: 'kind', title: '类型', render: m => kindLabel(m.kind) },
      { key: 'summary', title: '摘要' },
      { key: 'from_name', title: '来源' },
      { key: 'received_at', title: '接收时间', render: m => formatDateTime(m.received_at) },
      { key: 'deadline', title: '截止时间', render: m => formatDateTime(m.deadline) }
    ],
    fetchPage: ({ q, cursor, limit, signal }) =>
      api.get('/inbox', { params: { q, cursor, limit }, signal }),
    onOpen: item => openInboxMessage(host, api, signal, list, item)
  })
}

function kindLabel(kind) {
  const labels = { notice: '通知', task: '任务', result: '结果', approval: '批准请求' }
  return labels[kind] || kind
}

function openInboxMessage(host, api, signal, list, item) {
  const open = detailPanel(host, () => list)
  open(item.summary, async pane => {
    const notice = el('p', 'notice error')
    notice.setAttribute('role', 'alert')
    pane.body.append(notice)

    const message = await api.get('/inbox/' + encodeURIComponent(item.message_id), { signal })
    if (signal.aborted) return

    // 读取正文记审计
    pane.body.append(
      el('p', 'muted', `${kindLabel(message.kind)} · 来自 ${message.from_name}`),
      el('p', 'muted', '接收时间：' + formatDateTime(message.received_at))
    )
    if (message.deadline) {
      pane.body.append(el('p', 'muted', '截止时间：' + formatDateTime(message.deadline)))
    }
    if (message.content) {
      pane.body.append(el('h3', null, '正文'), el('p', 'issue-content', message.content))
    }

    if (message.delivery_status) {
      const status = deliveryStatusText(message.delivery_status)
      pane.body.append(el('p', null, '投递状态：' + status))
    }

    if (message.actions?.includes('ack')) {
      const ack = button('标记已读', async () => {
        ack.disabled = true
        try {
          await api.post('/inbox/ack', { message_ids: [message.message_id] }, { signal })
          if (!signal.aborted) {
            pane.close()
            list.reloadInBackground()
          }
        } catch (error) {
          if (!signal.aborted) notice.textContent = error.message
        } finally {
          ack.disabled = false
        }
      }, 'primary')
      pane.foot.append(ack)
    }
  })
}

// 审批页
export function approvalPage(host, api, signal, approvalId) {
  host.classList.add('page')
  const notice = el('p', 'notice error')
  notice.setAttribute('role', 'alert')
  host.append(notice)

  const toolbar = el('div', 'toolbar')
  toolbar.append(el('h1', null, '批准请求'))
  host.append(toolbar)

  const content = el('div', 'table-scroll')
  host.append(content)

  loadApproval(content, notice, api, signal, approvalId)
}

async function loadApproval(container, notice, api, signal, approvalId) {
  try {
    const approval = await api.get('/approvals/' + encodeURIComponent(approvalId), { signal })
    if (signal.aborted) return

    container.append(
      el('p', null, `请求类型：${approval.request_type || '未知'}`),
      el('p', 'muted', '请求时间：' + formatDateTime(approval.requested_at))
    )

    if (approval.context) {
      container.append(el('h3', null, '请求内容'), el('p', 'issue-content', approval.context))
    }

    // 显示"已决定"与"宿主已采用"两个不同状态
    if (approval.decision) {
      const recordedAt = formatDateTime(approval.decision.recorded_at)
      const decisionText = approval.decision.decision === 'allow_once' ? '已同意' : '已拒绝'
      container.append(el('p', null, `你的决定：${decisionText} · ${recordedAt}`))

      if (approval.decision.effective) {
        container.append(el('p', 'notice', '宿主已采用'))
      } else {
        container.append(el('p', 'muted', '等待宿主采用'))
      }
    } else if (approval.actions?.includes('decide')) {
      // 只用 apr_ 句柄；不用 request_id 作为跨端地址
      const decide = async (decision) => {
        notice.textContent = ''
        try {
          await api.post('/approvals/' + encodeURIComponent(approvalId) + '/decide', {
            decision,
            expected_revision: approval.revision,
            op_key: idempotencyKey()
          }, { signal })
          if (signal.aborted) return
          container.textContent = ''
          loadApproval(container, notice, api, signal, approvalId)
        } catch (error) {
          if (!signal.aborted) {
            if (error.code === 'conflict' && error.detail?.reason === 'already_decided') {
              notice.textContent = '已有决定：' + (error.detail.decision || '未知')
            } else {
              notice.textContent = error.message
            }
          }
        }
      }

      const allow = button('同意', () => decide('allow_once'), 'primary')
      const deny = button('拒绝', () => decide('deny'))
      container.append(allow, deny)
    }
  } catch (error) {
    if (!signal.aborted) {
      notice.textContent = error.message
    }
  }
}

// W2.4: 停止实例 - 先展示 impact 的影响范围与 impact_revision
export async function showInstanceStop(host, api, signal, instanceId) {
  const notice = el('p', 'notice error')
  notice.setAttribute('role', 'alert')
  host.append(notice)

  try {
    // 先预览影响
    const impact = await api.get('/instances/' + encodeURIComponent(instanceId) + '/impact', { signal })
    if (signal.aborted) return

    host.append(
      el('h3', null, '停止实例影响预览'),
      el('p', null, `影响修订：${impact.impact_revision}`),
      el('p', null, `受影响会话数：${impact.affected_sessions?.length || 0}`),
      el('p', null, `受影响运行数：${impact.affected_runs?.length || 0}`),
      el('p', null, `进行中请求数：${impact.in_flight?.length || 0}`)
    )

    if (impact.affected_sessions?.length) {
      const sessions = el('ul')
      for (const s of impact.affected_sessions.slice(0, 5)) {
        sessions.append(el('li', null, s.session_id))
      }
      host.append(el('h4', null, '受影响会话'), sessions)
    }

    const stop = button('确认停止', async () => {
      stop.disabled = true
      try {
        await api.post('/instances/' + encodeURIComponent(instanceId) + '/stop', {
          generation: impact.generation,
          impact_revision: impact.impact_revision,
          op_key: idempotencyKey()
        }, { signal })
        if (!signal.aborted) {
          notice.className = 'notice'
          notice.textContent = '停止请求已受理'
        }
      } catch (error) {
        if (!signal.aborted) {
          if (error.code === 'conflict' && error.detail?.reason === 'stale_impact') {
            notice.textContent = '影响范围已变化，请重新预览'
          } else {
            notice.textContent = error.message
          }
        }
      } finally {
        stop.disabled = false
      }
    }, 'primary')

    host.append(stop)
  } catch (error) {
    if (!signal.aborted) {
      notice.textContent = error.message
    }
  }
}
