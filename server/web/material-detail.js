import { formatDateTime } from './format.js'

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export async function materialDetailPage(host, api, signal, materialId) {
  host.replaceChildren(el('p', 'muted', '正在读取材料…'))
  try {
    const material = await api.get('/materials/' + encodeURIComponent(materialId), { signal })
    if (signal.aborted) return
    const detail = el('section', 'material-detail')
    detail.dataset.materialDetail = material.id
    detail.append(
      el('h1', null, material.title || '材料详情'),
      el('p', 'muted', `修订 ${material.revision} · ${formatDateTime(material.created_at)}`),
    )
    if (Array.isArray(material.audiences) && material.audiences.length) {
      const labels = { private: '仅本人', cave_members: '洞天成员', explicit: '指定接收人' }
      const text = material.audiences.map(a => labels[a] ?? a).join('、')
      const audience = el('p', 'muted')
      audience.dataset.materialAudiences = material.audiences.join(',')
      audience.textContent = '可见范围：' + text
      detail.appendChild(audience)
    }
    const body = el('article', 'material-content', material.content ?? '（无正文）')
    body.dataset.materialContent = 'true'
    detail.appendChild(body)
    host.replaceChildren(detail)
  } catch (error) {
    if (signal.aborted) return
    const message = error.status === 404 ? '材料不存在或无权访问。' : '材料读取失败，请稍后重试。'
    const notice = el('p', 'error-row', message)
    notice.setAttribute('role', 'alert')
    notice.dataset.materialError = error.status === 404 ? 'not-found' : 'load-failed'
    host.replaceChildren(notice)
  }
}
