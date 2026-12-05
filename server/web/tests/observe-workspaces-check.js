// Run the production hash route in Chrome against the workspace and SSE contracts.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const origin = 'http://onex-observe.test'
const tenant = { id: 'tenant', name: '浏览器夹具' }, user = { id: 'member-a', name: '测试成员' }
const identity = { tenant, user, role: 'owner', actions: [] }
const start = '2026-12-01T02:00:00.000Z'
function session(id, workspace, agent, device, member, canRead = true) {
  return { id, workspace, agent, device_id: device, user_id: member, started_at: start,
    ended_at: null, model: 'fixture-model', cost_milli: 12, input_tokens: 3, output_tokens: 2,
    cache_read_tokens: 0, cache_write_tokens: 0, actions: canRead ? ['read','read_content'] : ['read'] }
}

const spaceA = 'wsp_' + 'a'.repeat(32), spaceB = 'wsp_' + 'b'.repeat(32)
const otherSpace = i => 'wsp_' + i.toString(16).padStart(32, '0')
const records = [
  session('native-a', spaceA, 'codex', 'device-a', 'member-a'),
  session('native-b', spaceA, 'claude-code', 'device-a', 'member-a'),
  session('native-c', spaceB, 'codex', 'device-b', 'member-b'),
  { ...session('archived', 'unassigned', 'kimi-code', 'device-b', 'member-b', false), ended_at: start },
  { ...session('assign-me', 'unassigned', 'codex', 'device-a', 'member-a', false), revision:3, actions:['read','reassign_workspace'] }
]
for (let i = 0; i < 52; i++) {
  records.push(session('more-' + i, spaceA, 'workbuddy', 'device-a', 'member-a'))
  records.push(session('other-' + i, otherSpace(i), 'codex', 'device-b', 'member-b'))
}
const calls = [], moves = []
let tree = false
const moveTarget = { id:spaceA, display_name:'同名项目', device_id:'device-a', actions:['read'] }
const options = Array.from({length:50}, (_,i) => ({...moveTarget, id:otherSpace(i + 100), display_name:'备选空间'})).concat(moveTarget)
const events = [{ seq: 7, kind: 'tool_call', payload: {tool:'Read', input:{cwd:'/nested'}}, at: start }]
function result(rows, params) {
  const offset = Number(params.get('cursor')?.split('-')[1] || 0), limit = Number(params.get('limit'))
  return { items: rows.slice(offset, offset + limit), total: rows.length,
    next_cursor: offset + limit < rows.length ? 'offset-' + (offset + limit) : null }
}

const browser = await chromium.launch({ channel:'chrome', args:['--disable-gpu','--no-proxy-server'] })
try {
  const page = await browser.newPage({ baseURL: origin, timezoneId: 'Asia/Shanghai', viewport: { width:1280, height:720 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(saved => {
    localStorage.setItem('onex.session', JSON.stringify(saved))
    const fetchOriginal = window.fetch.bind(window)
    window.fetch = (url, opts) => {
      if (url !== '/v1/observe/stream') return fetchOriginal(url, opts)
      const stream = new ReadableStream({ start(controller) {
        window.emitSummary = summary => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(summary) + '\n\n'))
        opts.signal.addEventListener('abort', () => controller.close(), {once:true})
      } })
      return Promise.resolve(new Response(stream, {headers:{'Content-Type':'text/event-stream'}}))
    }
  }, { ...identity, token:'fixture-scoped' })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), path = url.pathname
    if (url.origin !== origin) return route.abort()
    if (!path.startsWith('/v1/')) {
      const name = path === '/' ? '/index.html' : path
      if (!/^\/(?:mock\/)?[a-zA-Z0-9_-]+\.(?:html|js|css)$/.test(name)) return route.abort()
      const file = Bun.file(new URL('..' + name, import.meta.url))
      return route.fulfill({contentType:file.type,body:await file.text()})
    }
    if (path === '/v1/me') return route.fulfill({json:identity})
    const params = url.searchParams
    calls.push({path, params:Object.fromEntries(params)})
    const matching = records.filter(s => ['agent','device_id','user_id'].every(key => !params.has(key) || params.get(key) === s[key]) &&
      (!params.has('started_from') || s.started_at >= params.get('started_from')) &&
      (!params.has('started_to') || s.started_at < params.get('started_to')) &&
      (!params.has('status') || params.get('status') === (s.ended_at ? 'ended' : 'active')))
    if (path.endsWith('/assign-me/workspace-options')) return route.fulfill({json:result(options,params)})
    if (path.endsWith('/assign-me/workspace')) {
      const item = records.find(r => r.id === 'assign-me'), request = route.request()
      moves.push({ key:request.headers()['idempotency-key'], body:request.postDataJSON(), method:request.method() })
      if (moves.length === 1) {
        item.revision++
        return route.fulfill({status:409,json:{error:{code:'conflict',message:'版本已变更'}}})
      }
      item.workspace = moveTarget.id
      item.revision = 5
      if (moves.length === 2) return route.abort('failed')
      return route.fulfill({json:{id:item.id,workspace_id:item.workspace,revision:item.revision}})
    }
    let rows = []
    if (path === '/v1/observe/workspaces') {
      const spaces = new Map()
      for (const s of matching) {
        if (!spaces.has(s.workspace)) spaces.set(s.workspace, { id:s.workspace,
          display_name:s.workspace === 'unassigned' ? '未关联工作空间' : '同名项目',
          device_id:s.workspace === 'unassigned' ? null : s.device_id, session_count:0, last_active_at:start, actions:['read'] })
        spaces.get(s.workspace).session_count++
      }
      rows = [...spaces.values()]
      if (tree) {
        const parents = new Map([[otherSpace(0),spaceA],[otherSpace(1),otherSpace(0)]])
        for (const workspace of rows) {
          workspace.child_count = [...parents.values()].filter(parent => parent === workspace.id).length
          if (workspace.child_count) workspace.actions.push('read_child_workspaces')
        }
        rows = rows.filter(workspace => (parents.get(workspace.id) ?? 'root') === params.get('parent_workspace_id'))
      }
    } else if (path === '/v1/observe/sessions') {
      rows = matching.filter(s => !params.has('workspace_id') || s.workspace === params.get('workspace_id'))
    } else if (path === '/v1/observe/sessions/native-a/events') {
      rows = events.filter(e => e.seq > Number(params.get('after_seq')))
    } else if (path === '/v1/observe/people') {
      rows = [{ user_id:user.id, name:user.name, session_count:54, last_active_at:start, actions:['read'] }]
    }
    await route.fulfill({json:result(rows, params)})
  })
  const row = id => page.locator('tr[data-key="' + id + '"]')
  const btn = label => page.getByRole('button',{name:label,exact:true})
  const bodyReads = () => calls.filter(c => c.path.endsWith('/events'))
  const listParams = name => calls.filter(c => c.path === '/v1/observe/' + name).at(-1)?.params
  await page.goto('/#/tenant/observe')
  await page.getByRole('heading',{name:'工作空间台账'}).waitFor()
  await row(spaceA).getByText('54',{exact:true}).waitFor()
  await btn('下一页').click()
  await row(otherSpace(51)).waitFor()
  assert.equal(listParams('workspaces').cursor,'offset-50')
  await btn('上一页').click()
  await row(spaceB).getByText('device-b').click()
  await row('native-c').waitFor()
  assert.equal(await row('native-a').count(),0)
  await row('unassigned').click()
  await row('archived').getByText('无正文查看权限，可请户主开放').waitFor()
  await row('archived').click()
  assert.equal(bodyReads().length,0)
  assert.equal(listParams('sessions').workspace_id,'unassigned')
  await row(spaceA).click()
  await row('native-a').getByText('Codex',{exact:true}).waitFor()
  await row('native-b').getByText('Claude Code',{exact:true}).waitFor()
  await page.locator('.child-ledger').getByRole('button',{name:'下一页'}).click()
  await row('more-51').waitFor()
  assert.equal(listParams('sessions').cursor,'offset-50')
  await page.locator('.child-ledger').getByRole('button',{name:'上一页'}).click()
  await row('native-a').getByRole('button').click()
  await page.getByText('查看工具输入').click()
  await page.getByText(/"cwd": "\/nested"/).waitFor()
  assert.equal(bodyReads()[0].path,'/v1/observe/sessions/native-a/events')
  await page.getByText('查看工具输入').focus()
  await row('native-a').evaluate(tr => {
    const scroll = tr.closest('.table-scroll')
    scroll.scrollTop = 150
    window.listScroll = scroll.scrollTop
    window.selectedRow = tr
  })
  assert.ok(await page.evaluate(() => window.listScroll > 0))
  records[0].cost_milli = 429
  events.push({seq:12,kind:'assistant_message',at:start,payload:{content:'下一条正文'}})
  await page.evaluate(() => window.emitSummary({session_id:'native-a',user_id:'member-a'}))
  await page.locator('.conversation').getByText(/0\.429 粒橡皮/).waitFor()
  await page.getByText('下一条正文',{exact:true}).waitFor()
  assert.deepEqual(await page.locator('.conversation .message-body').allTextContents(), ['Read','下一条正文'])
  assert.equal(await row('native-a').evaluate(tr => tr === window.selectedRow && tr.classList.contains('selected') &&
    tr.closest('.table-scroll').scrollTop === window.listScroll),true)
  assert.equal(await page.locator(':focus').textContent(),'查看工具输入')
  await btn('← 返回').last().click()
  assert.equal(await page.locator(':focus').evaluate(n => n.closest('tr')?.dataset.key),'native-a')

  await page.getByText('筛选会话',{exact:true}).click()
  await page.getByLabel('Agent',{exact:true}).selectOption('codex')
  await page.getByLabel('设备 ID',{exact:true}).fill('device-a')
  await page.getByLabel('成员 ID',{exact:true}).fill('member-a')
  await page.getByLabel('会话状态').selectOption('active')
  await page.getByLabel('开始时间从（本地）').fill('2026-12-01T09:59')
  await page.getByLabel('开始时间早于（本地）').fill('2026-12-01T10:01')
  await btn('应用筛选').click()
  await row(spaceA).getByText('1 个会话',{exact:true}).waitFor()
  await row('native-a').waitFor()
  assert.equal(await row('native-b').count(),0)
  const common = { agent:'codex', user_id:'member-a', device_id:'device-a', status:'active',
    started_from:'2026-12-01T01:59:00.000Z', started_to:'2026-12-01T02:01:00.000Z', limit:'50' }
  assert.deepEqual(listParams('workspaces'),{...common,parent_workspace_id:'root'})
  assert.deepEqual(listParams('sessions'),{...common, workspace_id:spaceA})
  await btn('清除筛选').click()
  await row('native-b').waitFor()
  await row('unassigned').click()
  await row('archived').waitFor()
  await page.getByLabel('会话状态').selectOption('ended')
  await btn('应用筛选').click()
  await row('unassigned').getByText('1 个会话',{exact:true}).waitFor()
  assert.equal(await row(spaceA).count(),0)
  assert.equal(listParams('sessions').status,'ended')
  await btn('清除筛选').click()
  const existingReads = bodyReads().length
  assert.equal(await row('archived').getByRole('button',{name:'重归档'}).count(),0)
  for (let attempt = 0; attempt < 2; attempt++) {
    await row('assign-me').getByRole('button',{name:'重归档'}).click()
    const picker = page.locator('.inline-pane').filter({has:page.getByRole('heading',{name:'目标工作空间'})}).last()
    await picker.getByRole('button',{name:'下一页'}).click()
    await btn('选择').click()
    await btn('确认重归档').click()
    if (!attempt) {
      await page.getByText('会话已变更，请返回列表并重新选择目标。').waitFor()
      assert.equal(await btn('确认重归档').isDisabled(),true)
      await btn('← 返回').last().click()
    } else {
      await page.getByText('网络连接失败，请检查网络后重试').waitFor()
      await btn('确认重归档').click()
    }
  }
  await page.getByText('会话已归入同名项目').waitFor()
  await row('assign-me').waitFor({state:'detached'})
  assert.equal(bodyReads().length,existingReads)
  assert.deepEqual(moves.map(x=>[x.method,x.body.revision,x.body.workspace_id]), [
    ['PUT',3,moveTarget.id], ['PUT',4,moveTarget.id], ['PUT',4,moveTarget.id]
  ])
  assert.ok(moves.every(x => x.key))
  assert.notEqual(moves[0].key,moves[1].key)
  assert.deepEqual(moves[1],moves[2])
  tree = true
  await btn('← 返回').click()
  await page.evaluate(() => window.emitSummary({type:'workspace'}))
  await row(spaceA).getByRole('button',{name:'查看子工作区（1）'}).click()
  await row(otherSpace(0)).getByRole('button',{name:'查看',exact:true}).click()
  await row('other-0').waitFor()
  await page.locator('.inline-head').getByRole('button',{name:'查看子工作区（1）'}).click()
  await row(otherSpace(1)).getByRole('button',{name:'查看',exact:true}).click()
  await row('other-1').waitFor()
  assert.equal(listParams('workspaces').parent_workspace_id,otherSpace(0))
  assert.equal(listParams('sessions').workspace_id,otherSpace(1))
  await btn('全部工作空间').click()
  await row(spaceA).waitFor()
  assert.equal(await row(otherSpace(1)).count(),0)
  await btn('人员视图').click()
  await row(user.id).click()
  await row('native-a').waitFor()
  assert.deepEqual(listParams('sessions'),{limit:'50', user_id:user.id})
  assert.equal(await page.getByRole('link',{name:'按模型统计'}).getAttribute('href'),'#/tenant/statistics?user_id=member-a')
  await btn('分享给我').click()
  await page.getByRole('heading',{name:'分享给我的会话'}).waitFor()
  assert.deepEqual(errors,[])
  console.log('工作空间三层钻取、直属会话、同名空间、未关联、权限、分页、筛选与实时刷新通过')
} finally { await browser.close() }
