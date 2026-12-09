import { agentLabel, formatDateTime } from './format.js'
import { createLedger } from './ledger.js'
import { el } from './panel.js'
import { mountTabs } from './policy-controls.js'

const workStatus = new Map([
  ['draft', '草稿'], ['submitted', '待接手'], ['claimed', '已接手'], ['running', '进行中'],
  ['returned', '待签收'], ['accepted', '已签收'], ['blocked', '受阻'], ['cancelled', '已取消'],
])
const sessionStatus = new Map([['active', '进行中'], ['ended', '已结束']])

export function spaceWorkPage(host, api, signal, spaceId) {
  if (!/^spc_[0-9A-HJKMNP-TV-Z]{26}$/.test(spaceId ?? '')) {
    host.append(el('p', 'error-row', '无效的空间编号'))
    return
  }
  const root = el('div', 'policy-tabs-root')
  host.append(root)
  const fetchSpacePage = path => async ({ q, cursor, limit, signal }) => {
    const page = await api.get(path, { params: { space_id: spaceId, q, cursor, limit }, signal })
    if (!page?.items?.every(row => row.space_id === spaceId)) throw new Error('服务端返回的记录不属于当前空间')
    return page
  }
  mountTabs(root, [
    ['items', '工作项', (area, local) => createLedger(area, {
      title: '空间工作项 · ' + spaceId,
      signal: local,
      searchLabel: '查找工作项',
      emptyText: '空间内暂无工作项',
      columns: [
        { key: 'title', title: '工作项' },
        { key: 'workspace_id', title: '执行位置', render: row => row.location?.workspace_id ?? '—' },
        { key: 'device_id', title: '设备', render: row => row.location?.device_id ?? '—' },
        { key: 'status', title: '状态', render: row => workStatus.get(row.status) ?? '未知状态' },
      ],
      fetchPage: fetchSpacePage('/work-items'),
    })],
    ['sessions', '会话', (area, local) => createLedger(area, {
      title: '空间会话 · ' + spaceId,
      signal: local,
      searchLabel: '查找会话',
      emptyText: '空间内暂无会话',
      columns: [
        { key: 'agent', title: 'Agent', render: row => agentLabel(row.agent) },
        { key: 'model', title: '模型', render: row => row.model || '—' },
        { key: 'workspace_id', title: '执行位置' },
        { key: 'device_id', title: '设备' },
        { key: 'status', title: '状态', render: row => sessionStatus.get(row.status) ?? '未知状态' },
        { key: 'last_active_at', title: '最近活动', render: row => formatDateTime(row.last_active_at) },
      ],
      fetchPage: fetchSpacePage('/observe/sessions'),
    })],
  ], signal)
}
