import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withBrowserFixture } from './browser-fixture'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const serverCommit = '698d4483f7443259f17e5c4ccd190af0264f2d82'
type App = Awaited<ReturnType<typeof import('../../../src/server').createServer>>
type Member = Awaited<ReturnType<typeof import('../../../test/member-work-fixture').seedWorkMember>>

// The implementation lines are sibling branches. Run the exact handoff Server
// until its migration lands locally, then use the merged Server automatically.
export async function withSpaceServer(run: (app: App, member: Member) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'onex-space-http-'))
  try {
    let source = repo
    if (!existsSync(join(repo, 'server/migrations/tenant/059_space_attribution.sql'))) {
      const archive = Bun.spawnSync(['git', 'archive', serverCommit, 'server/src', 'server/migrations',
        'server/package.json', 'server/test/member-work-fixture.ts'], { cwd: repo })
      assert.equal(archive.exitCode, 0, archive.stderr.toString())
      const extract = Bun.spawnSync(['tar', '-xf', '-', '-C', dir], { stdin: archive.stdout })
      assert.equal(extract.exitCode, 0, extract.stderr.toString())
      await symlink(join(repo, 'server/node_modules'), join(dir, 'server/node_modules'), 'dir')
      source = dir
    }
    const { createServer } = await import(join(source, 'server/src/server.ts'))
    const { MemoryPresence } = await import(join(source, 'server/src/presence.ts'))
    const { seedTenant } = await import(join(source, 'server/src/seed.ts'))
    const { seedWorkMember } = await import(join(source, 'server/test/member-work-fixture.ts'))
    const app: App = await createServer({ dataDir: join(dir, 'data'), hostname: '127.0.0.1', port: 0,
      tenantCacheSize: 1, heartbeatMs: 15000, commit: 'space-browser', codeSecret: crypto.randomUUID(), presence: new MemoryPresence() })
    try {
      const { tenantId } = await seedTenant(app.store, { target: 'owner@space.test' })
      await run(app, await seedWorkMember(app.store, tenantId, 'space-member'))
    } finally {
      await app.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function withSpaceBrowser(run: (fixture: {
  app: App; member: Member; page: import('playwright').Page; origin: string;
  api: (path: string, method?: string, body?: object, status?: number) => Promise<any>;
}) => Promise<void>) {
  await withSpaceServer(async (app, member) => {
    const login = await fetch(new URL('/v1/auth/password-login', app.server.url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: member.tenant, username: member.username, password: member.password, kind: 'web' }),
    })
    assert.equal(login.status, 200)
    const { token } = await login.json() as { token: string }
    const api = async (path: string, method = 'GET', body?: object, status = 200) => {
      const response = await fetch(new URL('/v1' + path, app.server.url), { method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: body && JSON.stringify(body) })
      const data = await response.json()
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`)
      return data
    }
    const me = await api('/me')
    await withBrowserFixture((request, url) => fetch(new URL(url.pathname + url.search, app.server.url), {
      method: request.method, headers: request.headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
    }), async (browser, origin) => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      page.setDefaultTimeout(8000)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.addInitScript(session => localStorage.setItem('onex.session', JSON.stringify(session)), { ...me, token })
      await run({ app, member, page, origin, api })
      assert.deepEqual(errors, [])
    })
  })
}
