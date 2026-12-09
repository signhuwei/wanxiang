import { chromium } from 'playwright'

const webRoot = new URL('../../', import.meta.url)
const harness = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<link rel="stylesheet" href="/app.css"><main id="fixture"></main>
<script type="module">
import { createApi } from '/api.js'
import * as views from '/work-items.js'
window.mount = (view, id) => views[view](document.getElementById('fixture'), createApi(), new AbortController().signal, id)
</script></html>`

export async function withBrowserFixture(
  handle: (request: Request, url: URL) => Response | Promise<Response>,
  run: (browser: Awaited<ReturnType<typeof chromium.launch>>, origin: string) => Promise<void>,
) {
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/v1/')) return handle(request, url)
      if (url.pathname === '/') return new Response(harness, { headers: { 'Content-Type': 'text/html' } })
      if (!/^\/(?:mock\/)?[\w-]+\.(?:html|js|css|png)$/.test(url.pathname) && url.pathname !== '/m') {
        return new Response(null, { status: 404 })
      }
      const file = Bun.file(new URL(url.pathname === '/m' ? 'm.html' : url.pathname.slice(1), webRoot))
      return await file.exists() ? new Response(file) : new Response(null, { status: 404 })
    },
  })
  try {
    const browser = await chromium.launch({ channel: 'chrome' })
    try {
      await run(browser, server.url.origin)
    } finally {
      await browser.close()
    }
  } finally {
    server.stop(true)
  }
}

export function problem(status: number, code: string, detail?: object) {
  return Response.json({ error: { code, detail } }, { status })
}
