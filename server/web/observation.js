import { createLedger } from './ledger.js'
import { reassignmentColumn, reassignmentPanel } from './observe-reassignment.js'
import { detailPanel, el, button } from './panel.js'
import { formatMilli, formatDateTime, agentLabel, AGENT_OPTIONS, quotaUsageLevel, formatQuotaUsage } from './format.js'

export async function readStream(body, receive) {
  const reader=body.pipeThrough(new TextDecoderStream()).getReader()
  let buf='', lines=[]
  try {
    for (;;) {
      const {value,done}=await reader.read(); if(done) break
      buf+=value
      let i
      while ((i=buf.indexOf('\n'))!==-1) {
        const line=buf.slice(0,i).replace(/\r$/,''); buf=buf.slice(i+1)
        if (!line) {
          if (lines.length) { try {receive(JSON.parse(lines.join('\n')))} catch {} }
          lines=[]
        } else if(line.startsWith('data:')) lines.push(line.slice(5).trimStart())
      }
    }
  } finally {reader.releaseLock()}
}
const names={user_message:'用户',assistant_message:'助手',system_message:'系统',tool_call:'工具调用',tool_result:'工具结果',session_start:'会话开始',session_resume:'恢复会话',session_end:'会话结束',gap:'采集缺口',compact:'上下文摘要'}
function contentText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n')
  if (value?.type === 'text' && typeof value.text === 'string') return value.text
  if (value?.type === 'image') return `[图片 · ${value.media_type || '未知格式'}${Number.isInteger(value.bytes) ? ` · ${value.bytes} 字节` : ''}]`
  return ''
}
export function eventText(e) {
  const p=e.payload || {}
  switch(e.kind) {
    case 'session_start': return `${[agentLabel(p.agent),p.agent_version].filter(Boolean).join(' ')} · 模型 ${p.model || '未知'}`
    case 'user_message': case 'assistant_message': case 'system_message': return contentText(p.content) || '无可展示的正文'
    case 'tool_call': return p.tool || '未命名工具'
    case 'tool_result': return (contentText(p.output) || '无可展示的输出') + (p.truncated ? '\n（结果已截断）' : '')
    case 'compact': return p.summary == null ? '上下文已压缩' : (contentText(p.summary) || '上下文已压缩')
    case 'session_resume': return '已继续原会话'
    case 'session_end':
      if (p.reason === 'desktop_process_exited') return '桌面进程已退出'
      if (p.reason === 'daemon_restart') return 'Edge 重启后补记结束'
      return p.reason || '会话已结束'
    case 'gap': return `采集缺口：${p.reason || '原因未知'}`
    default: return '不支持展示此事件'
  }
}
function eventRow(e) {
  const row=el('article',e.kind==='gap'?'message gap':e.kind==='user_message'?'message user-message':'message')
  const header=el('header','message-meta')
  const time=el('time',null,formatDateTime(e.at))
  time.dateTime=e.at
  header.append(el('strong',null,names[e.kind] || '其他事件'),time)
  row.append(header,el(e.kind==='tool_result'?'pre':'div','message-body',eventText(e)))
  if(e.kind==='tool_call' && e.payload?.input != null) {
    const details=el('details');details.append(el('summary',null,'查看工具输入'),el('pre',null,JSON.stringify(e.payload.input,null,2)));row.append(details)
  }
  return row
}
function compactCell(title,stats) {
  const cell=el('div','observe-identity');cell.append(el('span',null,title),el('small','observe-stats',stats));return cell
}
function updateCompactCell(current, next) {
  for (let i = 0; i < next.children.length; i++) {
    if (current.children[i].textContent !== next.children[i].textContent) {
      current.children[i].textContent = next.children[i].textContent
    }
  }
}
const monthCost=p=>p.month_cost_milli == null ? '未提供' : formatMilli(p.month_cost_milli)+' 粒橡皮'
const turns=s=>s.turn_count == null ? '轮数未提供' : s.turn_count+' 轮'
function usageText(s) {
  return `输入 ${s.input_tokens} · 输出 ${s.output_tokens} · 缓存读取 ${s.cache_read_tokens} · 缓存写入 ${s.cache_write_tokens} token · ${formatMilli(s.cost_milli)} 粒橡皮` +
    (s.pending_usage_count ? ` · ${s.pending_usage_count} 笔待结算` : '')
}
function sessionActions(view,api,session,signal) {
  const endpoint='/observe/sessions/'+encodeURIComponent(session.id)
  const message=el('p','muted')
  if(session.actions?.includes('export')) view.foot.append(button('导出会话', async event=>{
    const action=event.currentTarget
    action.disabled=true
    try {
      const events=[]
      let cursor
      do {
        const data=await api.get(endpoint+'/export',{params:{cursor,limit:200},signal})
        events.push(...data.items);cursor=data.next_cursor
      } while(cursor&&!signal.aborted)
      if(signal.aborted) return
      const url=URL.createObjectURL(new Blob([JSON.stringify({session_id:session.id,events},null,2)],{type:'application/json'}))
      const link=el('a');link.href=url;link.download='session-'+session.id+'.json';link.click()
      setTimeout(()=>URL.revokeObjectURL(url),1000)
    } catch(error){if(!signal.aborted)message.textContent=error.message}
    finally{action.disabled=false}
  }))
  if(session.actions?.includes('share')) {
    const open=detailPanel(view.body)
    view.foot.append(button('管理分享',()=>open('会话分享',async pane=>{
      const list=el('ul'),recipient=el('input'),notice=el('p','error-row')
      recipient.setAttribute('aria-label','接收成员 ID')
      const update=async operation=>{
        try {const data=await operation;paint(data.items);notice.textContent=''}
        catch(error){if(!signal.aborted)notice.textContent=error.message}
      }
      function paint(items) {
        list.replaceChildren(...items.map(item=>{
          const li=el('li',null,item.recipient+' ')
          li.append(button('撤销',()=>update(api.request(endpoint+'/shares/'+encodeURIComponent(item.recipient),{method:'DELETE',signal}))))
          return li
        }))
      }
      const label=el('label',null,'接收成员 ID');label.append(recipient)
      pane.body.append(list,label,notice)
      pane.foot.append(button('分享',()=>update(api.post(endpoint+'/shares',{recipient:recipient.value.trim()},{signal})),'primary'))
      await update(api.get(endpoint+'/shares',{signal}))
    })))
  }
  view.body.append(message)
}
export function sharedSessions(host,api,signal) {
  let list
  const open=detailPanel(host,()=>list)
  list=createLedger(host,{title:'分享给我的会话',rowKey:'id',signal,searchable:false,
    columns:[{key:'agent',title:'Agent'},{key:'user_id',title:'分享人'},{title:'分享时间',render:item=>formatDateTime(item.created_at)}],
    fetchPage:async({cursor,limit})=>{
      const data=await api.get('/observe/shared',{params:{cursor,limit},signal})
      return {...data,items:data.items.map(item=>({...item,actions:['read']}))}
    },
    onOpen:s=>open(s.agent,pane=>{
      pane.body.classList.add('conversation')
      let seq=0
      const more=button('读取更多',async()=>{
        more.disabled=true
        try {
          const data=await api.get('/observe/sessions/'+encodeURIComponent(s.id)+'/events',{params:{after_seq:seq,limit:100},signal})
          for(const item of data.items){pane.body.append(eventRow(item));seq=item.seq}
          more.hidden=!data.next_cursor
        } catch(error){if(!signal.aborted)pane.body.textContent=error.message}
        finally{more.disabled=false}
      })
      pane.foot.append(more);more.click()
    })})
}
function sessionFilters(includeMember, apply) {
  const disclosure = el('details', 'observe-filters')
  const summary = el('summary', null, '筛选会话')
  const form = el('form')
  disclosure.append(summary, form)
  function field(key, label, options, type = 'text') {
    const control = el(options ? 'select' : 'input')
    if (options) {
      for (const { value, label } of options) control.add(new Option(label, value))
    } else control.type = type
    control.name = key
    control.setAttribute('aria-label', label)
    const wrapper = el('label', null, label)
    wrapper.append(control)
    form.append(wrapper)
  }
  field('agent', 'Agent', [{ value: '', label: '全部 Agent' }, ...AGENT_OPTIONS])
  if (includeMember) field('user_id', '成员 ID')
  field('device_id', '设备 ID')
  field('status', '会话状态', [
    { value: '', label: '全部状态' }, { value: 'active', label: '进行中' }, { value: 'ended', label: '已结束' }
  ])
  field('started_from', '开始时间从（本地）', null, 'datetime-local')
  field('started_to', '开始时间早于（本地）', null, 'datetime-local')
  const submit = el('button', 'primary', '应用筛选')
  const reset = el('button', null, '清除筛选')
  reset.type = 'button'
  reset.onclick = () => { form.reset(); form.requestSubmit() }
  const until = form.elements.started_to
  form.addEventListener('input', () => until.setCustomValidity(''))
  form.addEventListener('reset', () => until.setCustomValidity(''))
  form.addEventListener('submit', event => {
    event.preventDefault()
    const params = {}
    for (const [key, raw] of new FormData(form)) {
      const value = raw.trim()
      if (value) params[key] = key.startsWith('started_') ? new Date(value).toISOString() : value
    }
    if (params.started_from && params.started_to && params.started_from > params.started_to) {
      until.setCustomValidity('结束边界须晚于或等于起始边界')
      until.reportValidity()
      return
    }
    const count = Object.keys(params).length
    summary.textContent = count ? `筛选会话（${count}）` : '筛选会话'
    apply(params)
  })
  form.append(submit, reset)
  return disclosure
}

const workspaceColumns = [
  { title: '工作空间', render: w => compactCell(w.display_name, w.session_count + ' 个会话'), update: updateCompactCell },
  { key: 'device_id', title: '设备 ID' },
  { key: 'session_count', title: '会话数' },
  { title: '最近活动', render: w => formatDateTime(w.last_active_at) }
]

function quotaCell(p) {
  if (p.quota_milli === undefined || p.month_used_milli === undefined) return '—'
  if (quotaUsageLevel(p.month_used_milli, p.quota_milli) !== 'error') return '—'
  return el('span', 'status error', formatQuotaUsage(p.month_used_milli, p.quota_milli) + ' · 已达配额')
}
const peopleColumns = [
  { title: '人员', render: p => compactCell(p.name + ' · ' + formatDateTime(p.last_active_at),
    `${p.session_count} 个会话 · 本月 ${monthCost(p)}`), update: updateCompactCell },
  { title: 'Agent', render: p => p.last_agent ? agentLabel(p.last_agent) : '—' },
  { key: 'session_count', title: '会话数' }, { title: '本月费用', render: monthCost },
  { title: '配额', render: quotaCell },
  { title: '最近活动', render: p => formatDateTime(p.last_active_at) }
]
const sessionColumns = [
  { title: 'Agent', render: s => compactCell(agentLabel(s.agent), formatDateTime(s.started_at) + ' · ' + turns(s)), update: updateCompactCell },
  { title: '开始时间 ↓', render: s => formatDateTime(s.started_at) }, { key: 'model', title: '模型' },
  { key: 'user_id', title: '成员 ID' }, { key: 'device_id', title: '设备 ID' },
  { title: '状态', render: s => s.ended_at ? '已结束' : '进行中' },
  { title: '轮数', render: turns }, { key: 'input_tokens', title: '输入 token' }, { key: 'output_tokens', title: '输出 token' },
  { title: '橡皮', render: s => formatMilli(s.cost_milli) }, { key: 'id', title: '会话 ID' }
]

function sessionDetail(view, api, s, signal) {
  const node = view.body
  node.classList.add('conversation')
  const summary = el('div', 'muted', usageText(s))
  node.append(summary)
  sessionActions(view, api, s, signal)
  let seq = 0, loading = false, pending = false
  const more = button('读取更多', load)
  const error = el('span', 'error-row')
  view.foot.append(error, more)
  async function load() {
    if (signal.aborted || !node.isConnected) return
    if (loading) { pending = true; return }
    loading = true
    more.disabled = true
    try {
      const data = await api.get('/observe/sessions/' + encodeURIComponent(s.id) + '/events', {
        params: { after_seq: seq, limit: 50 }, signal
      })
      if (signal.aborted) return
      error.textContent = ''
      for (const event of data.items) {
        if (event.seq <= seq) continue
        seq = event.seq
        node.append(eventRow(event))
      }
      more.hidden = !data.next_cursor
    } catch (e) {
      if (!signal.aborted) {
        if (e.status === 403 || e.status === 404) view.close()
        else { error.textContent = e.message; more.hidden = false }
      }
    } finally {
      loading = false
      more.disabled = false
      if (pending) { pending = false; load() }
    }
  }
  load()
  return { id: s.id, node, load, summary, close: view.close }
}

export function observePage(host, api, session, signal, mode = 'workspaces') {
  const byWorkspace = mode === 'workspaces'
  host.classList.add('page', 'observation')
  const live = el('span', 'muted')
  const status = el('div', 'observe-status')
  status.append(live)
  const rootHost = el('div', 'page')
  let filters = {}, sessions, reading
  let workspacePath = [], closeSessions
  const breadcrumbs = el('nav', 'toolbar')
  breadcrumbs.setAttribute('aria-label', '工作空间层级')
  breadcrumbs.hidden = true
  function goToLevel(path) {
    closeSessions?.()
    workspacePath = path
    breadcrumbs.hidden = !path.length
    breadcrumbs.replaceChildren(button('全部工作空间', () => goToLevel([]), 'link'))
    path.forEach((group, i) => breadcrumbs.append(document.createTextNode(' / '), i + 1 === path.length
      ? el('strong', null, group.display_name)
      : button(group.display_name, () => goToLevel(path.slice(0, i + 1)), 'link')))
    ledger.setSelected(null)
    ledger.refresh()
  }
  const children = {
    title: '下级工作区',
    render(group) {
      if (!group.actions?.includes('read_child_workspaces')) return '—'
      return button('查看子工作区（' + group.child_count + '）', event => {
        event.stopPropagation()
        goToLevel([...workspacePath, group])
      }, 'link')
    },
    update(current, next) {
      if (current.textContent !== next.textContent) current.textContent = next.textContent
      current.onclick = next.onclick
    }
  }
  host.append(status)
  if (byWorkspace) host.append(sessionFilters(true, params => {
    filters = params
    if (reading?.node.isConnected) reading.close()
    ledger.refresh()
    if (sessions?.host.isConnected) sessions.list.refresh()
  }))
  if (byWorkspace) host.append(breadcrumbs)
  host.append(rootHost)
  const openGroup = detailPanel(rootHost, () => ledger, { live: true })
  const ledger = createLedger(rootHost, {
    title: byWorkspace ? '工作空间台账' : '监察人员', rowKey: byWorkspace ? 'id' : 'user_id',
    columns: byWorkspace ? [...workspaceColumns, children] : peopleColumns, searchable: !byWorkspace, signal,
    fetchPage: ({ q, cursor, limit, signal }) => api.get(byWorkspace ? '/observe/workspaces' : '/observe/people',
      { params: { ...filters, ...(byWorkspace && {parent_workspace_id:workspacePath.at(-1)?.id ?? 'root'}), q, cursor, limit }, signal }),
    onOpen: group => openGroup(byWorkspace ? group.display_name : group.name, pane => openSessions(group, pane))
  })
  function openSessions(group, pane) {
    closeSessions = pane.close
    const scope = byWorkspace ? { workspace_id: group.id } : { user_id: group.user_id }
    const paneSignal = AbortSignal.any([signal, pane.signal])
    let personFilters = {}
    reading = null
    pane.body.classList.add('child-ledger')
    if (byWorkspace && group.actions?.includes('read_child_workspaces')) {
      pane.headActions.append(button('查看子工作区（' + group.child_count + '）', () => goToLevel([...workspacePath, group]), 'link'))
    }
    if (!byWorkspace) {
      const stats = el('a', null, '按模型统计')
      stats.href = '#/tenant/statistics?' + new URLSearchParams(scope)
      pane.headActions.append(stats)
      pane.body.append(sessionFilters(false, params => {
        personFilters = params
        if (reading?.node.isConnected) reading.close()
        list.refresh()
      }))
    }
    const listHost = el('div', 'page')
    pane.body.append(listHost)
    const open = detailPanel(listHost, () => list, { live: true })
    const assignment = reassignmentColumn(s => {
      list.setSelected(s.id)
      open('重归档会话 · ' + s.id, view => reassignmentPanel(view, api, s, AbortSignal.any([paneSignal, view.signal]), () => {
        ledger.reloadInBackground()
        list.reloadInBackground()
      }))
    })
    const list = createLedger(listHost, {
      title: '会话', signal: paneSignal, columns: [...sessionColumns, assignment], openAction: 'read_content',
      noOpenText: '无正文查看权限，可请户主开放', searchLabel: '查询会话 ID、Agent 或模型',
      fetchPage: async ({ q, cursor, limit, signal }) => {
        const data = await api.get('/observe/sessions', {
          params: { ...filters, ...personFilters, ...scope, q, cursor, limit }, signal
        })
        if (!signal.aborted && reading?.node.isConnected) {
          const row = data.items.find(s => s.id === reading.id)
          if (row && !row.actions?.includes('read_content')) reading.close()
          else if (row && reading.summary.textContent !== usageText(row)) reading.summary.textContent = usageText(row)
        }
        return data
      },
      onOpen: s => open(agentLabel(s.agent) + ' / ' + (s.model || s.id), view => {
        reading = sessionDetail(view, api, s, AbortSignal.any([paneSignal, view.signal]))
      })
    })
    sessions = { host: listHost, list, userId: scope.user_id }
  }

  let timer, retry, refreshSessions = false
  function refresh(summary) {
    if (summary.type !== 'workspace' && reading?.node.isConnected && (!summary.session_id || summary.session_id === reading.id)) reading.load()
    if (byWorkspace || !summary.user_id || summary.user_id === sessions?.userId) refreshSessions = true
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      if (signal.aborted) return
      ledger.reloadInBackground()
      if (refreshSessions && sessions?.host.isConnected) sessions.list.reloadInBackground()
      refreshSessions = false
    }, 200)
  }
  async function connect() {
    try {
      const res = await fetch('/v1/observe/stream', {
        headers: { Authorization: 'Bearer ' + session.token, Accept: 'text/event-stream' }, signal
      })
      if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) throw Error('实时订阅不可用')
      live.textContent = '实时更新已连接'
      refresh({})
      await readStream(res.body, refresh)
    } catch { /* Reconnect while this tab is active. */ }
    if (!signal.aborted) {
      live.textContent = '实时更新已断开，稍后重连'
      retry = setTimeout(connect, 3000)
    }
  }
  signal.addEventListener('abort', () => { clearTimeout(timer); clearTimeout(retry) }, { once: true })
  connect()
}
