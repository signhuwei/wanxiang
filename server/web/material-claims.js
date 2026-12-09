import { formatDateTime } from './format.js'
import { createLedger } from './ledger.js'
import { button, el } from './panel.js'

const states = new Map([
  ['notified', ['已通知，待领取', 'warn']],
  ['claimed', ['已领取，待校验', 'warn']],
  ['verified', ['已校验', 'ok']],
  ['failed', ['校验失败', 'error']],
  ['expired', ['已过期', '']],
])

export function materialClaimsPage(host, api, signal, deliveryId) {
  if (!/^del_[A-Za-z0-9]+$/.test(deliveryId ?? '')) {
    host.append(el('p', 'error-row', '无效的材料交付编号'))
    return
  }
  const list = createLedger(host, {
    title: '材料领取 · ' + deliveryId,
    signal,
    searchable: false,
    rowKey: 'user_id',
    emptyText: '暂无领取记录',
    columns: [
      { key: 'user_id', title: '接收人' },
      { key: 'state', title: '领取状态', render: row => {
        const [label, style] = states.get(row.state) ?? ['未知状态', '']
        return el('span', 'status ' + style, label)
      } },
      { key: 'claimed_at', title: '领取时间', render: row => formatDateTime(row.claimed_at) },
      { key: 'verified_at', title: '核验时间', render: row => formatDateTime(row.verified_at) },
    ],
    fetchPage: async ({ signal }) => {
      // CONTRACT-PENDING: register an authenticated claims route. Despite :id's name, the key is a del_.
      const { claims } = await api.get('/materials/' + encodeURIComponent(deliveryId) + '/claims', { signal })
      return { items: claims, total: claims.length, next_cursor: null }
    },
  })
  host.querySelector('.toolbar').append(button('刷新领取状态', () => list.reload()))
}
