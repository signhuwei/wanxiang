// 用管理端已锁定的浏览器测试依赖；不把测试资源打入 Tauri 窗口。
import { chromium, webkit } from '../../server/web/tests/node_modules/playwright/index.mjs'
import assert from 'node:assert/strict'
const files=new Set(['index.html','app.js','app.css','mock.js'])
const sharedFiles=new Set(['theme.css','logo.png'])
const agentIcon=/^agent-[a-z0-9-]+\.(?:png|svg)$/
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
  const name=new URL(req.url).pathname.slice(1)||'index.html'
  if(sharedFiles.has(name)) return new Response(Bun.file(new URL('../../server/web/'+name,import.meta.url)))
  return (files.has(name)||agentIcon.test(name))?new Response(Bun.file(new URL('../'+name,import.meta.url))):new Response(null,{status:404})
}})
const b=process.argv.includes('--webkit') ? await webkit.launch() : await chromium.launch({channel:'chrome'})
try{
  const p=await b.newPage({viewport:{width:620,height:580}});p.setDefaultTimeout(5000)
  await p.goto(server.url.href);await p.getByText('未连接桌面服务',{exact:true}).waitFor()
  await p.goto(server.url.href + '?mock=1')
  await p.getByText('版本 0.1.0-demo',{exact:true}).waitFor()
  assert(await p.locator('header .brand-mark').evaluate(mark=>mark.complete&&mark.naturalWidth>0))
  assert.equal(await p.locator('html').evaluate(html=>getComputedStyle(html).backgroundColor),'rgb(246, 248, 246)')
  const demoUnit=p.getByLabel('单位', {exact:true})
  assert.equal(await demoUnit.getAttribute('placeholder'),'单位代码/全称')
  await demoUnit.fill('demo')
  await p.getByLabel('用户名').fill('employee')
  const password = p.getByLabel('密码', {exact:true})
  assert.equal(await password.getAttribute('type'), 'password')
  await password.fill('bad-password')
  await p.getByRole('button', {name:'登录',exact:true}).click()
  await p.getByText('登录凭据无效或已过期', {exact:true}).waitFor()
  assert.equal(await password.inputValue(), '')
  await password.fill('Demo-Only-246810')
  await p.getByRole('button', {name:'登录',exact:true}).click()
  const update = p.locator('.row').filter({hasText:'有可用更新'})
  await update.waitFor()
  const workspaceTab=p.getByRole('tab',{name:'启动',exact:true})
  const tasksTab=p.getByRole('tab',{name:'灵通',exact:true})
  const tasksPanel=p.locator('#tasks-panel')
  const mockDiagnostics=p.locator('#diagnostics')
  const mockStatus=p.locator('#status-bar')
  const closeMockDiagnostics=p.locator('#collapse-diagnostics')
  assert.equal(await workspaceTab.getAttribute('aria-selected'),'true')
  assert.equal(await tasksTab.getAttribute('aria-selected'),'false')
  await mockStatus.click()
  await mockDiagnostics.waitFor()
  assert(await workspaceTab.isVisible()&&await tasksTab.isVisible())
  await tasksTab.click()
  await mockDiagnostics.waitFor({state:'hidden'})
  assert(await tasksPanel.evaluate(panel=>!panel.hidden))
  await p.locator('main').waitFor()
  await tasksPanel.getByRole('heading',{name:'洞天',exact:true}).waitFor()
  await tasksPanel.getByText('已下发，启动时装配',{exact:true}).waitFor()
  assert.equal(await tasksPanel.locator('dt').count(),6)
  assert.equal(await tasksPanel.locator('dt').filter({hasText:'核对派工草稿'}).locator('+ dd').innerText(),'未提供')
  assert.equal(await tasksPanel.getByText('示例预览 Agent',{exact:false}).count(),0)
  assert.equal(await tasksTab.getAttribute('aria-selected'),'true')
  assert.equal(await update.isVisible(),false)
  await mockStatus.click()
  await mockDiagnostics.waitFor()
  assert(await workspaceTab.isVisible()&&await tasksTab.isVisible())
  assert.equal(await tasksPanel.isVisible(),false)
  await closeMockDiagnostics.click()
  assert(await tasksPanel.evaluate(panel=>!panel.hidden))
  await p.locator('main').waitFor()
  assert.equal(await tasksTab.getAttribute('aria-selected'),'true')
  await mockStatus.click()
  await workspaceTab.click()
  await mockDiagnostics.waitFor({state:'hidden'})
  await update.waitFor()
  assert.equal(await workspaceTab.getAttribute('aria-selected'),'true')
  const mockAccount=p.locator('#account-toggle')
  const mockMenu=p.locator('#account-menu')
  await p.getByRole('button',{name:/示例研发部.*示例员工/}).waitFor()
  assert.match(await mockAccount.innerText(),/示例研发部\s*·\s*示例员工/)
  const claudeIcon=p.locator('.row').filter({hasText:'Claude Code'}).locator('img')
  assert(await claudeIcon.evaluate(async img=>{await img.decode();return img.naturalWidth>0}))
  await p.locator('#status-bar').click()
  await p.locator('#diagnostics').waitFor()
  assert.equal(await p.locator('main').isVisible(),false)
  await p.getByRole('button',{name:'反馈信息',exact:true}).click()
  await p.getByLabel('反馈内容').fill('合成反馈：测试记录')
  assert.equal(await p.locator('#issue-logs').isChecked(),false)
  await p.locator('#issue-logs').check()
  await p.locator('#issue-images').setInputFiles({name:'fixture.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=','base64')})
  await p.getByRole('button',{name:'提交',exact:true}).click()
  await p.locator('#issue-history').getByText('合成反馈：测试记录').waitFor()
  await p.locator('#issue-history').getByText(/图片 1/).waitFor()
  await p.getByRole('button',{name:/查看动态 合成反馈/}).click()
  await p.locator('#issue-current-status').getByText('待处理',{exact:true}).waitFor()
  await p.getByLabel('补充回复').fill('补充复现步骤')
  await p.getByRole('button',{name:'发送回复'}).click()
  await p.locator('#issue-activities').getByText('补充复现步骤',{exact:true}).waitFor()
  await p.getByRole('button',{name:'返回我的反馈'}).click()
  await p.locator('#collapse-diagnostics').click()
  await p.locator('main').waitFor()
  assert(await p.locator('#status-bar').evaluate(status=>status===document.activeElement))
  assert.equal(await update.getByRole('button').count(), 0)
  await p.getByRole('button', {name:'启动',exact:true}).click()
  await p.getByText('运行中', {exact:true}).waitFor()
  await mockAccount.click()
  const tray=mockMenu.getByRole('switch',{name:'关闭窗口时隐藏到托盘'})
  await tray.waitFor()
  assert.equal(await tray.getAttribute('aria-checked'),'true')
  await tray.click()
  await mockMenu.getByRole('switch',{name:'关闭窗口时隐藏到托盘',checked:false}).waitFor()
  assert.equal(await mockAccount.getAttribute('aria-expanded'),'true')
  await p.keyboard.press('Escape')
  await mockMenu.waitFor({state:'hidden'})
  assert(await mockAccount.evaluate(button=>button===document.activeElement))
  await mockAccount.click()
  await mockMenu.getByRole('button', {name:'退出登录'}).click()
  await p.getByText('登录 OneX', {exact:true}).waitFor()
  assert.equal(await p.evaluate(() => localStorage.length), 0)

  const unitPage=await b.newPage({viewport:{width:420,height:600}})
  unitPage.setDefaultTimeout(5000)
  await unitPage.addInitScript(()=>{
    let recent=['OneC','示例单位全称']
    let ready=false
    window.__TAURI__={core:{invoke:async (_, {request})=>{
      if (request.op==='password_login') {
        if (request.password!=='test-pass') return {ok:false,error:{code:'unauthenticated'}}
        recent=[request.tenant,...recent.filter(unit=>unit.toLowerCase()!==request.tenant.toLowerCase())]
        ready=true
      }
      if (request.op==='logout') ready=false
      const tenant=ready?{id:'ten_fixture',name:'登录验证单位'}:null
      return {ok:true,state:{version:'test',phase:ready?'ready':'signed_out',tenant,user:ready?{name:'桌面测试员'}:null,
        tenants:[],agents:[],connection:'idle',recent_units:recent,settings:{server_origin:'https://example.invalid',hide_on_close:true}}}
    }}}
  })
  await unitPage.goto(server.url.href)
  const unit=unitPage.getByRole('combobox',{name:'单位',exact:true})
  const unitList=unitPage.getByRole('listbox',{name:'最近使用的单位'})
  const historyToggle=unitPage.getByRole('button',{name:'显示最近使用的单位'})
  assert.equal(await unit.inputValue(),'OneC')
  assert.equal(await unit.getAttribute('placeholder'),'单位代码/全称')
  await unit.focus()
  await unit.press('ArrowDown')
  assert.equal(await unit.getAttribute('aria-expanded'),'true')
  await unit.press('ArrowDown')
  assert.equal(await unitList.getByRole('option',{selected:true}).textContent(),'示例单位全称')
  await unit.press('Enter')
  assert.equal(await unit.inputValue(),'示例单位全称')
  await unitList.waitFor({state:'hidden'})
  await historyToggle.click()
  await unitList.getByRole('option',{name:'OneC',exact:true}).click()
  assert.equal(await unit.inputValue(),'OneC')
  await unit.fill('未登录过的单位')
  await unitPage.getByLabel('用户名').fill('test-user')
  await unitPage.getByLabel('密码',{exact:true}).fill('bad-password')
  await unitPage.getByRole('button',{name:'登录',exact:true}).click()
  await unitPage.getByText('登录凭据无效或已过期',{exact:true}).waitFor()
  await historyToggle.click()
  assert.deepEqual(await unitList.getByRole('option').allTextContents(),['OneC','示例单位全称'])
  await unit.press('Escape')
  await unitList.waitFor({state:'hidden'})
  await unit.fill('全称')
  assert.deepEqual(await unitList.getByRole('option').allTextContents(),['示例单位全称'])
  await unitList.getByRole('option',{name:'示例单位全称',exact:true}).click()
  await unitPage.getByLabel('密码',{exact:true}).fill('test-pass')
  await unitPage.getByRole('button',{name:'登录',exact:true}).click()
  await unitPage.getByRole('button',{name:/登录验证单位.*桌面测试员/}).click()
  await unitPage.getByRole('button',{name:'退出登录',exact:true}).click()
  await unit.waitFor()
  assert.equal(await unit.inputValue(),'示例单位全称')
  assert.equal(await unitPage.getByLabel('密码',{exact:true}).inputValue(),'')
  assert.equal(await unitPage.evaluate(()=>localStorage.length),0)
  await unitPage.close()

  const bridge=await b.newPage();bridge.setDefaultTimeout(3000)
  await bridge.addInitScript(()=>{
    let attempts=0
    window.__ONEX_DESKTOP_VERSION__='0.1.0-rc99'
    const pendingState=new Promise(resolve=>{window.resumeDesktopState=resolve})
    window.__TAURI__={core:{invoke:async (_, {request})=>{
      if(request.op==='state'){
        await pendingState
        return {ok:true,state:{version:'0.1.0-rc99',phase:'ready',tenant:null,connection:'idle',settings:{server_origin:'https://example.invalid',hide_on_close:true},agents:[{id:'test',name:'测试 Agent',status:'failed',message:'TEST-ONLY-RAW-TEXT',actions:['launch']}]}}
      }
      if(request.op==='diagnostics')return {ok:true,diagnostics:{entries:[]}}
      if(request.op==='issue_list')return {ok:true,issues:{items:[],next_cursor:null}}
      if(++attempts===1)return {ok:false,error:{code:'forbidden',message:'TEST-ONLY-RAW-TEXT'}}
      if(attempts===2)return {ok:false,error:{code:'toString',message:'TEST-ONLY-RAW-TEXT'}}
      throw Error('TEST-ONLY-RAW-TEXT')
    }}}
  })
  await bridge.goto(server.url.href)
  const version=bridge.locator('header').getByText('版本 0.1.0-rc99',{exact:true})
  await version.waitFor()
  await bridge.getByText('正在连接本机服务',{exact:true}).waitFor()
  const brandBox=await bridge.locator('header .brand b').boundingBox()
  const versionBox=await version.boundingBox()
  assert(versionBox.y>=brandBox.y+brandBox.height)
  await bridge.evaluate(()=>window.resumeDesktopState())
  await bridge.getByText('测试 Agent',{exact:true}).waitFor()
  assert(!await bridge.locator('body').innerText().then(text=>text.includes('TEST-ONLY-RAW-TEXT')))
  for(const safe of ['没有权限执行此操作','操作失败，请稍后重试','本机服务暂不可用，请稍后重试']){
    await bridge.getByRole('button',{name:'启动',exact:true}).click()
    await bridge.getByRole('status').getByText(safe,{exact:true}).waitFor()
  }
  const workbench=await b.newPage({viewport:{width:360,height:620}})
  await workbench.addInitScript(()=>{
    window.desktopInstallRequests=[]
    window.desktopLaunchRequests=[]
    window.desktopReconnectRequests=[]
    window.desktopDaemonUpgrading=true
    window.desktopDiagnostics=[]
    window.__TAURI__={core:{invoke:async (_, {request})=>{
      if(request.op==='diagnostics')return {ok:true,diagnostics:{desktop_version:'0.1.0-rc28',daemon_version:'0.1.0-rc27',entries:window.desktopDiagnostics}}
      if(request.op==='issue_list')return {ok:true,issues:{items:window.desktopIssue?[window.desktopIssue]:[],next_cursor:null}}
      if(request.op==='issue_detail')return {ok:true,issues:structuredClone(window.desktopIssue)}
      if(request.op==='issue_submit'){
        window.desktopDiagnostics.unshift({at_ms:1795654805000,source:'desktop',component:'onex_desktop::bridge',level:'error',
          event:'issue_submit_failed',code:'issue_http_status',stage:'response',http_status:502})
        return {ok:false,error:{code:'upstream_error',message:'TEST-ONLY-RAW-ISSUE'}}
      }
      if(request.op==='download'){
        if(window.claudeUpgrade){
          window.upgradeAttempts=(window.upgradeAttempts||0)+1
          await new Promise(resolve=>{window.finishUpgrade=resolve})
          delete window.finishUpgrade
          window.claudeUpgrade='download_failed'
          return {ok:false,error:{code:'upstream_error'}}
        }
        window.downloadRequested=request.agent_id
      }
      if(request.op==='open_cave_workspace') window.desktopCaveRequest=request
      if(request.op==='launch'){
        window.desktopLaunchRequests.push(request)
        const result=await new Promise(resolve=>{window.finishDesktopLaunch=resolve})
        delete window.finishDesktopLaunch
        if(result==='cancel')return {ok:false,error:{code:'launch_cancelled'}}
        if(result==='tool_failed')return {ok:false,error:{code:'tool_bundle_unavailable',message:'TEST-ONLY-RAW-DIAGNOSTIC'}}
        if(result==='agent_busy')return {ok:false,error:{code:'agent_preparation_busy'}}
      }
      if(request.op==='install_update'){
        window.desktopInstallRequests.push(request)
        window.desktopUpdate={version:request.version,phase:'downloading',downloaded_bytes:25,total_bytes:100}
      }
      if(request.op==='reconnect'){
        window.desktopReconnectRequests.push(request)
        if(window.desktopReconnectBusy&&!request.force) return {ok:false,error:{code:'reconnect_busy'}}
        const outcome=await new Promise(resolve=>{window.finishReconnect=resolve})
        delete window.finishReconnect
        if(outcome==='failure') return {ok:false,error:{code:'reconnect_failed',message:'TEST-ONLY-RAW-RECONNECT'}}
        window.desktopUpdate=undefined
        window.desktopDaemonUpgrading=false
      }
      const downloading=!!window.downloadRequested
      return {ok:true,state:{
        version:'test',phase:'ready',lntn_enabled:window.lntnEnabled===true,tenant:{id:'ten_demo',name:'示例租户'},user:{name:'林晓'},connection:window.connection||'connected',
        settings:{server_origin:'https://example.invalid',hide_on_close:true},
        local_usage:{cost_milli:2125,model_duration_ms:2000,input_tokens:12,output_tokens:34},
        policy:{policy_revision:7,display:[{id:'lease.budget',title:'租约额度',kind:'money_milli',value:2125}]},
        desktop_update:window.desktopUpdate,
        notices:[{id:'pch_test',title:'能力配置已变更',at:'2026-11-21T05:44:00Z',policy_revision:7}],
        agents:[
          {id:'claude-code',vendor:'Anthropic',name:'Claude Code',status:window.claudeUpgrade||(downloading?'downloading':'not_downloaded'),
            actions:downloading?[]:['download'],progress:downloading?{downloaded_bytes:15,total_bytes:30}:null},
          {id:'codex',vendor:'OpenAI',name:'Codex',status:window.codexState||'running',runtime_kind:'cli',instance_count:2,
            cave_capabilities:window.codexCave,
            workspace_pending:window.codexChoosing||false,
            actions:window.desktopDaemonUpgrading?[]:['launch'],
            launch_blocked:window.desktopDaemonUpgrading?'daemon_update_pending':null},
          {id:'deepseek-desktop',vendor:'DeepSeek',name:'DeepSeek Harness',status:window.deepseekState||'available',runtime_kind:'gui',
            actions:window.desktopDaemonUpgrading?[]:['launch'],
            launch_blocked:window.desktopDaemonUpgrading?'daemon_update_pending':null},
        ],
      }}
    }}}
  })
  await workbench.goto(server.url.href)
  const claude=workbench.locator('.row').filter({hasText:'Claude Code'})
  const claudeUpdate=claude.getByRole('button',{name:'更新',exact:true})
  await workbench.evaluate(()=>{
    window.claudeUpgrade='update_available'
    window.connection='backoff'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await claudeUpdate.focus()
  await workbench.evaluate(()=>{
    window.connection='connected'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await workbench.getByRole('button',{name:/^已连接 ·/}).waitFor()
  assert(await claudeUpdate.evaluate(el=>el===document.activeElement))
  await claudeUpdate.dblclick()
  assert.equal(await workbench.evaluate(()=>window.upgradeAttempts),1)
  await workbench.evaluate(()=>window.finishUpgrade())
  await workbench.getByRole('status').getByText('上游服务出错',{exact:true}).waitFor()
  const retryUpgrade=claude.getByRole('button',{name:'重试下载',exact:true})
  await retryUpgrade.waitFor()
  assert(await retryUpgrade.evaluate(el=>el===document.activeElement))
  await retryUpgrade.click()
  await workbench.locator('#account-toggle').focus()
  await workbench.evaluate(()=>window.finishUpgrade())
  await workbench.waitForFunction(()=>!document.querySelector('#content').inert)
  assert(await workbench.locator('#account-toggle').evaluate(el=>el===document.activeElement))
  await workbench.evaluate(()=>{
    delete window.claudeUpgrade
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await claude.getByRole('button',{name:'下载',exact:true}).waitFor()
  const deepseek=workbench.locator('.row').filter({hasText:'DeepSeek Harness'})
  const deepseekLaunch=deepseek.getByRole('button',{name:'启动',exact:true})
  await deepseekLaunch.waitFor()
  const caveTab=workbench.getByRole('tab',{name:'灵通',exact:true})
  assert.equal(await caveTab.count(),0)
  await workbench.evaluate(()=>{
    window.lntnEnabled=true
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await caveTab.click()
  assert.equal(await workbench.locator('#cave-hosts').innerText(),'')
  await workbench.evaluate(()=>{
    window.codexCave={read_rules:'configured',call_tools:'configured',inspect_draft:'configured',start_task:'supported',
      resume_session:'unavailable',append_session:'unavailable'}
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await caveTab.click()
  await workbench.locator('#tasks-panel').getByText('宿主支持，执行需派工授权',{exact:true}).waitFor()
  assert.equal(await workbench.locator('#cave-hosts dt').filter({hasText:'核对派工草稿'}).locator('+ dd').innerText(),'已下发，启动时装配')
  await workbench.getByRole('button',{name:'在浏览器打开洞天'}).click()
  assert.deepEqual(await workbench.evaluate(()=>window.desktopCaveRequest),{op:'open_cave_workspace'})
  await workbench.evaluate(()=>{
    window.lntnEnabled=false
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await caveTab.waitFor({state:'hidden'})
  assert.equal(await workbench.locator('#cave-hosts').innerText(),'')
  assert.equal(await workbench.getByRole('tab',{name:'启动',exact:true}).getAttribute('aria-selected'),'true')
  assert.match(await workbench.locator('#messages-summary').innerText(),/消息\s*1\s*未读/)
  assert.equal(await workbench.locator('#notice').innerText(),'')
  assert(await deepseekLaunch.isDisabled())
  assert.equal(await deepseek.getByText('可启动',{exact:true}).count(),0)
  const reasonId=await deepseekLaunch.getAttribute('aria-describedby')
  assert.equal(await deepseek.locator(`#${reasonId}`).innerText(),'等待后台更新')
  const codex=workbench.locator('.row').filter({hasText:'Codex'})
  assert(await codex.getByText('运行实例 2',{exact:true}).isVisible())
  assert(await codex.getByRole('button',{name:'启动',exact:true}).isDisabled())
  await workbench.evaluate(()=>{
    window.desktopDaemonUpgrading=false
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await deepseek.getByText('可启动',{exact:true}).waitFor()
  assert(await deepseekLaunch.isEnabled())
  await deepseekLaunch.click()
  await deepseek.getByRole('button',{name:'启动中…'}).waitFor()
  assert(await deepseek.getByRole('button',{name:'启动中…'}).isDisabled())
  await deepseek.getByText('正在准备启动',{exact:true}).waitFor()
  await workbench.waitForFunction(()=>!!window.finishDesktopLaunch)
  assert.deepEqual(await workbench.evaluate(()=>window.desktopLaunchRequests),[{op:'launch',agent_id:'deepseek-desktop'}])
  await workbench.evaluate(()=>{
    window.deepseekState='running'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await deepseek.getByText('运行中',{exact:true}).waitFor()
  await workbench.evaluate(()=>window.finishDesktopLaunch())
  await deepseek.getByRole('button',{name:'启动中…'}).waitFor({state:'hidden'})
  await workbench.evaluate(()=>{
    window.deepseekState='available'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await deepseekLaunch.click()
  await workbench.waitForFunction(()=>!!window.finishDesktopLaunch)
  await workbench.evaluate(()=>window.finishDesktopLaunch('tool_failed'))
  await workbench.getByRole('status').getByText('无法下载或校验受管工具制品，见底部诊断日志',{exact:true}).waitFor()
  await codex.getByRole('button',{name:'启动',exact:true}).click()
  await codex.getByText('等待选择工作目录',{exact:true}).waitFor()
  assert(await codex.getByText('运行实例 2',{exact:true}).isVisible())
  await workbench.waitForFunction(()=>!!window.finishDesktopLaunch)
  await workbench.evaluate(()=>window.finishDesktopLaunch('cancel'))
  await workbench.getByRole('status').getByText('已取消启动',{exact:true}).waitFor()
  assert(await codex.getByRole('button',{name:'启动',exact:true}).isEnabled())
  await codex.getByRole('button',{name:'启动',exact:true}).click()
  await workbench.waitForFunction(()=>!!window.finishDesktopLaunch)
  await workbench.evaluate(()=>{
    window.codexChoosing=true
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await codex.getByText('等待选择工作目录',{exact:true}).waitFor()
  await workbench.evaluate(()=>{
    window.codexChoosing=false
    window.codexState='verifying'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await codex.getByText('正在校验 Agent',{exact:true}).waitFor()
  assert(await codex.getByText('运行实例 2',{exact:true}).isVisible())
  await workbench.evaluate(()=>{
    window.codexState='running'
    window.finishDesktopLaunch()
  })
  await codex.getByRole('button',{name:'启动',exact:true}).waitFor()
  await workbench.evaluate(()=>{
    window.desktopDiagnostics=[
      {at_ms:1795654800123,source:'daemon',level:'warn',event:'config_rejected',config_revision:166,
        code:'policy_tools_invalid',version:'0.1.0-rc27',message:'TEST-ONLY-RAW-DIAGNOSTIC'},
      {at_ms:1795654801000,source:'desktop',level:'info',event:'launch_cancelled',agent:'codex',version:'0.1.0-rc28'},
      {at_ms:1795654802000,source:'daemon',component:'onexd::ipc',level:'warn',event:'tool_bundle_failed',agent:'deepseek-desktop',
        code:'tool_http_status',stage:'response',http_status:403,version:'0.1.0-rc27',detail:'TEST-ONLY-RAW-DIAGNOSTIC'},
      {at_ms:1795654803000,source:'daemon',component:'onexd::router',level:'warn',event:'model_request_rejected',model:'deepseek-flash',
        code:'lease_request_too_large',stage:'lease',http_status:402,reservation_milli:1267,lease_budget_milli:1000},
      {at_ms:1795654804000,source:'daemon',component:'onexd::router',level:'info',event:'model_output_capped',model:'deepseek-flash',
        code:'lease_output_capped',stage:'lease',requested_output_tokens:131072,applied_output_tokens:99999},
      {at_ms:1795654801000,source:'desktop',level:'info',event:'TEST-ONLY-RAW-DIAGNOSTIC'},
    ]
  })
  const diagnostics=workbench.locator('#diagnostics')
  const workbenchStatus=workbench.locator('#status-bar')
  const dismissDiagnostics=workbench.locator('#collapse-diagnostics')
  assert.equal(await workbenchStatus.getAttribute('aria-expanded'),'false')
  await workbenchStatus.click()
  assert.equal(await workbenchStatus.getAttribute('aria-expanded'),'true')
  assert.equal(await workbench.locator('main').isVisible(),false)
  await diagnostics.getByText('Desktop 0.1.0-rc28 · onexd 0.1.0-rc27 · 本地时间',{exact:true}).waitFor()
  assert.match(await workbench.locator('#logs-summary').innerText(),/[1-9]/)
  await diagnostics.getByText('设备配置被拒绝 · 受管工具无效或不适用 · 配置 #166',{exact:true}).waitFor()
  assert.equal(await diagnostics.getByRole('listitem').count(),5)
  assert.match(await diagnostics.locator('time').first().innerText(),/\d{2}:\d{2}:\d{2}/)
  const logEntries=diagnostics.locator('#diagnostics-events')
  const logItems=logEntries.getByRole('listitem')
  const scrollHint=diagnostics.locator('#diagnostics-scroll-hint')
  await workbench.evaluate(()=>{
    window.savedDesktopDiagnostics=window.desktopDiagnostics
    window.desktopDiagnostics=Array.from({length:16},(_,i)=>({
      at_ms:1795654810000-i,source:'daemon',level:'info',event:'config_applied',config_revision:200-i
    }))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await logItems.nth(15).waitFor({state:'attached'})
  await diagnostics.getByText('向下滚动查看更多日志',{exact:true}).waitFor()
  const logHeight=await logEntries.evaluate(list=>list.clientHeight)
  assert(logHeight>240)
  assert(await logEntries.evaluate(list=>list.scrollHeight>list.clientHeight))
  await workbench.setViewportSize({width:360,height:740})
  await workbench.waitForFunction(height=>document.querySelector('#diagnostics-events').clientHeight>height+80,logHeight)
  await workbench.setViewportSize({width:360,height:620})
  await logEntries.evaluate(list=>{list.scrollTop=list.scrollHeight})
  await diagnostics.getByText('向上滚动查看更多日志',{exact:true}).waitFor()
  assert(await logEntries.evaluate(list=>list.lastElementChild.getBoundingClientRect().bottom<=list.getBoundingClientRect().bottom+1))
  await workbench.evaluate(()=>{
    window.desktopDiagnostics=window.savedDesktopDiagnostics
    delete window.savedDesktopDiagnostics
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await logItems.nth(5).waitFor({state:'detached'})
  assert.equal(await logItems.count(),5)
  const toolFailure=diagnostics.getByRole('listitem').filter({hasText:'受管工具下载或校验失败'})
  const toolDetails=toolFailure.locator('summary')
  await toolDetails.press('Enter')
  for (const value of ['tool_bundle_failed','onexd::ipc','tool_http_status','response','403']) {
    await toolFailure.getByText(value,{exact:true}).waitFor()
  }
  const rejectedRequest=diagnostics.getByRole('listitem').filter({hasText:'模型请求被拒绝'})
  await rejectedRequest.locator('summary').click()
  for (const value of ['deepseek-flash','lease_request_too_large','lease','402','1.267 粒','1 粒']) {
    await rejectedRequest.getByText(value,{exact:true}).waitFor()
  }
  const cappedOutput=diagnostics.getByRole('listitem').filter({hasText:'已按租约调整模型输出上限'})
  await cappedOutput.locator('summary').click()
  for (const value of ['lease_output_capped','131072','99999']) {
    await cappedOutput.getByText(value,{exact:true}).waitFor()
  }
  await toolDetails.focus()
  await workbench.evaluate(()=>{
    window.desktopDiagnostics.unshift({at_ms:1795654803000,source:'daemon',level:'warn',event:'agent_artifact_failed',
      component:'TEST-ONLY-RAW-DIAGNOSTIC',stage:'TEST-ONLY-RAW-DIAGNOSTIC',code:'TEST-ONLY-RAW-DIAGNOSTIC'})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await diagnostics.getByText('Agent 制品未就绪',{exact:true}).waitFor()
  assert(await toolDetails.evaluate(summary=>summary.parentElement.open&&document.activeElement===summary))
  await diagnostics.getByLabel('筛选').fill('tool_http_status')
  assert.equal(await diagnostics.getByRole('listitem').count(),1)
  await scrollHint.waitFor({state:'hidden'})
  await diagnostics.getByLabel('筛选').fill('')
  assert(!await diagnostics.innerText().then(text=>text.includes('TEST-ONLY-RAW-DIAGNOSTIC')))
  await diagnostics.getByLabel('来源').selectOption('desktop')
  assert.equal(await diagnostics.getByRole('listitem').count(),1)
  await diagnostics.getByLabel('级别').selectOption('warn')
  await diagnostics.getByText('没有匹配的日志。').waitFor()
  await diagnostics.getByLabel('来源').selectOption('')
  await diagnostics.getByLabel('筛选').fill('166')
  assert.equal(await diagnostics.getByRole('listitem').count(),1)
  await diagnostics.getByLabel('级别').selectOption('')
  await diagnostics.getByLabel('筛选').fill('')
  await workbench.evaluate(()=>{
    window.desktopIssue={id:'iss_fixture',text:'同步测试',created_at:new Date().toISOString(),log_count:0,image_count:0,
      status:'open',revision:1,activities:[],actions:['comment'],next_before_revision:null}
  })
  await diagnostics.getByRole('button',{name:'反馈信息',exact:true}).click()
  await diagnostics.getByRole('button',{name:'查看动态 同步测试'}).click()
  await diagnostics.getByLabel('补充回复').fill('同步时保留这段草稿')
  await workbench.evaluate(()=>{
    Object.assign(window.desktopIssue,{status:'resolved',revision:2,activities:[{
      role:'platform',revision:2,status:'resolved',text:'平台已经修复',created_at:new Date().toISOString()
    }]})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await diagnostics.locator('#issue-current-status').getByText('已解决',{exact:true}).waitFor()
  await diagnostics.locator('#issue-activities').getByText('平台已经修复',{exact:true}).waitFor()
  assert.equal(await diagnostics.getByLabel('补充回复').inputValue(),'同步时保留这段草稿')
  await diagnostics.getByRole('button',{name:'返回我的反馈'}).click()
  await diagnostics.locator('#issue-text').fill('保留失败的反馈草稿')
  await diagnostics.getByRole('button',{name:'提交',exact:true}).click()
  await diagnostics.getByText('反馈服务请求失败，请查看诊断日志',{exact:true}).waitFor()
  assert.equal(await diagnostics.locator('#issue-text').inputValue(),'保留失败的反馈草稿')
  await diagnostics.getByRole('button',{name:'运行日志',exact:true}).click()
  const issueFailure=diagnostics.getByRole('listitem').filter({hasText:'反馈提交失败'})
  await issueFailure.locator('summary').click()
  for (const value of ['issue_submit_failed','issue_http_status','response','502']) {
    await issueFailure.getByText(value,{exact:true}).waitFor()
  }
  assert(!await diagnostics.innerText().then(text=>text.includes('TEST-ONLY-RAW-ISSUE')))
  await workbench.evaluate(()=>{
    window.desktopDiagnostics.unshift({
      at_ms:1795654806000,source:'desktop',level:'error',event:'TEST-ONLY-UNKNOWN-EVENT'
    })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await workbench.waitForFunction(()=>document.getElementById('logs-summary').textContent.includes('1 错误'))
  await diagnostics.getByLabel('来源').selectOption('daemon')
  await diagnostics.getByLabel('级别').selectOption('warn')
  await diagnostics.getByLabel('筛选').fill('隐藏这条 Desktop 错误')
  await diagnostics.getByText('没有匹配的日志。').waitFor()
  await diagnostics.getByRole('button',{name:'反馈信息',exact:true}).click()
  await dismissDiagnostics.click()
  await workbenchStatus.click()
  assert.equal(await diagnostics.getByLabel('来源').inputValue(),'')
  assert.equal(await diagnostics.getByLabel('级别').inputValue(),'error')
  assert.equal(await diagnostics.getByLabel('筛选').inputValue(),'')
  await issueFailure.getByText(/反馈提交失败/).first().waitFor()
  assert.equal(await diagnostics.getByRole('listitem').count(),1)
  await dismissDiagnostics.click()
  await workbench.getByText('运行实例 2').waitFor()
  await workbench.getByText('2.125',{exact:true}).waitFor()
  assert.equal(await workbench.getByText('能力配置 · v7',{exact:true}).count(),0)
  assert.equal(await workbench.getByRole('heading',{name:'启动区',exact:true}).count(),0)
  assert.equal(await workbench.getByRole('heading',{name:'工作台',exact:true}).count(),0)
  await workbench.getByRole('button',{name:'下载',exact:true}).click()
  const progress=workbench.getByRole('progressbar',{name:'Claude Code 下载进度'})
  assert.equal(await progress.getAttribute('value'),'15')
  assert.equal(await progress.getAttribute('max'),'30')
  await deepseekLaunch.click()
  await workbench.waitForFunction(()=>typeof window.finishDesktopLaunch==='function')
  assert.equal(await progress.getAttribute('value'),'15')
  await workbench.evaluate(()=>window.finishDesktopLaunch('ok'))
  await deepseekLaunch.waitFor()
  assert.equal(await progress.getAttribute('value'),'15')
  assert.equal(await workbench.locator('#notice').innerText(),'')
  await deepseekLaunch.click()
  await workbench.waitForFunction(()=>typeof window.finishDesktopLaunch==='function')
  await workbench.evaluate(()=>window.finishDesktopLaunch('agent_busy'))
  await workbench.getByText('已有 Agent 正在准备，请稍后重试',{exact:true}).waitFor()
  const messagesSummary=workbench.locator('#messages-summary')
  assert.match(await messagesSummary.innerText(),/消息\s*1\s*未读/)
  await workbenchStatus.click()
  await diagnostics.getByRole('button',{name:'消息列表',exact:true}).click()
  await diagnostics.getByText('能力配置已变更',{exact:true}).waitFor()
  assert.match(await messagesSummary.innerText(),/消息\s*0\s*未读/)
  await dismissDiagnostics.click()
  const updateButton=workbench.locator('header #desktop-update')
  assert.equal(await updateButton.isVisible(),false)
  await workbench.evaluate(()=>{
    window.desktopUpdate={version:'0.1.0-rc21',phase:'available'}
  })
  await updateButton.waitFor()
  assert.equal(await updateButton.innerText(),'有更新')
  assert.equal(await workbench.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  await workbench.getByText('版本 test',{exact:true}).waitFor()
  await updateButton.click()
  const updateDialog=workbench.getByRole('dialog',{name:'重启更新 OneX Desktop'})
  await updateDialog.getByText('0.1.0-rc21',{exact:true}).waitFor()
  await updateDialog.getByText(/已启动的 Agent 会继续运行/).waitFor()
  assert.deepEqual(await workbench.evaluate(()=>window.desktopInstallRequests),[])
  await workbench.keyboard.press('Escape')
  await updateDialog.waitFor({state:'hidden'})
  await updateButton.click()
  await updateDialog.getByRole('button',{name:'取消',exact:true}).click()
  assert.deepEqual(await workbench.evaluate(()=>window.desktopInstallRequests),[])
  await updateButton.click()
  await workbench.evaluate(()=>{
    window.desktopUpdate={version:'0.1.0-rc22',phase:'available'}
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await workbench.waitForFunction(()=>document.getElementById('desktop-update').title==='目标版本 0.1.0-rc22')
  await updateDialog.getByRole('button',{name:'重启更新',exact:true}).click()
  await workbench.getByRole('status').getByText('当前更新已不可用，请稍后重试',{exact:true}).waitFor()
  assert.deepEqual(await workbench.evaluate(()=>window.desktopInstallRequests),[])
  await updateButton.click()
  await updateDialog.getByText('0.1.0-rc22',{exact:true}).waitFor()
  await updateDialog.getByRole('button',{name:'重启更新',exact:true}).click()
  await workbench.getByRole('button',{name:'下载更新中 25%',exact:true}).waitFor()
  assert(await updateButton.isDisabled())
  assert.deepEqual(await workbench.evaluate(()=>window.desktopInstallRequests),[{op:'install_update',version:'0.1.0-rc22'}])
  await workbench.evaluate(()=>{
    window.desktopUpdate={version:'0.1.0-rc22',phase:'failed'}
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await workbench.getByRole('button',{name:'重试更新',exact:true}).waitFor()
  assert.equal(await updateButton.isEnabled(),true)
  for(const [phase,label] of [
    ['waiting_for_agents','等待 Agent 退出'],
    ['updating_components','正在更新 CLI 和后台服务'],
    ['components_failed','组件更新未完成'],
    ['restarting_daemon','正在切换后台服务'],
    ['daemon_restart_required','后台服务待重启']
  ]){
    await workbench.evaluate(phase=>{
      window.desktopUpdate={version:'0.1.0-rc22',phase}
      document.dispatchEvent(new Event('visibilitychange'))
    },phase)
    await workbench.getByRole('button',{name:label,exact:true}).waitFor()
    assert(await updateButton.isDisabled())
    assert.equal(await workbench.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  }
  await workbench.evaluate(()=>{window.desktopReconnectBusy=true})
  const account=workbench.locator('#account-toggle')
  const accountMenu=workbench.locator('#account-menu')
  await account.click()
  const reconnect=accountMenu.getByRole('button',{name:'重新连接',exact:true})
  const reconnectDialog=workbench.getByRole('dialog',{name:'重启后台服务'})
  await reconnect.click()
  await reconnectDialog.getByText(/已保存的对话会保留/).waitFor()
  await workbench.keyboard.press('Escape')
  await reconnectDialog.waitFor({state:'hidden'})
  assert.deepEqual(await workbench.evaluate(()=>window.desktopReconnectRequests),[{op:'reconnect'}])
  assert(await account.evaluate(button=>button===document.activeElement))
  await account.click()
  await reconnect.click()
  await reconnectDialog.getByRole('button',{name:'仍然重连'}).click()
  const notice=workbench.getByRole('status')
  await notice.getByText('正在重新连接…',{exact:true}).waitFor()
  assert.deepEqual(await workbench.evaluate(()=>window.desktopReconnectRequests),
    [{op:'reconnect'},{op:'reconnect'},{op:'reconnect',force:true}])
  await workbench.evaluate(()=>window.finishReconnect('failure'))
  await notice.getByText('后台服务重连失败，请重试',{exact:true}).waitFor()
  assert.equal(await updateButton.isVisible(),true)
  assert(!await workbench.locator('body').innerText().then(text=>text.includes('TEST-ONLY-RAW-RECONNECT')))
  await workbench.evaluate(()=>{window.desktopReconnectBusy=false})
  await account.click()
  await reconnect.click()
  await notice.getByText('正在重新连接…',{exact:true}).waitFor()
  await workbench.evaluate(()=>window.finishReconnect('success'))
  await notice.getByText('已重新连接',{exact:true}).waitFor()
  await updateButton.waitFor({state:'hidden'})
  assert.equal(await reconnectDialog.isVisible(),false)
  assert.match(await account.innerText(),/示例租户\s*·\s*林晓/)
  console.log('Desktop：登录、账号菜单、状态栏、图标、手动重连、启动即时反馈、目录取消、诊断筛选、实例计数、下载进度及更新确认通过')
}finally{await b.close();server.stop(true)}
