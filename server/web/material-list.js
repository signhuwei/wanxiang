import { createLedger } from './ledger.js'
import { formatDateTime, formatMaterialAudiences } from './format.js'

const viewOptions = [
  { value: 'all', label: '全部材料' },
  { value: 'stash', label: '私人宝地' },
  { value: 'memory', label: '项目记忆' },
]
const audienceOptions = [
  { value: '', label: '全部受众' },
  ...['private', 'cave_members', 'explicit'].map(value => ({
    value, label: value + ' · ' + formatMaterialAudiences([value]),
  })),
]

function matches(item, { view, audience }, q) {
  const audiences = item.audiences ?? []
  if (view === 'stash' && !audiences.includes('private')) return false
  if (view === 'memory' && (item.role !== 'memory' || !audiences.includes('cave_members'))) return false
  if (audience && !audiences.includes(audience)) return false
  if (!q) return true
  return [item.id, item.title, item.role, item.cave_id, ...audiences].join(' ').toLowerCase().includes(q)
}

export function materialListPage(host, api, signal, params = new URLSearchParams()) {
  createLedger(host, {
    title: '材料',
    signal,
    searchLabel: '查找材料',
    emptyText: '暂无符合条件的材料',
    filters: [
      { key: 'view', label: '视图', options: viewOptions, value: params.get('material_view') ?? 'all' },
      { key: 'audience', label: '受众', options: audienceOptions, value: params.get('audience') ?? '' },
    ],
    columns: [
      { key: 'title', title: '材料名称', render: item => {
        const link = document.createElement('a')
        link.href = '#/materials/' + encodeURIComponent(item.id)
        link.textContent = item.title || item.id
        return link
      } },
      { key: 'role', title: '类型', render: item => item.role === 'memory' ? '项目记忆' : '材料' },
      { key: 'audiences', title: '受众', render: item => formatMaterialAudiences(item.audiences) || '未标注' },
      { key: 'revision', title: '修订' },
      { key: 'created_at', title: '创建时间', render: item => formatDateTime(item.created_at) },
    ],
    fetchPage: async ({ q, filters, cursor, limit, signal: requestSignal }) => {
      const filtered = Boolean(q || filters.audience || filters.view === 'stash' || filters.view === 'memory')
      const query = q.toLowerCase()
      do {
        const page = await api.get('/materials', { params: { cursor, limit }, signal: requestSignal })
        if (!filtered) return { ...page, items: (page.items ?? []).map(({ content, ...item }) => item) }
        const items = (page.items ?? []).filter(item => matches(item, filters, query))
          .map(({ content, ...item }) => item)
        if (items.length || !page.next_cursor) return { items, total: null, next_cursor: page.next_cursor }
        // The API cannot filter by audience or role. Advance past pages without matches.
        cursor = page.next_cursor
      } while (!requestSignal.aborted)
    },
  })
}
