import { test, expect } from 'bun:test'
import { JSDOM } from 'jsdom'

// 材料详情页 audiences 展示（Server 74ebee4/ffa941d 起，材料响应含 audiences 标签数组）

function setup() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="host"></div></body></html>', { url: 'http://localhost/' })
  global.document = dom.window.document
  global.Node = dom.window.Node
  global.HTMLElement = dom.window.HTMLElement
  return dom.window.document.querySelector('#host')
}

function fixtureApi(material) {
  const { createApi } = require('../api.js')
  return createApi({
    baseUrl: '/v1',
    fetchImpl: async () => new Response(JSON.stringify(material), { headers: { 'Content-Type': 'application/json' } })
  })
}

const { materialDetailPage } = await import('../material-detail.js')

test('material detail renders audience labels in lexical order', async () => {
  const host = setup()
  const api = fixtureApi({
    id: 'mat_01',
    title: '联验材料',
    revision: 3,
    created_at: '2026-12-09T08:00:00Z',
    content: '正文内容',
    audiences: ['cave_members', 'explicit', 'private']
  })
  await materialDetailPage(host, api, new AbortController().signal, 'mat_01')
  const line = host.querySelector('[data-material-audiences]')
  expect(line).not.toBeNull()
  expect(line.dataset.materialAudiences).toBe('cave_members,explicit,private')
  expect(line.textContent).toContain('洞天成员')
  expect(line.textContent).toContain('指定接收人')
  expect(line.textContent).toContain('仅本人')
})

test('material detail omits audience line when audiences absent', async () => {
  const host = setup()
  const api = fixtureApi({
    id: 'mat_02',
    title: '旧材料',
    revision: 1,
    created_at: '2026-12-09T08:00:00Z',
    content: '正文内容'
  })
  await materialDetailPage(host, api, new AbortController().signal, 'mat_02')
  expect(host.querySelector('[data-material-audiences]')).toBeNull()
})

test('unknown audience label falls back to raw value', async () => {
  const host = setup()
  const api = fixtureApi({
    id: 'mat_03',
    title: '新材料',
    revision: 1,
    created_at: '2026-12-09T08:00:00Z',
    content: '正文',
    audiences: ['future_label']
  })
  await materialDetailPage(host, api, new AbortController().signal, 'mat_03')
  const line = host.querySelector('[data-material-audiences]')
  expect(line.textContent).toContain('future_label')
})
