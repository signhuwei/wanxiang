const $=id=>document.getElementById(id)
const mock=new URL(location.href).searchParams.get('mock')==='1'
// 原生窗口只接受宿主桥，不使用 URL 参数切换到模拟账户。
const invoke=window.__TAURI__?.core?.invoke
const installedVersion=window.__ONEX_DESKTOP_VERSION__
const versionLabel=$('desktop-version')
function showVersion(version) {
  if (!version) return
  versionLabel.textContent='版本 '+version
  versionLabel.hidden=false
}
showVersion(installedVersion)
const demo=mock&&!invoke
const call=invoke ? request=>invoke('desktop_call',{request}) : demo ? (await import('./mock.js')).makeMock() : null
$('badge').hidden=!demo
let state,busy=false,last='',serial=0,pendingLaunch,reconnecting=false
const seenNotices=new Set()
const messages={unauthenticated:'登录凭据无效或已过期',forbidden:'没有权限执行此操作',not_found:'对象不存在',conflict:'状态已变化，请刷新后重试',device_already_logged_in:'本机 OneX 已登录。请用同一租户和账号登录，或先用 OneX 命令行退出。',agents_running:'请先关闭已启动的 OneX Agent',history_unavailable:'暂时无法恢复当前账号的本机会话',invalid:'请检查输入内容',seat_limit:'租户人数已达合约上限',balance_exhausted:'橡皮余额不足',lease_expired:'额度租约已过期',agent_not_allowed:'合约不允许该 Agent',model_not_allowed:'合约不允许该模型',rate_limited:'请求过快，请稍后重试',upstream_error:'上游服务出错',update_unavailable:'当前更新已不可用，请稍后重试',update_failed:'Desktop 更新失败，请重试',internal:'服务内部错误'}
Object.assign(messages,{cwd_required:'请选择可访问的工作目录',terminal_unavailable:'无法启动系统终端，请检查 OneX CLI 安装或查看诊断日志',
  browser_unavailable:'无法打开系统浏览器，请检查默认浏览器设置',
  no_compatible_model:'没有可用于 Claude Desktop 的已授权模型路由',
  tool_bundle_unavailable:'无法下载或校验受管工具制品，见底部诊断日志',reconnect_failed:'后台服务重连失败，请重试',
  agent_preparation_busy:'已有 Agent 正在准备，请稍后重试',update_required:'当前安装版本已不在授权范围，请先更新 Agent'})
const errorText=code=>typeof code==='string' && Object.hasOwn(messages,code) ? messages[code] : '操作失败，请稍后重试'
const labels={update_required:'需要更新',update_available:'有可用更新',update_after_exit:'当前任务结束后可更新',available:'可启动',not_downloaded:'待下载',downloading:'下载中',verifying:'校验中',starting:'启动中',running:'运行中',failed:'启动失败',download_failed:'下载失败',policy_pending:'等待配置同步'}
const agentTones={running:'good',available:'good',update_required:'attention',update_available:'attention',update_after_exit:'attention',downloading:'attention',verifying:'attention',starting:'attention',policy_pending:'attention',failed:'error',download_failed:'error'}
const launchBlockLabels={daemon_update_pending:'等待后台更新',launch_in_progress:'等待当前启动完成'}
const agentMarks={claude:'C',codex:'›_',kimi:'K',deepseek:'D',workbuddy:'W'}
const agentIcons={
  'claude-code':'agent-claude-code.png','claude-desktop':'agent-claude-desktop.png',
  codex:'agent-codex-cli.png','codex-desktop':'agent-codex-cli.png','chatgpt-desktop':'agent-chatgpt-desktop.png',
  opencode:'agent-opencode.png',pi:'agent-pi.svg','deepseek-desktop':'agent-deepseek-harness.png',
  'kimi-code':'agent-kimi-code.png',workbuddy:'agent-workbuddy.png',zcode:'agent-zcode.png'
}
const updateLabels={available:'有更新',downloading:'下载更新中',installing:'安装更新中',failed:'重试更新',
  waiting_for_agents:'等待 Agent 退出',updating_components:'正在更新 CLI 和后台服务',components_failed:'组件更新未完成',
  restarting_daemon:'正在切换后台服务',daemon_restart_required:'后台服务待重启'}
const updateButton=$('desktop-update')
const updateDialog=$('desktop-update-dialog')
const reconnectDialog=$('reconnect-dialog')
let confirmedVersion
const metricFormat=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3})
function node(tag,text){const n=document.createElement(tag);if(text!=null)n.textContent=text;return n}
function styled(tag,className,text){const n=node(tag,text);n.className=className;return n}
function button(text,click,primary=false){const b=node('button',text);b.type='button';b.onclick=click;if(primary)b.className='primary';return b}
function field(form,label,type,placeholder){const l=node('label',label),i=node('input');i.type=type;i.placeholder=placeholder||'';l.append(i);form.append(l);return i}
function showNotice(text='',attention=false) {
  const notice=$('notice')
  notice.dataset.tone=attention?'attention':'neutral'
  notice.textContent=text
}
// Workbench rows are redrawn when daemon state changes. Keep keyboard users on
// the same account, Agent and action, including across a temporary download.
function agentFocus() {
  const active=document.activeElement, row=active?.closest('[data-agent-key]')
  const action=active===row ? row?.dataset.returnAction : active?.dataset.agentAction
  return row && action ? {key:row.dataset.agentKey,action} : null
}
function restoreAgentFocus(saved) {
  if (!saved || document.activeElement!==document.body) return
  const row=Array.from($('content').querySelectorAll('[data-agent-key]')).find(el=>el.dataset.agentKey===saved.key)
  if (!row) return
  const button=row.querySelector('[data-agent-action="'+saved.action+'"]:not(:disabled)')
  if (!button) {
    row.tabIndex=-1
    row.dataset.returnAction=saved.action
  }
  const target=button||row
  target.focus({preventScroll:true})
}
async function act(request,message=''){
  if(!call||busy)return
  if(pendingLaunch){showNotice('请等待当前 Agent 启动完成');return}
  const savedFocus=request.op==='download'?agentFocus():null
  busy=true;serial++; const pane=$('content');pane.inert=true
  reconnecting=request.op==='reconnect'
  let confirmReconnect=false
  if(reconnecting){paintAccount();showNotice('正在重新连接…')}
  try{
    const r=await call(request)
    if(!r.ok){
      confirmReconnect=reconnecting&&!request.force&&r.error?.code==='reconnect_busy'
      showNotice(confirmReconnect?'':errorText(r.error?.code),!confirmReconnect)
      return
    }
    bindState(r.state)
    paint()
    showNotice(message)
  }catch{
    showNotice(reconnecting?errorText('reconnect_failed'):'本机服务暂不可用，请稍后重试',true)
  }finally{
    pane.inert=false;busy=false
    restoreAgentFocus(savedFocus)
    const wasReconnecting=reconnecting
    reconnecting=false
    paintAccount()
    if(confirmReconnect)openReconnectDialog()
    else if(wasReconnecting)accountToggle.focus()
    refreshDiagnostics()
  }
}

function openReconnectDialog() {
  if (typeof reconnectDialog.showModal==='function') reconnectDialog.showModal()
  else {
    reconnectDialog.classList.add('dialog-fallback')
    reconnectDialog.setAttribute('open','')
  }
  $('cancel-reconnect').focus()
}

function closeReconnectDialog() {
  if (typeof reconnectDialog.close==='function') reconnectDialog.close()
  else reconnectDialog.removeAttribute('open')
  accountToggle.focus()
}

async function launchAgent(agent) {
  if (!call||busy||pendingLaunch) return
  const tenant=state.tenant?.id,user=state.user?.name
  pendingLaunch={id:agent.id,workspaceObserved:false}
  serial++
  paint()
  showNotice(`${agent.name} · ${launchStage(agent)}`)
  try {
    const result=await call({op:'launch',agent_id:agent.id})
    if (state.phase!=='ready'||state.tenant?.id!==tenant||state.user?.name!==user) return
    serial++
    if (!result.ok) {
      const code=result.error?.code
      if (code==='launch_cancelled') showNotice('已取消启动')
      else showNotice(errorText(code),true)
      return
    }
    bindState(result.state)
    showNotice()
  } catch {
    showNotice('本机服务暂不可用，请稍后重试',true)
  } finally {
    pendingLaunch=null
    paint()
    refreshDiagnostics()
  }
}

function launchStage(agent) {
  if (agent.workspace_pending) return '等待选择工作目录'
  if (agent.status==='downloading') return '正在下载 Agent'
  if (agent.status==='verifying') return '正在校验 Agent'
  if (agent.status==='starting') return '等待 Agent 就绪'
  if (agent.runtime_kind==='cli'&&!pendingLaunch.workspaceObserved&&agent.launch_blocked!=='launch_in_progress') return '等待选择工作目录'
  return '正在准备启动'
}

function unitLoginField(form) {
  const field = styled('div', 'unit-field')
  const label = node('label', '单位')
  const control = styled('div', 'unit-control')
  const input = node('input')
  const list = styled('ul', 'unit-history')
  input.id = label.htmlFor = 'desktop-login-unit'
  input.type = 'text'
  input.placeholder = '单位代码/全称'
  input.autocomplete = 'off'
  input.setAttribute('role', 'combobox')
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-controls', 'desktop-unit-history')
  input.setAttribute('aria-expanded', 'false')
  list.id = 'desktop-unit-history'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', '最近使用的单位')
  list.hidden = true
  let history = [], matches = [], active = -1, edited = false

  function close() {
    list.hidden = true
    input.setAttribute('aria-expanded', 'false')
    input.removeAttribute('aria-activedescendant')
    active = -1
  }
  function choose(value) {
    edited = true
    input.value = value
    close()
    input.focus()
  }
  function show(values) {
    close()
    matches = values
    list.replaceChildren(...matches.map((value, index) => {
      const option = node('li', value)
      option.id = `desktop-unit-option-${index}`
      option.setAttribute('role', 'option')
      option.setAttribute('aria-selected', 'false')
      option.onclick = () => choose(value)
      return option
    }))
    list.hidden = !matches.length
    input.setAttribute('aria-expanded', String(!list.hidden))
  }
  const toggle = button('', () => {
    const open = list.hidden
    input.focus()
    if (open) show(history)
    else close()
  })
  toggle.className = 'unit-history-toggle'
  toggle.setAttribute('aria-label', '显示最近使用的单位')
  toggle.tabIndex = -1
  toggle.hidden = true
  toggle.append(styled('span', 'down-chevron'))
  // Keep keyboard focus on the input while a pointer uses its attached history.
  toggle.onmousedown = list.onmousedown = event => event.preventDefault()
  input.oninput = event => {
    edited = true
    if (event.isComposing) return
    const query = input.value.trim().toLowerCase()
    show(history.filter(value => value.toLowerCase().includes(query)))
  }
  input.onkeydown = event => {
    if (event.isComposing) return
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && history.length) {
      event.preventDefault()
      if (list.hidden) show(history)
      const forward = event.key === 'ArrowDown'
      if (active < 0) active = forward ? 0 : matches.length - 1
      else active = (active + (forward ? 1 : -1) + matches.length) % matches.length
      for (const [index, option] of Array.from(list.children).entries()) option.setAttribute('aria-selected', String(index === active))
      const option = list.children[active]
      input.setAttribute('aria-activedescendant', option.id)
      option.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter' && !list.hidden && active >= 0) {
      event.preventDefault()
      choose(matches[active])
    } else if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }
  field.onfocusout = event => { if (!field.contains(event.relatedTarget)) close() }
  control.append(input, toggle, list)
  field.append(label, control)
  form.append(field)
  return { input, update(recent = []) {
    if (history.length === recent.length && history.every((value, index) => value === recent[index])) return
    history = recent
    if (!edited) input.value = history[0] ?? ''
    toggle.hidden = !history.length
    control.dataset.hasHistory = String(!toggle.hidden)
    close()
  } }
}

let refreshLoginUnits
function paintLogin(content) {
  $('title').textContent = '登录 OneX'
  if (content.firstElementChild?.classList.contains('login-form')) {
    refreshLoginUnits(state.recent_units)
    return
  }
  const form = styled('form', 'surface form-surface login-form')
  content.replaceChildren(form)
  if (demo) form.append(styled('p', 'demo-help', '演示账号 · 单位 demo · 用户名 employee · 密码 Demo-Only-246810'))

  const {input: tenant, update} = unitLoginField(form)
  refreshLoginUnits = update
  refreshLoginUnits(state.recent_units)
  const username = field(form, '用户名', 'text')
  username.placeholder = '姓名、用户 ID、邮箱或手机号'
  const password = field(form, '密码', 'password')
  tenant.required = username.required = password.required = true
  username.autocomplete = 'username'
  password.autocomplete = 'current-password'
  tenant.spellcheck = username.spellcheck = false

  const submit = node('button', '登录')
  submit.type = 'submit'
  submit.className = 'primary'
  form.append(submit)
  form.onsubmit = event => {
    event.preventDefault()
    if (busy) return
    const request = { op: 'password_login', tenant: tenant.value.trim(), username: username.value.trim(),
      password: password.value }
    password.value = ''
    void act(request)
  }
}

const accountToggle=$('account-toggle')
const accountMenu=$('account-menu')
function setAccountMenu(open,focus=false) {
  accountMenu.hidden=!open
  accountToggle.setAttribute('aria-expanded',String(open))
  if(focus)accountToggle.focus()
}
function paintAccount() {
  if(!state)return
  const scope=[state.tenant?.name,state.user?.name].filter(Boolean).join(' · ')||'未登录'
  const connection=reconnecting?'连接中':({connected:'已连接',connecting:'连接中',backoff:'断线重连中'}[state.connection]||'未连接')
  $('account-actions').hidden=false
  $('scope').textContent=scope
  $('connection').dataset.connected=String(connection==='已连接')
  accountToggle.setAttribute('aria-label',connection+' · '+scope)
  $('account-server').textContent=state.settings?.server_origin??''
  $('hide-on-close').setAttribute('aria-checked',String(!!state.settings?.hide_on_close))
  $('logout').hidden=state.phase==='signed_out'
}
accountToggle.onclick=()=>setAccountMenu(accountMenu.hidden)
document.addEventListener('click',event=>{
  if(!accountMenu.hidden&&!$('account-actions').contains(event.target))setAccountMenu(false)
})
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!accountMenu.hidden){
    event.preventDefault()
    setAccountMenu(false,true)
  }
})
$('hide-on-close').onclick=()=>act({op:'settings',hide_on_close:!state.settings.hide_on_close},'设置已保存')
$('reconnect').onclick=()=>{
  setAccountMenu(false,true)
  act({op:'reconnect'},'已重新连接')
}
$('logout').onclick=()=>{
  setAccountMenu(false,true)
  act({op:'logout'})
}

function paint(){
  const savedFocus=agentFocus()
  if (!installedVersion) showVersion(state.version)
  paintUpdate()
  paintAccount()
  paintWorkspaceTabs()
  paintStatusBar()
  renderMessages()
  const c=$('content')
  $('page-heading').hidden=state.phase==='ready'
  if(state.phase==='signed_out'){
    paintLogin(c)
    return
  }
  refreshLoginUnits=undefined
  c.replaceChildren()
  if(state.phase==='choose_tenant') {
    $('title').textContent='选择租户'
    const list=styled('div','surface form-surface tenant-list')
    for (const tenant of state.tenants) list.append(button(tenant.name,()=>act({op:'select_tenant',tenant_id:tenant.id})))
    if (!state.tenants.length) list.append(node('p','没有可用的租户，请联系管理员。'))
    c.append(list)
    return
  }
  paintWorkbench(c)
  if (!c.inert) restoreAgentFocus(savedFocus)
}

function canInstallUpdate(update) {
  return update?.phase==='available'||update?.phase==='failed'
}

function paintUpdate() {
  const update=state?.desktop_update
  updateButton.hidden=!update?.version||!Object.hasOwn(updateLabels,update.phase)
  if (updateButton.hidden) return
  updateButton.disabled=!!pendingLaunch||!canInstallUpdate(update)
  updateButton.title={
    components_failed:'重新打开 Desktop 后重试组件切换',
    waiting_for_agents:'Agent 退出后会自动切换，也可以从右上角菜单重新连接',
    daemon_restart_required:'可从右上角菜单重新连接后台服务'
  }[update.phase]??`目标版本 ${update.version}`
  updateButton.textContent=updateLabels[update.phase]
  if (update.phase==='downloading'&&update.total_bytes>0&&Number.isFinite(update.downloaded_bytes)) {
    updateButton.textContent+=` ${Math.min(100,Math.floor(100*update.downloaded_bytes/update.total_bytes))}%`
  }
}

function openUpdateDialog() {
  const update=state?.desktop_update
  if (busy||pendingLaunch||!canInstallUpdate(update)||!update.version) return
  confirmedVersion=update.version
  $('desktop-update-version').textContent=confirmedVersion
  if (typeof updateDialog.showModal==='function') updateDialog.showModal()
  else {
    updateDialog.classList.add('dialog-fallback')
    updateDialog.setAttribute('open','')
  }
  $('cancel-desktop-update').focus()
}

function closeUpdateDialog() {
  confirmedVersion=undefined
  if (typeof updateDialog.close==='function') updateDialog.close()
  else updateDialog.removeAttribute('open')
  updateButton.focus()
}

async function installUpdate() {
  const version=confirmedVersion
  closeUpdateDialog()
  const update=state?.desktop_update
  if (!version||busy) return
  if (update?.version!==version||!canInstallUpdate(update)) {
    showNotice(errorText('update_unavailable'),true)
    return
  }
  updateButton.disabled=true
  try {
    await act({op:'install_update',version})
  } finally {
    paintUpdate()
  }
}

function paintUsage(content,usage) {
  const panel=styled('section','usage-panel')
  const heading=styled('h2','section-title','本机本次运行')
  heading.id='usage-heading'
  panel.setAttribute('aria-labelledby',heading.id)
  const totals=styled('dl','workbench-totals')
  for (const [label,value] of [['计量用量（粒）',usage.cost_milli/1000],
    ['模型请求时长（秒）',usage.model_duration_ms/1000],['输入及输出 Token',usage.input_tokens+usage.output_tokens]]) {
    const metric=node('div')
    metric.append(node('dt',label),node('dd',metricFormat.format(value)))
    totals.append(metric)
  }
  panel.append(heading,totals)
  content.append(panel)
}

function paintAgent(agent) {
  const row=styled('div','row')
  row.dataset.agentKey=JSON.stringify([state.tenant?.id,state.user?.name,agent.id])
  const requested=pendingLaunch?.id===agent.id
  const starting=requested||agent.status==='starting'
  const launchBlock=Object.hasOwn(launchBlockLabels,agent.launch_blocked)?launchBlockLabels[agent.launch_blocked]:null
  const canLaunch=!launchBlock&&agent.actions?.includes('launch')
  const family=agent.id.split('-')[0]
  const icon=Object.hasOwn(agentIcons,agent.id)?agentIcons[agent.id]:null
  const mark=icon?styled('img','agent-mark agent-icon'):
    styled('span','agent-mark',Object.hasOwn(agentMarks,family)?agentMarks[family]:'AI')
  if(icon){
    mark.src='./'+icon
    mark.alt=''
    mark.width=mark.height=31
  }else mark.dataset.mark=family
  mark.setAttribute('aria-hidden','true')
  const identity=styled('div','agent-copy'),name=styled('div','agent-name'),meta=styled('div','agent-meta')
  name.append(node('strong',agent.name))
  if (agent.version) name.append(styled('small','agent-version',agent.installed_version ? agent.installed_version+' → '+agent.version : agent.version))
  const waitingToLaunch=agent.status==='available'&&!canLaunch
  const statusLabel=waitingToLaunch?(launchBlock??'暂不可启动'):Object.hasOwn(labels,agent.status)?labels[agent.status]:'状态未知'
  const status=styled('span','agent-status',statusLabel)
  status.dataset.tone=!waitingToLaunch&&Object.hasOwn(agentTones,agent.status)?agentTones[agent.status]:'neutral'
  meta.append(status)
  if (agent.runtime_kind==='cli'&&agent.instance_count>0) meta.append(styled('span','instance-count','运行实例 '+agent.instance_count))
  if (starting) row.classList.add('agent-launching')
  if (requested) {
    const indicator=styled('span','agent-status launch-feedback',launchStage(agent))
    indicator.dataset.tone='attention'
    indicator.setAttribute('aria-live','polite')
    meta.append(indicator)
  } else if (starting) status.classList.add('launch-feedback')
  const launchBlockId=`agent-launch-block-${agent.id}`
  if (launchBlock) {
    const reason=waitingToLaunch?status:styled('span','agent-status',launchBlock)
    reason.id=launchBlockId
    reason.dataset.tone='attention'
    if (!waitingToLaunch) meta.append(reason)
  }
  identity.append(name,meta)
  if (agent.id==='workbuddy') {
    identity.append(styled('small','agent-model-note','OneX 仅计量经本机路由调用的合约模型。使用官方模型或自动档时，请在 WorkBuddy 查看用量。'))
  }
  row.append(mark,identity)

  const actions=styled('div','agent-actions')
  if (agent.actions?.includes('download')) {
    const download=button(['update_available','update_required'].includes(agent.status)?'更新':agent.status==='download_failed'?'重试下载':'下载',()=>act({op:'download',agent_id:agent.id}))
    download.dataset.agentAction='download'
    download.disabled=!!pendingLaunch
    actions.append(download)
  }
  if (canLaunch||launchBlock||starting) {
    const launch=button(starting?'启动中…':'启动',canLaunch?()=>launchAgent(agent):null)
    launch.dataset.agentAction='launch'
    launch.classList.add('launch-button')
    launch.disabled=!!pendingLaunch||!!launchBlock||starting
    if (launchBlock) {
      launch.disabled=true
      launch.setAttribute('aria-describedby',launchBlockId)
    }
    if (!starting) {
      const arrow=styled('span','action-icon','↗')
      arrow.setAttribute('aria-hidden','true')
      launch.append(arrow)
    }
    actions.append(launch)
  }
  if (actions.childElementCount) row.append(actions)

  const transfer=agent.progress
  if (transfer&&transfer.total_bytes>0) {
    const line=styled('div','agent-transfer'),progress=node('progress')
    progress.max=transfer.total_bytes
    progress.value=transfer.downloaded_bytes
    progress.setAttribute('aria-label',agent.name+' 下载进度')
    line.append(progress,node('span',Math.floor(progress.value/progress.max*100)+'%'))
    row.append(line)
  }
  if (agent.status==='failed'||agent.status==='download_failed') row.append(styled('small','agent-hint','请稍后重试或联系管理员'))
  return row
}

function paintWorkbench(content) {
  if (state.local_usage) paintUsage(content,state.local_usage)
  if (state.policy_pending) content.append(styled('p','inline-notice','等待设备策略同步，受管启动暂时不可用。'))
  const launch=styled('section','launch-panel')
  launch.setAttribute('aria-label','Agent')
  content.append(launch)
  if (!state.agents.length) {
    launch.append(styled('p','empty-state','尚无获准的 Agent。请等待配置同步或联系管理员。'))
    return
  }
  const vendors=new Map()
  for (const agent of state.agents) {
    const vendor=agent.vendor||'其他厂商'
    const group=vendors.get(vendor)??[]
    group.push(agent)
    vendors.set(vendor,group)
  }
  const catalog=styled('div','agent-catalog')
  for (const [vendor,agents] of vendors) {
    const group=styled('div','agent-vendor')
    group.append(node('h3',vendor))
    for (const agent of agents) group.append(paintAgent(agent))
    catalog.append(group)
  }
  launch.append(catalog)
}

function renderMessages() {
  if (diagnostics.hidden||selectedSection!=='messages'||state?.phase!=='ready') return
  const notices=state.notices??[]
  const serialized=JSON.stringify(notices)
  if (messageRows===serialized) return
  messageRows=serialized
  const content=$('messages-panel')
  content.replaceChildren()
  if (!notices.length) {
    content.append(styled('p','empty-state','暂无配置变更消息。'))
    return
  }
  const list=node('ul')
  list.className='notice-list'
  for (const notice of notices) {
    const entry=node('li')
    const date=new Date(notice.at)
    const timestamp=Number.isNaN(date.getTime())?'':date.toLocaleString('zh-CN')
    entry.append(node('strong',notice.title),node('small',timestamp+' · 配置 v'+notice.policy_revision))
    list.append(entry)
  }
  content.append(list)
}

const workspaceTabs=['workspace','tasks']
let selectedWorkspace='workspace'
const caveActions={read_rules:'读取规则',call_tools:'查询洞天进度',inspect_draft:'核对派工草稿',start_task:'启动委派任务',resume_session:'恢复原会话',append_session:'向原会话追加消息'}
const caveStates={configured:'已下发，启动时装配',supported:'宿主支持，执行需派工授权',unavailable:'未提供'}
let caveHostsKey=''
function paintCaveHosts(agents) {
  const rows=agents.map(agent=>[agent.id, agent.name, agent.installed_version ?? agent.version, agent.cave_capabilities])
  const key=JSON.stringify(rows)
  if (key===caveHostsKey) return
  caveHostsKey=key
  const hosts=$('cave-hosts')
  const entries=new Map([...hosts.children].map(entry=>[entry.dataset.id, entry]))
  for (const [index,[id,name,version,capabilities]] of rows.entries()) {
    const entry=entries.get(id)??styled('section','cave-host')
    entries.delete(id)
    entry.dataset.id=id
    const contentKey=JSON.stringify([name,version,capabilities])
    if (entry.dataset.snapshot!==contentKey) {
      entry.dataset.snapshot=contentKey
      const details=node('dl')
      for (const [action,label] of Object.entries(caveActions)) {
        const value=capabilities[action]
        details.append(node('dt',label), node('dd',Object.hasOwn(caveStates,value)?caveStates[value]:caveStates.unavailable))
      }
      entry.replaceChildren(node('h3',[name,version].filter(Boolean).join(' · ')),details)
    }
    if (hosts.children[index]!==entry) hosts.insertBefore(entry,hosts.children[index]??null)
  }
  for (const entry of entries.values()) entry.remove()
}
function paintWorkspaceTabs() {
  const ready=state?.phase==='ready'
  const agents=ready?state.agents.filter(agent=>agent.cave_capabilities):[]
  const enabled=ready && state.lntn_enabled === true
  const tasksTab=$('tasks-tab')
  const returnFocus=!enabled&&(document.activeElement===tasksTab||$('tasks-panel').contains(document.activeElement))
  $('workspace-tabs').hidden=!ready
  tasksTab.hidden=!enabled
  $('open-cave-workspace').disabled=demo
  if (!enabled) selectedWorkspace='workspace'
  paintCaveHosts(enabled ? agents : [])
  for (const name of workspaceTabs) {
    const tab=$(name+'-tab'),selected=selectedWorkspace===name
    tab.setAttribute('aria-selected',String(selected))
    tab.tabIndex=selected?0:-1
    $(name+'-panel').hidden=!selected
  }
  if (returnFocus&&ready) $('workspace-tab').focus()
}
function selectWorkspace(name) {
  if ($(name+'-tab').hidden) return
  selectedWorkspace=name
  setDiagnosticsOpen(false)
  paintWorkspaceTabs()
  $(name+'-tab').focus()
}
for (const name of workspaceTabs) $(name+'-tab').onclick=()=>selectWorkspace(name)
$('open-cave-workspace').onclick=()=>act({op:'open_cave_workspace'})
$('workspace-tabs').onkeydown=event=>{
  const visible=workspaceTabs.filter(name=>!$(name+'-tab').hidden)
  const sibling=visible.find(name=>name!==selectedWorkspace)??selectedWorkspace
  const target=({ArrowLeft:sibling,ArrowRight:sibling,Home:visible[0],End:visible.at(-1)})[event.key]
  if(!target)return
  event.preventDefault()
  selectWorkspace(target)
}

const diagnostics=$('diagnostics')
const statusBar=$('status-bar')
const collapseDiagnostics=$('collapse-diagnostics')
const diagnosticsTabs=['logs','messages','issue']
let selectedSection='logs',messageRows
function paintStatusBar() {
  const signedIn=state?.phase==='ready'
  $('messages-summary').hidden=$('issue-summary').hidden=!signedIn
  const unread=(state?.notices??[]).filter(notice=>!seenNotices.has(notice.id)).length
  $('messages-summary').textContent='消息 '+unread+' 未读'
  const entries=diagnosticData?.entries
  const warnings=entries?.filter(entry=>entry.level==='warn').length
  const errors=entries?.filter(entry=>entry.level==='error').length
  $('logs-summary').textContent=entries?'日志 '+warnings+' 警告'+(errors?' · '+errors+' 错误':''):'日志'
  $('logs-summary').dataset.tone=errors?'error':warnings?'attention':'neutral'
  const openIssues=[...issueRows.values()].filter(row=>['open','in_progress'].includes(row.item.status)).length
  $('issue-summary').textContent=issuesLoaded&&!issueCursor?'反馈 '+openIssues+' 待跟进':'反馈'
}
function readNotices() {
  for (const notice of state?.notices??[]) seenNotices.add(notice.id)
}
function selectDiagnostics(section) {
  selectedSection=state?.phase!=='ready'&&section!=='logs'?'logs':section
  for (const name of diagnosticsTabs) {
    const tab=$(name+'-tab')
    tab.hidden=name!=='logs'&&state?.phase!=='ready'
    tab.setAttribute('aria-pressed',String(name===selectedSection))
    $(name+'-panel').hidden=name!==selectedSection
  }
  if (selectedSection==='messages'&&!diagnostics.hidden) readNotices()
  renderMessages()
  paintStatusBar()
  if (diagnostics.hidden) return
  if (selectedSection==='issue') refreshIssues()
  else if (selectedSection==='logs') {paintDiagnostics();refreshDiagnostics()}
}
function setDiagnosticsOpen(open) {
  diagnostics.hidden=!open
  $('workbench').hidden=open
  document.body.classList.toggle('diagnostics-open',open)
  statusBar.setAttribute('aria-expanded',String(open))
  statusBar.disabled=open
  if(open)selectDiagnostics(selectedSection)
}
statusBar.onclick=()=>{
  const showErrors=diagnosticData?.entries.some(entry=>entry.level==='error')
  if(showErrors){
    selectedSection='logs'
    $('diagnostics-source').value=''
    $('diagnostics-level').value='error'
    $('diagnostics-query').value=''
  }
  setDiagnosticsOpen(true)
  if(showErrors)$('diagnostics-events').scrollTop=0
  collapseDiagnostics.focus()
}
collapseDiagnostics.onclick=()=>{setDiagnosticsOpen(false);statusBar.focus()}
for (const name of diagnosticsTabs) $(name+'-tab').onclick=()=>selectDiagnostics(name)
const diagnosticSources={desktop:'Desktop',daemon:'onexd'}
const diagnosticLevels={info:'信息',warn:'警告',error:'错误'}
const diagnosticEvents={
  launch_requested:'开始准备启动',launch_accepted:'已受理启动',launch_cancelled:'已取消启动',
  launch_rejected:'启动失败',download_accepted:'已受理下载',download_rejected:'下载失败',daemon_started:'后台启动',router_listening:'本地路由就绪',
  ws_connected:'已连接服务',ws_disconnected:'服务连接断开',config_applied:'已应用设备配置',config_rejected:'设备配置被拒绝',
  lease_rejected:'租约被拒绝',upstream_failed:'上游请求失败',agent_artifact_failed:'Agent 制品未就绪',
  model_request_rejected:'模型请求被拒绝',model_output_capped:'已按租约调整模型输出上限',
  tool_bundle_failed:'受管工具下载或校验失败',tool_prepare_failed:'准备受管工具失败',desktop_bundle_rejected:'桌面 Agent 制品被拒绝',
  desktop_profile_rejected:'桌面 Agent 配置被拒绝',desktop_spawn_failed:'无法启动桌面 Agent 进程',agent_prepared:'Agent 启动参数已就绪',
  agent_exited:'Agent 已退出',desktop_exited:'桌面 Agent 已退出',ipc_failed:'本机服务连接失败',daemon_failed:'后台异常退出',
  issue_submit_failed:'反馈提交失败',issue_list_failed:'反馈记录加载失败'
}
const diagnosticCodes={policy_tools_invalid:'受管工具无效或不适用',policy_agents_invalid:'Agent 发行不适用',
  policy_revision_invalid:'策略修订号无效或已回退',policy_identity_invalid:'策略与登录身份不符',
  policy_rates_invalid:'路由与费率不一致',policy_abi_unsupported:'设备策略版本不受支持',
  tool_origin_invalid:'服务地址无效',tool_transport_required:'受管工具要求受信下载地址',tool_descriptor_invalid:'工具发行描述无效',
  tool_request_failed:'工具下载请求失败',tool_http_status:'工具下载返回 HTTP 错误',tool_response_failed:'读取工具文件失败',
  tool_size_mismatch:'工具文件大小不符',tool_digest_mismatch:'工具文件摘要不符',tool_bundle_invalid:'工具包格式无效',
  lease_request_too_large:'单次请求预估费用超过租约上限',lease_exhausted:'本机租约可用额度不足',lease_expired:'租约已过期',
  lease_missing:'本机当前没有租约',balance_exhausted:'租户余额不足',quota_exhausted:'成员或组配额不足',lease_cutoff:'服务已撤销租约',
  model_upstream_http:'模型渠道返回 HTTP 错误',lease_output_capped:'按租约可用额度降低本次输出上限',
  issue_identity_changed:'本机登录设备已变化',issue_identity_missing:'设备未登录',issue_origin_invalid:'反馈服务地址无效',
  issue_client_failed:'无法准备反馈请求',issue_transport_failed:'无法连接反馈服务',issue_request_timeout:'反馈服务请求超时',
  issue_http_status:'反馈服务返回 HTTP 错误',issue_response_invalid:'反馈服务响应无效',issue_operation_pending:'已有操作正在进行',
  issue_input_invalid:'反馈输入超出限制',issue_ipc_timeout:'本机后台响应超时',issue_ipc_failed:'无法访问本机后台',
  issue_update_required:'本机后台版本暂不支持反馈',issue_daemon_rejected:'本机后台拒绝反馈请求',issue_daemon_reply_invalid:'本机后台反馈响应无效'}
const diagnosticComponents=new Set(['onex_desktop::bridge','onexd','onexd::ipc','onexd::ws','onexd::router'])
const diagnosticStages=new Set(['origin','descriptor','request','response','integrity','bundle','lease','upstream','identity','decode','ipc','validate','compatibility'])
const diagnosticAgents={'claude-code':'Claude Code',codex:'Codex CLI','kimi-code':'Kimi Code','deepseek-desktop':'DeepSeek Desktop',
  workbuddy:'WorkBuddy','codex-desktop':'Codex Desktop','claude-desktop':'Claude Desktop'}
const diagnosticTime=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
const safeVersion=version=>typeof version==='string'&&/^\d[\w.+-]{0,47}$/.test(version)?version:null
const safeDiagnosticModel=model=>typeof model==='string'&&model.length<=128&&/^[a-zA-Z0-9][a-zA-Z0-9._:+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:+-]*)*$/.test(model)?model:null
const diagnosticCount=value=>Number.isSafeInteger(value)&&value>=0?value:null
const diagnosticBlocks=value=>diagnosticCount(value)==null?null:metricFormat.format(value/1000)+' 粒'
const lookup=(dictionary,key)=>typeof key==='string'&&Object.hasOwn(dictionary,key)?dictionary[key]:null
function visibleDiagnostic(entry) {
  return entry&&lookup(diagnosticSources,entry.source)&&lookup(diagnosticLevels,entry.level)&&
    lookup(diagnosticEvents,entry.event)&&Number.isFinite(entry.at_ms)&&Number.isFinite(new Date(entry.at_ms).getTime())
}
let diagnosticData,diagnosticsTicket=0,diagnosticsPending=false,diagnosticsError=false,diagnosticRows=new Map()

const issueStatuses={open:'待处理',in_progress:'处理中',resolved:'已解决',closed:'已关闭'}
let issueEpoch=0,issueCursor=null,historyTicket=0,loadingIssues=false,expandedHistory=false
let selectedIssue,issuesLoaded=false
const issueRows=new Map()
function issueErrorText(code) {
  if(code==='issue_update_required')return '当前后台版本不支持反馈，请先完成更新'
  if(code==='upstream_error')return '反馈服务请求失败，请查看诊断日志'
  if(code==='internal')return '本机反馈服务暂不可用，请查看诊断日志'
  return errorText(code)
}
function resetIssues() {
  issueEpoch++; historyTicket++; issueCursor=null; loadingIssues=false; expandedHistory=false
  issueRows.clear()
  issuesLoaded=false
  closeIssue(false)
  $('issue-form').reset(); $('issue-history').replaceChildren(); $('issue-more').hidden=true
  $('issue-fields').disabled=state?.phase!=='ready'
  $('issue-status').textContent=$('issue-fields').disabled?'登录后可提交和查看反馈':''
}
async function loadIssues(more=false,background=false,reset=false) {
  if(state?.phase!=='ready'||(loadingIssues&&!reset))return
  const ticket=++historyTicket
  loadingIssues=$('issue-more').disabled=true
  try {
    const r=await call({op:'issue_list',cursor:more?issueCursor:null})
    if(ticket!==historyTicket)return
    if(!r.ok){if(!background)$('issue-status').textContent=issueErrorText(r.error?.code);return}
    const history=$('issue-history')
    if(reset||(!expandedHistory&&!more)){
      const currentIds=new Set(r.issues.items.map(item=>item.id))
      for(const [id,row] of issueRows)if(!currentIds.has(id)){row.li.remove();issueRows.delete(id)}
    }
    for(const item of r.issues.items)paintIssueRow(item)
    const ordered=[...issueRows.values()].sort((a,b)=>b.item.created_at.localeCompare(a.item.created_at)||b.item.id.localeCompare(a.item.id))
    history.querySelector('.no-issues')?.remove()
    ordered.forEach(({li},i)=>{if(history.children[i]!==li)history.insertBefore(li,history.children[i]??null)})
    if(!ordered.length)history.append(styled('li','no-issues','暂无反馈'))
    if(reset)expandedHistory=false
    if(more||!expandedHistory)issueCursor=r.issues.next_cursor
    if(more)expandedHistory=true
    $('issue-more').hidden=!issueCursor
    issuesLoaded=true
    paintStatusBar()
  }catch{if(ticket===historyTicket&&!background)$('issue-status').textContent='反馈记录加载失败，请查看诊断日志'}
  finally{if(ticket===historyTicket)loadingIssues=$('issue-more').disabled=false}
}
function paintIssueRow(item) {
  let row=issueRows.get(item.id)
  if(row?.item.revision>item.revision)return
  if(!row){
    const li=node('li'),meta=node('small'),text=node('p',item.text)
    const detail=button('查看动态',()=>openIssue(item.id))
    detail.setAttribute('aria-label','查看动态 '+item.text.slice(0,45))
    li.append(meta,detail,text)
    row={li,meta,detail,item}
    issueRows.set(item.id,row)
  }
  row.item=item
  row.detail.hidden=!Number.isSafeInteger(item.revision)
  const metadata=`${new Date(item.created_at).toLocaleString()} · 图片 ${item.image_count} · 日志 ${item.log_count}`
  const label=lookup(issueStatuses,item.status)
  row.meta.textContent=label?`${label} · ${metadata}`:metadata
}
function closeIssue(refresh=true) {
  const opened=selectedIssue
  selectedIssue=null
  $('issue-detail').hidden=true; $('issue-list').hidden=false; $('issue-form').hidden=false
  $('issue-comment').reset(); $('issue-comment').hidden=true
  $('issue-comment-text').disabled=$('issue-comment-send').disabled=false
  $('issue-current-status').textContent=$('issue-original').textContent=$('issue-detail-hint').textContent=''
  $('issue-activities').replaceChildren(); $('issue-older').hidden=true
  if(refresh){
    issueRows.get(opened?.id)?.detail.focus()
    loadIssues()
  }
}
function openIssue(id) {
  selectedIssue={id,activities:new Map(),before:null}
  $('issue-detail').hidden=false; $('issue-list').hidden=true; $('issue-form').hidden=true
  $('issue-back').focus()
  loadIssue()
}
async function loadIssue(older=false,background=false,force=false) {
  const detail=selectedIssue
  if(!detail||detail.loading||(!force&&detail.sending)||(older&&!detail.before))return
  detail.loading=true; $('issue-older').disabled=true
  try {
    const r=await call({op:'issue_detail',id:detail.id,...(older&&{before_revision:detail.before})})
    if(detail!==selectedIssue)return
    if(!r.ok){if(!background)$('issue-detail-hint').textContent=issueErrorText(r.error?.code);return}
    const item=r.issues
    if(!older&&item.revision===detail.item?.revision)return
    if(!older&&item.activities.at(-1)?.revision>(detail.item?.revision??0)+1) detail.activities.clear()
    if(older||!detail.activities.size) detail.before=item.next_before_revision
    for(const event of item.activities)detail.activities.set(event.revision,event)
    if(!older){
      detail.item=item
      paintIssueRow(item)
      paintStatusBar()
      $('issue-current-status').textContent=lookup(issueStatuses,item.status)
      $('issue-original').textContent=item.text
      $('issue-comment').hidden=!item.actions.includes('comment')
    }
    const rows=[...detail.activities.values()].sort((a,b)=>b.revision-a.revision).map(event=>{
      const row=node('li')
      row.append(node('small',`${event.role==='platform'?'平台管理员':'我'} · ${new Date(event.created_at).toLocaleString()}`))
      const status=lookup(issueStatuses,event.status)
      if(status)row.append(node('p','状态改为 '+status))
      if(event.text)row.append(node('p',event.text))
      return row
    })
    $('issue-activities').replaceChildren(...(rows.length?rows:[node('li','暂无处理动态')]))
    $('issue-older').hidden=!detail.before
  }catch{if(detail===selectedIssue&&!background)$('issue-detail-hint').textContent='反馈详情加载失败，请查看诊断日志'}
  finally{if(detail===selectedIssue){detail.loading=false;$('issue-older').disabled=false}}
}
$('issue-back').onclick=()=>closeIssue()
$('issue-older').onclick=()=>loadIssue(true)
$('issue-comment').onsubmit=async event=>{
  event.preventDefault()
  const detail=selectedIssue,text=$('issue-comment-text').value.trim()
  if(!detail?.item||detail.loading||detail.sending||!text)return
  if(detail.attempt?.text!==text){
    const key=Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('')
    detail.attempt={text,revision:detail.item.revision,key}
  }
  detail.sending=$('issue-comment-text').disabled=$('issue-comment-send').disabled=true
  const hint=$('issue-detail-hint')
  hint.textContent='正在发送…'
  try{
    const r=await call({op:'issue_comment',id:detail.id,revision:detail.attempt.revision,text,request_id:detail.attempt.key})
    if(detail!==selectedIssue)return
    if(!r.ok){
      hint.textContent=issueErrorText(r.error?.code)
      if(r.error?.code==='conflict'){
        detail.attempt=null
        await loadIssue(false,false,true)
      }
      return
    }
    $('issue-comment').reset(); detail.attempt=null
    hint.textContent='回复已发送'
    await loadIssue(false,false,true)
  }catch{if(detail===selectedIssue)hint.textContent='回复发送失败，请查看诊断日志'}
  finally{if(detail===selectedIssue)detail.sending=$('issue-comment-text').disabled=$('issue-comment-send').disabled=false}
}
function refreshIssues(background=false) {
  if(!call||document.hidden||state?.phase!=='ready')return
  if(!diagnostics.hidden&&selectedSection==='issue'&&selectedIssue)loadIssue(false,background)
  else if(background||(!diagnostics.hidden&&selectedSection==='issue'))loadIssues(false,background)
}
$('issue-more').onclick=()=>loadIssues(true)
$('issue-form').onsubmit=async event=>{
  event.preventDefault(); if($('issue-fields').disabled||state?.phase!=='ready')return
  const epoch=issueEpoch,text=$('issue-text').value.trim(),files=Array.from($('issue-images').files),include_logs=$('issue-logs').checked
  if(!text||files.length>3||files.some(f=>!['image/png','image/jpeg','image/webp'].includes(f.type)||!f.size||f.size>1048576)){
    $('issue-status').textContent='请填写反馈内容；图片仅支持 PNG、JPEG、WebP，最多 3 张，每张不超过 1 MiB';return
  }
  $('issue-fields').disabled=true; $('issue-status').textContent='正在提交…'
  let readingImages=true
  try{
    const images=await Promise.all(files.map(file=>new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve({mime:file.type,data:r.result.split(',')[1]});r.onerror=()=>reject(Error('图片读取失败'));r.readAsDataURL(file)})))
    readingImages=false
    if(epoch!==issueEpoch)return
    const r=await call({op:'issue_submit',text,images,include_logs});if(epoch!==issueEpoch)return
    if(!r.ok){$('issue-status').textContent=issueErrorText(r.error?.code);return}
    $('issue-form').reset();$('issue-status').textContent='已提交';await loadIssues(false,false,true)
  }catch{if(epoch===issueEpoch)$('issue-status').textContent=readingImages?'图片读取失败':'反馈提交失败，请查看诊断日志'}
  finally{if(epoch===issueEpoch)$('issue-fields').disabled=false}
}
function clearDiagnostics() {
  diagnosticsTicket++
  diagnosticData=null
  diagnosticRows.clear()
  $('diagnostics-events').replaceChildren()
  diagnosticsError=false
  paintDiagnostics()
}

function diagnosticDetails(event, fields) {
  const details=styled('details','diagnostics-details')
  const summary=node('summary','详细')
  summary.setAttribute('aria-label',`${event}的详细信息`)
  const list=styled('dl','diagnostics-fields')
  for (const [name,value] of fields) {
    const item=node('dd')
    item.append(node('code',value))
    list.append(node('dt',name),item)
  }
  details.append(summary,list)
  return details
}

const logEntries=$('diagnostics-events')
const logScrollHint=$('diagnostics-scroll-hint')
function updateLogScrollHint() {
  const {scrollHeight,clientHeight,scrollTop}=logEntries
  logScrollHint.hidden=clientHeight===0||scrollHeight<=clientHeight+1
  if(!logScrollHint.hidden)logScrollHint.textContent=scrollTop+clientHeight<scrollHeight-1
    ?'向下滚动查看更多日志':'向上滚动查看更多日志'
}
logEntries.addEventListener('scroll',updateLogScrollHint,{passive:true})
logEntries.addEventListener('toggle',updateLogScrollHint,true)
new ResizeObserver(updateLogScrollHint).observe(logEntries)

function paintDiagnostics() {
  if (diagnostics.hidden||selectedSection!=='logs') return
  const entries=logEntries,hint=$('diagnostics-hint')
  const desktop=safeVersion(diagnosticData?.desktop_version)??safeVersion(installedVersion??state?.version)??'—'
  const daemon=safeVersion(diagnosticData?.daemon_version)??'—'
  $('diagnostics-versions').textContent=`Desktop ${desktop} · onexd ${daemon} · 本地时间`
  const sourceFilter=$('diagnostics-source').value,levelFilter=$('diagnostics-level').value
  const query=$('diagnostics-query').value.trim().toLowerCase()
  const rows=[],nextRows=new Map(),occurrences=new Map()
  for (const entry of diagnosticData?.entries??[]) {
    const source=lookup(diagnosticSources,entry.source),level=lookup(diagnosticLevels,entry.level),event=lookup(diagnosticEvents,entry.event)
    const time=new Date(entry.at_ms)
    const agent=lookup(diagnosticAgents,entry.agent),error=lookup(diagnosticCodes,entry.code)??lookup(messages,entry.code)
    const component=diagnosticComponents.has(entry.component)?entry.component:null
    const stage=diagnosticStages.has(entry.stage)?entry.stage:null
    const revision=Number.isSafeInteger(entry.config_revision)&&entry.config_revision>=0?entry.config_revision:null
    const exitCode=Number.isSafeInteger(entry.exit_code)?entry.exit_code:null
    const http=Number.isInteger(entry.http_status)&&entry.http_status>=100&&entry.http_status<=599?entry.http_status:null
    const modelEvent=entry.event==='model_request_rejected'||entry.event==='model_output_capped'
    const model=modelEvent?safeDiagnosticModel(entry.model):null
    const version=safeVersion(entry.version),timestamp=diagnosticTime.format(time)
    const description=[event,agent,model,error,revision==null?null:`配置 #${revision}`,exitCode==null?null:`退出码 ${exitCode}`].filter(Boolean).join(' · ')
    const fields=[['UTC 时间',time.toISOString()],['事件',entry.event],['模块',component],['版本',version],['Agent',agent?entry.agent:null],
      ['模型',model],['错误代码',error?entry.code:null],['执行阶段',stage],['HTTP 状态',http],['配置修订号',revision],['退出码',exitCode],
      ['预估预留',modelEvent?diagnosticBlocks(entry.reservation_milli):null],['租约上限',modelEvent?diagnosticBlocks(entry.lease_budget_milli):null],
      ['请求输出 Token 上限',modelEvent?diagnosticCount(entry.requested_output_tokens):null],['实际采用的输出 Token 上限',modelEvent?diagnosticCount(entry.applied_output_tokens):null]]
      .filter(([,value])=>value!=null)
    const fingerprint=JSON.stringify([entry.source,entry.level,description,fields])
    const occurrence=(occurrences.get(fingerprint)??0)+1
    occurrences.set(fingerprint,occurrence)
    const key=`${occurrence}:${fingerprint}`
    let row=diagnosticRows.get(key)
    if (!row) {
      row=styled('li','diagnostics-entry')
      row.dataset.level=entry.level
      const when=node('time',timestamp)
      when.dateTime=time.toISOString()
      row.append(when,styled('span','diagnostics-tag',`${level} · ${source}${version?' '+version:''}`),
        styled('span','diagnostics-description',description),diagnosticDetails(event,fields))
    }
    nextRows.set(key,row)
    if ((sourceFilter&&entry.source!==sourceFilter)||(levelFilter&&entry.level!==levelFilter)) continue
    if (query&&![timestamp,source,level,description,...fields.flat()].join(' ').toLowerCase().includes(query)) continue
    rows.push(row)
  }
  diagnosticRows=nextRows
  const scroll=entries.scrollTop
  const focus=document.activeElement
  const visible=new Set(rows)
  for (const row of [...entries.children]) if (!visible.has(row)) row.remove()
  for (const [index,row] of rows.entries()) {
    if (entries.children[index]!==row) entries.insertBefore(row,entries.children[index]??null)
  }
  if (entries.contains(focus)&&document.activeElement!==focus) focus.focus({preventScroll:true})
  entries.scrollTop=scroll
  hint.textContent=diagnosticsError?'暂时无法读取诊断日志。':!diagnosticData?'正在读取诊断日志…':rows.length?'':query||sourceFilter||levelFilter?'没有匹配的日志。':'当前没有诊断记录。'
  hint.hidden=!hint.textContent
  updateLogScrollHint()
}

async function refreshDiagnostics() {
  if (!call||diagnosticsPending||document.hidden) return
  diagnosticsPending=true
  const ticket=diagnosticsTicket
  try {
    const reply=await call({op:'diagnostics'})
    if (ticket!==diagnosticsTicket) return
    diagnosticsError=!reply.ok||!Array.isArray(reply.diagnostics?.entries)
    if (!diagnosticsError) {
      diagnosticData={...reply.diagnostics,entries:reply.diagnostics.entries.filter(visibleDiagnostic)}
    }
  } catch {
    if (ticket===diagnosticsTicket) diagnosticsError=true
  } finally {
    diagnosticsPending=false
    if (ticket!==diagnosticsTicket) refreshDiagnostics()
    else {paintStatusBar();paintDiagnostics()}
  }
}

function bindState(next) {
  const changedScope=state?.phase!==next.phase||state?.tenant?.id!==next.tenant?.id||state?.user?.name!==next.user?.name
  state=next
  last=JSON.stringify(next)
  if (pendingLaunch&&!changedScope) {
    const agent=state.agents.find(agent=>agent.id===pendingLaunch.id)
    if (agent) {
      pendingLaunch.workspaceObserved ||= agent.workspace_pending
      showNotice(`${agent.name} · ${launchStage(agent)}`)
    }
  }
  if (changedScope) {
    selectedWorkspace='workspace'
    seenNotices.clear()
    messageRows=undefined
    $('messages-panel').replaceChildren()
    setDiagnosticsOpen(false)
    clearDiagnostics()
    resetIssues()
    selectDiagnostics('logs')
    refreshDiagnostics()
    refreshIssues(true)
  }
}

async function refresh() {
  if (!call||busy||document.hidden) return
  const seq=++serial
  try {
    const response=await call({op:'state'})
    if (seq!==serial) return
    if (!response.ok) {
      showNotice(errorText(response.error?.code),true)
      return
    }
    const serialized=JSON.stringify(response.state)
    if (last!==serialized) {
      bindState(response.state)
      if(!diagnostics.hidden&&selectedSection==='messages')readNotices()
      paint()
    }
  } catch {
    if (seq===serial&&!pendingLaunch) showNotice('无法读取本机状态，请检查 OneX 服务。',true)
  }
}

updateButton.onclick=openUpdateDialog
$('cancel-desktop-update').onclick=closeUpdateDialog
$('confirm-desktop-update').onclick=installUpdate
$('cancel-reconnect').onclick=closeReconnectDialog
$('confirm-reconnect').onclick=()=>{
  closeReconnectDialog()
  act({op:'reconnect',force:true},'已重新连接')
}
reconnectDialog.oncancel=event=>{
  event.preventDefault()
  closeReconnectDialog()
}
updateDialog.onkeydown=event=>{
  if (event.key==='Escape') {
    event.preventDefault()
    closeUpdateDialog()
  }
}
for (const id of ['diagnostics-source','diagnostics-level','diagnostics-query']) $(id).oninput=paintDiagnostics
if(!call){$('title').textContent='未连接桌面服务';$('content').append(styled('p','empty-state','请从 OneX Desktop 打开；浏览器演示请显式使用 ?mock=1。'))}else{
  $('diagnostics-footer').hidden=false
  await refresh()
  setInterval(()=>{
    refresh()
    if(!diagnostics.hidden&&selectedSection==='logs')refreshDiagnostics()
  },2000)
  const refreshSummaries=()=>{refreshDiagnostics();refreshIssues(true)}
  setInterval(refreshSummaries,15000)
  document.addEventListener('visibilitychange',()=>{refresh();refreshSummaries()})
}
