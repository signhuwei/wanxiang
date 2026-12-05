import { createLedger } from './ledger.js'
import { button, detailPanel, el } from './panel.js'
import { formatDateTime } from './format.js'

export function directoryPage(host, api, signal) {
  const base = '/lntn/directories'
  let list
  const open = detailPanel(host, () => list, { live: true })
  function browse(device) {
    open(device.name + ' · 目录候选', pane => {
      const local = AbortSignal.any([signal, pane.signal])
      const status = el('p', 'muted')
      const folders = el('section')
      pane.body.append(status, folders)
      const expiry = Date.parse(device.expires_at)
      const expired = () => {
        folders.replaceChildren()
        status.textContent = '这份目录快照已过期，请在目标设备重新发布。'
        list.reloadInBackground()
      }
      const timer = setTimeout(expired, Math.max(0, expiry - Date.now()))
      local.addEventListener('abort', () => clearTimeout(timer), { once: true })
      createLedger(folders, {
        title: device.root_name, signal: local, searchable: false, rowKey: 'relative_path', emptyText: '没有可选子目录',
        columns: [{ key: 'relative_path', title: '相对发布目录的路径' }],
        fetchPage: async ({ cursor, limit, signal }) => {
          const page = await api.get(base + '/' + encodeURIComponent(device.device_id), {
            params: { snapshot_id: device.snapshot_id, cursor, limit }, signal
          }).catch(error => {
            if ([401, 403, 404, 409].includes(error.status) && !signal.aborted) {
              folders.replaceChildren()
              status.textContent = '这份目录快照已不可用，请返回并刷新设备列表。'
              list.reloadInBackground()
            }
            throw error
          })
          if (!signal.aborted && Date.now() < expiry) {
            status.textContent = (page.online ? '设备在线' : '设备离线') + ' · 采集于 ' +
              formatDateTime(page.captured_at) + ' · 有效至 ' + formatDateTime(page.expires_at)
          }
          return page
        }
      })
    })
  }
  list = createLedger(host, {
    title: '我的设备目录', signal, searchable: false, rowKey: 'device_id', emptyText: '暂无设备',
    columns: [{ key: 'name', title: '设备' }, { key: 'os', title: '系统' }, { key: 'device_id', title: 'Edge ID' },
      { key: 'online', title: '连接', render: d => d.online ? '在线' : '离线' },
      { key: 'root_name', title: '发布目录', render: d => d.root_name || '无有效快照' },
      { key: 'captured_at', title: '采集时间', render: d => d.captured_at ? formatDateTime(d.captured_at) : '—' }],
    fetchPage: ({ cursor, limit, signal }) => api.get(base, { params: { cursor, limit }, signal }),
    onOpen: browse, openAction: 'browse', openLabel: '查看目录'
  })
  host.querySelector('.toolbar').append(button('返回我的工作', () => { location.hash = '#/tenant/work' }),
    button('刷新设备', () => list.reload()))
  host.append(el('p', 'muted', '在目标 Edge 运行 onex lntn directories publish <目录>，即可查看其直接子目录。快照有效期为 15 分钟。'))
}
