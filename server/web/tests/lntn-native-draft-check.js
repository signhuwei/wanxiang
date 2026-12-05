// Optional part of member-work-check.js --draft-cli; uses its signed-in browser and isolated tenant.
import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { ipc, until } from '../../../tests/e2e/workspace-return.ts'

export async function checkNativeDraft({page,app,dir,author,reviewer,auth}) {
  const root = await realpath(dir), home = join(root,'edge')
  const daemon = await realpath(process.env.ONEX_POC_DAEMON), cli = await realpath(process.env.ONEX_POC_CLI)
  const env = {...process.env, HOME:root, ONEX_HOME:home, ONEX_SERVER:'ws://'+app.server.url.host+'/v1/edge/ws',ONEX_ROUTER_PORT:'0'}
  const button = text => page.getByRole('button',{name:text,exact:true})
  async function run(args,body) {
    const p = Bun.spawn([cli,'lntn',...args],{env,cwd:root,stdin:body ? new Blob([JSON.stringify(body)]) : 'ignore',stdout:'pipe',stderr:'pipe'})
    const [status,out,err] = await Promise.all([p.exited,p.stdout.text(),p.stderr.text()])
    assert.equal(status,0,err || out)
    return out
  }

  await run(['init'])
  const proc = Bun.spawn([daemon],{env,stdout:'ignore',stderr:'inherit'})
  try {
    const info = await until(()=>ipc(home,{cmd:'device_info'}),r=>!!r.public_key,'daemon public key')
    const session = await auth('password-login',{tenant:author.tenant,username:author.username,password:author.password,kind:'desktop'})
    const response = await fetch(new URL('/v1/devices',app.server.url),{method:'POST',headers:{
      'Content-Type':'application/json',Authorization:'Bearer '+session.token
    },body:JSON.stringify({name:'原生灵通 Edge',os:'darwin',arch:'arm64',public_key:info.public_key})})
    assert.equal(response.status,201)
    const device = await response.json()
    await ipc(home,{cmd:'login',token:device.device_token})
    await until(()=>ipc(home,{cmd:'status'}),r=>r.lntn_enabled && r.device_id===device.device_id,'signed local Edge')

    const original='请复核用量', changed='复核本月用量', text='仅发送本月合计与计算依据'
    await button('派工草稿').click()
    await button('新建草稿').click()
    await page.getByLabel('接收人',{exact:true}).selectOption(reviewer.id)
    await page.getByLabel('标题',{exact:true}).fill(original)
    await page.getByLabel('任务说明',{exact:true}).fill(text)
    const created = page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/lntn/drafts' && r.request().method()==='POST')
    await button('保存草稿').click()
    const draft = await (await created).json()
    assert.equal(draft.revision,1)
    await button('重新载入草稿').waitFor()

    const show = async () => JSON.parse(await run(['draft','show',draft.id])).result
    const before = await show()
    assert.equal(before.description,text)
    assert.equal(before.assignee_id,reviewer.id)
    assert.equal(before.title,original)
    const updated = JSON.parse(await run(['draft','edit',draft.id,String(before.revision)],{title:changed})).result
    assert.equal(updated.revision,2)
    assert.equal(updated.description,text)
    assert.equal(updated.assignee_id,reviewer.id)
    assert.equal(updated.title,changed)
    assert.equal(await page.getByLabel('标题',{exact:true}).inputValue(),original)

    const submit = '/v1/lntn/drafts/'+draft.id+'/submit'
    const stale = page.waitForResponse(r=>new URL(r.url()).pathname===submit && r.request().method()==='POST')
    await button('派发任务').click()
    assert.equal((await stale).status(),409)
    await page.getByRole('status').filter({hasText:'草稿版本已变化'}).waitFor()
    assert.equal((await show()).task_id,null)
    await button('重新载入草稿').click()
    await page.waitForFunction(t=>document.querySelector('input[name=title]')?.value===t,changed)
    assert.equal(await page.getByLabel('任务说明',{exact:true}).inputValue(),text)

    // Drop the first response after the real server has accepted revision 2.
    // Observe the actual browser retry and ensure both deliveries reference the same task.
    const receipts=[]
    await page.route('**'+submit,async route=>{
      const actual = await route.fetch()
      assert.equal(actual.status(),200)
      assert.deepEqual(route.request().postDataJSON(),{revision:2})
      receipts.push((await actual.json()).task_id)
      if(receipts.length===1) await route.abort('failed')
      else await route.fulfill({response:actual})
    })
    await button('派发任务').click()
    await page.getByRole('status').filter({hasText:'网络连接失败'}).waitFor()
    await button('派发任务').click()
    await button('刷新详情').waitFor()
    assert.equal(receipts.length,2)
    assert(receipts[0] && receipts[0]===receipts[1])
    assert.equal((await show()).task_id,receipts[0])
    const db=app.store.tenant(author.tenant)
    assert.deepEqual(db.all('SELECT id,description FROM member_tasks WHERE issuer_id=? AND assignee_id=? AND title=?',
      [author.id,reviewer.id,changed]),[{id:receipts[0],description:text}])

    await mkdir(join(root,'Projects','本地工作目录'),{recursive:true})
    const published = JSON.parse(await run(['directories','publish','Projects'])).snapshot
    await page.getByRole('link',{name:'我的工作',exact:true}).click()
    await button('我的设备目录').click()
    const inventory=page.getByRole('row').filter({hasText:'原生灵通 Edge'})
    await inventory.getByRole('button',{name:'查看目录',exact:true}).click()
    await page.getByRole('row').filter({hasText:'本地工作目录'}).waitFor()
    assert.equal(published.count,1)
    await page.getByText(/设备在线 · 采集于/).waitFor()
    await page.getByRole('link',{name:'我的工作',exact:true}).click()
    console.log('Native CLI title-only edit, Chrome conflict and reload, single-task lost-response retry, and Edge directory view passed.')
  } finally { proc.kill(); await proc.exited }
}
