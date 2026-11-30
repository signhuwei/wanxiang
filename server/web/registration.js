import { createLedger } from './ledger.js'
import { button, detailPanel, editForm, el } from './panel.js'
import { roleLabel } from './format.js'

const organizationFields = [
  { key: 'name', label: '单位中文名称', hint: '全平台唯一，可用于登录' },
  { key: 'login_id', label: '租户 ID 简记', hint: '1–32 位字母、数字、点、下划线或短横线' },
  { key: 'address', label: '地址' }, { key: 'tax_id', label: '税号' }, { key: 'bank_account', label: '账户' }
]
const personFields = [
  { key: 'name', label: '姓名', hint: '最多 32 个字符，租户内唯一，可用于登录' },
  { key: 'login_id', label: '用户 ID', hint: '1–32 位字母、数字、点、下划线或短横线' },
  { key: 'email', label: '邮箱', type: 'email' }, { key: 'phone', label: '手机号' },
  { key: 'occupation', label: '岗位' }, { key: 'age', label: '年龄', type: 'number', step: 1 }, { key: 'gender', label: '性别' }
]
const password = { key: 'password', label: '初始密码', type: 'password', hint: '至少 12 个字符' }
const statusLabel = { pending: '待审核', approved: '已通过', rejected: '未通过' }
const selected = (fields, values, prefix = '') => Object.fromEntries(fields.map(f => [f.key, values[prefix + f.key]]))
const invitationEndpoint = '/tenant-registration-invitations'
const invitationAction = 'create_tenant_registration_invitation'

function errors(action, fieldLabels = {}) {
  return async (...args) => {
    try { return await action(...args) } catch (error) {
      const label = {
        tenant_login_name_in_use: '该单位名称或租户 ID 已登记',
        member_login_name_in_use: '该姓名、用户 ID、邮箱或手机号已被本租户使用',
        platform_contract_required: '请先签发租户能力合约',
        registration_invitation_already_claimed: '该邀请已被使用，请联系邀请方。'
      }[error.detail?.reason]
      if (label) throw new Error(label, { cause: error })
      if (error.detail?.fields?.length) {
        const labels = { ...Object.fromEntries([...organizationFields, ...personFields, password].map(field => [field.key, field.label])), ...fieldLabels }
        const fields = error.detail.fields.map(key => key.startsWith('organization.')
          ? organizationFields.find(field => field.key === key.slice(13))?.label ?? key : labels[key] ?? key)
        throw new Error('请检查 ' + fields.join('、'), { cause: error })
      }
      throw error
    }
  }
}

function applyForm(pane, api, endpoint, done, invitation) {
  const prefix = (fields, key) => fields.map(field => ({ ...field, key: key + field.key }))
  editForm(pane, {
    fields: [
      ...prefix(organizationFields.map(field => invitation && field.key === 'login_id' ? { ...field, readonly: true } : field), 'org_'),
      ...prefix(personFields.slice(0,4).map(field => ({ ...field, label: '户主' + field.label })), 'owner_'),
      { ...password, key: 'owner_password', label: '户主初始密码' }
    ],
    values: invitation ? { org_login_id: invitation.login_id } : {},
    mode: 'create', label: invitation ? '开通并前往户主登录' : '提交申请',
    submit: errors((v, options) => api.post(endpoint, {
      organization: selected(organizationFields,v,'org_'),
      owner: selected([...personFields.slice(0,4),password],v,'owner_'),
      ...(invitation && { token: invitation.token, proof: invitation.proof })
    }, { ...options, signal:pane.signal })), done
  })
  if (invitation) {
    const input = pane.body.querySelector('input[type="password"]')
    const clearPassword = () => { input.value = '' }
    pane.signal.addEventListener('abort', clearPassword, { once: true })
    window.addEventListener('pagehide', clearPassword, { signal: pane.signal })
  }
}

export function invitedRegistrationPage(host, api, signal, token, openLogin) {
  const page = el('div', 'inline-pane')
  const head = el('div', 'inline-head')
  const back = el('a', 'link', '← 返回登录')
  back.href = '#/login'
  head.append(back, el('h2', null, '受邀开通租户'))
  const body = el('div', 'inline-body')
  const foot = el('div', 'inline-foot')
  page.append(head, body, foot)
  host.append(page)
  if (!token) {
    body.append(el('p', 'notice error', '请通过收到的邀请链接打开此页。'))
    return
  }
  const pane = { body, foot, signal, changed() {} }
  editForm(pane, {
    fields: [organizationFields[1]],
    mode: 'create',
    label: '验证邀请',
    submit: async (values, options) => {
      const loginId = values.login_id?.trim()
      if (!loginId) throw new Error('请输入邀请方告知的租户 ID 简记。')
      try {
        return await api.post(invitationEndpoint + '/verify', { token, login_id: loginId }, { ...options, signal })
      } catch (error) {
        if ([401, 403, 404, 409, 410].includes(error.status)) {
          throw new Error('邀请已失效或租户 ID 简记不匹配，请核对后重试。')
        }
        throw error
      }
    },
    done: invitation => {
      if (signal.aborted) return
      applyForm(pane, api, invitationEndpoint + '/redeem', result => openLogin(result.login_id), { ...invitation, token })
    },
  })
}

function revealInvitation(pane, result) {
  if (pane.signal.aborted) return
  const address = new URL('/', location.origin)
  address.hash = '/register-tenant?' + new URLSearchParams({ invite: result.token })
  const link = el('input', 'personal-token-value mono')
  link.value = address.href
  link.readOnly = true
  link.autocomplete = 'off'
  link.setAttribute('aria-label', '租户邀请链接')
  const notice = el('p', 'notice')
  notice.setAttribute('role', 'status')
  const copy = button('复制邀请链接', async () => {
    try {
      await navigator.clipboard.writeText(link.value)
      notice.textContent = '邀请链接已复制。'
    } catch {
      link.focus()
      link.select()
      notice.textContent = '已选中邀请链接，请用系统的复制命令复制。'
    }
  }, 'primary')
  const clear = () => {
    link.value = ''
    copy.disabled = true
  }
  window.addEventListener('pagehide', clear, { once: true, signal: pane.signal })
  pane.signal.addEventListener('abort', clear, { once: true })
  pane.body.replaceChildren(
    el('p', null, '收件人须输入租户 ID 简记 ' + result.login_id + ' 才能开通。'),
    link,
    notice
  )
  pane.foot.replaceChildren(copy, button('完成', pane.close))
  link.focus()
}

export function registrationPage(host, api, signal, receiptId) {
  const page = el('div','inline-pane')
  const head = el('div','inline-head')
  const back = el('a','link','← 返回登录')
  back.href = '#/login'
  head.append(back,el('h2',null,receiptId ? '租户登记进度' : '申请开通租户'))
  const body = el('div','inline-body'), foot = el('div','inline-foot')
  page.append(head,body,foot)
  host.append(page)
  if (!receiptId) {
    applyForm({ body,foot,signal,changed(){} },api,'/tenant-registrations',receipt => {
      location.hash = '#/register/' + receipt.id
    })
    return
  }
  const status = el('p',null,'正在读取')
  status.setAttribute('aria-live','polite')
  body.append(el('p',null,'申请编号 ' + receiptId),status)
  const refresh = button('查询审核状态',read)
  foot.append(refresh)
  async function read() {
    refresh.disabled=true
    try {
      const next=await api.get('/tenant-registrations/'+encodeURIComponent(receiptId)+'/status',{signal})
      status.textContent = statusLabel[next.status] + (next.tenant_login_id ? ' · 租户 ID ' + next.tenant_login_id : '')
    } catch (error) {
      if (!signal.aborted) status.textContent=error.message
    } finally { refresh.disabled=false }
  }
  void read()
}

export function platformRegistrations(host, api, signal) {
  const endpoint='/platform/tenant-registrations'
  let ledger
  const open=detailPanel(host,()=>ledger)
  const invite=button('生成租户邀请',()=>open('生成租户邀请',pane=>{
    const invitePane = { ...pane, signal: AbortSignal.any([signal, pane.signal]) }
    editForm(invitePane, {
      fields: [organizationFields[1]], mode: 'create', label: '生成一次性链接',
      submit: errors((values,options) => api.post('/platform'+invitationEndpoint, values, { ...options, signal: invitePane.signal }),
        { login_id: '租户 ID 简记' }),
      done: result => revealInvitation(invitePane,result)
    })
  }))
  invite.hidden=true
  function show(row) {
    open(row.name,async pane=>{
      const path=endpoint+'/'+encodeURIComponent(row.id)
      const draw=async()=>{
        const data=await api.get(path,{signal:pane.signal})
        const fields = [...organizationFields,
          ...personFields.slice(0,4).map(field=>({...field,key:'owner_'+field.key,label:'户主'+field.label})),
          {key:'status',label:'审核状态'},{key:'decision_note',label:'审核备注'}]
        const values={...data.organization,status:statusLabel[data.status],decision_note:data.decision_note}
        for(const field of personFields.slice(0,4)) values['owner_'+field.key]=data.owner[field.key]
        editForm(pane,{fields,values,mode:'view'})
        pane.headActions.replaceChildren()
        if (data.status==='approved') {
          const contract=el('a','link','转到平台合约')
          contract.href='#/platform/contracts'
          pane.foot.append(contract)
        }
        for (const action of data.actions.filter(action=>['approve','reject'].includes(action))) {
          const approve=action==='approve', label=approve?'批准开通':'拒绝申请'
          pane.headActions.append(button(label,()=>{
            editForm(pane,{fields:[{key:'note',label:'审核备注',type:'textarea'}],label,
              submit: (v, options)=>api.post(path+'/decision',{
                decision:approve?'approved':'rejected',revision:data.revision,note:v.note
              }, {...options,signal:pane.signal}),
              done:()=>{ draw().catch(error=>pane.body.replaceChildren(el('p','error-row',error.message))) }
            })
          },approve?'primary':undefined))
        }
      }
      await draw()
    })
  }
  ledger=createLedger(host,{
    title:'租户登记',rowKey:'id',signal,createAction:'create',createLabel:'新增租户申请',
    onCreate:()=>open('新增租户申请',pane=>applyForm(pane,api,endpoint,()=>pane.close())),
    fetchPage:async ({q,filters,cursor,limit,signal})=>{
      const page=await api.get(endpoint,{params:{q,status:filters.status,cursor,limit},signal})
      if (!signal?.aborted) invite.hidden=!page.actions?.includes(invitationAction)
      return page
    },
    onOpen:show,
    filters:[{key:'status',label:'状态',options:[{value:'',label:'全部状态'},...Object.entries(statusLabel).map(([value,label])=>({value,label}))]}],
    columns:[{key:'name',title:'单位名称',render:r=>r.name},{key:'login_id',title:'租户 ID',render:r=>r.login_id},
      {key:'status',title:'审核状态',render:r=>statusLabel[r.status]}]
  })
  host.querySelector('.toolbar').append(invite)
}

export async function memberRegistration(pane, api, roles) {
  editForm(pane,{
    fields:[...personFields,password,
      { key:'role',label:'角色',type:'select',allowEmpty:false,options:roles.map(({value})=>({value,label:roleLabel(value)})) },
      { key:'group_id',label:'分组',type:'select',options:await groupOptions(api,pane.signal)}],
    values:{role:'member'},mode:'create',label:'开通成员',
    submit:errors((values,options)=>api.post('/members/registrations',values,{...options,signal:pane.signal}))
  })
}

async function groupOptions(api,signal) {
  const options=[]
  let cursor
  do {
    const page=await api.get('/groups',{params:{limit:200,cursor},signal})
    options.push(...page.items.map(group=>({value:group.id,label:group.name})))
    cursor=page.next_cursor
  } while (cursor)
  return options
}

export async function tenantRegistrationProfile(host,api,signal) {
  const path='/tenant/registration-profile'
  const body=el('div','inline-body'), foot=el('div','inline-foot')
  const pane={body,foot,signal,changed(){}}
  const page=el('div','inline-pane')
  page.append(el('h2','inline-head','租户档案'),body,foot)
  host.append(page)
  const draw=data=>{
    editForm(pane,{fields:organizationFields,values:data,mode:'view'})
    if (!data.actions.includes('update')) return
    foot.append(button('编辑档案',()=>{
      editForm(pane,{fields:organizationFields.map(field=>({...field,readonly:['name','login_id'].includes(field.key)})),
        values:data,submit:errors((v,options)=>api.request(path,{
          method:'PATCH',body:{...selected(organizationFields.slice(2),v),revision:data.revision},...options,signal
        })),done:draw})
    },'primary'))
  }
  try { draw(await api.get(path,{signal})) } catch (error) {
    if (!signal.aborted) body.replaceChildren(el('p','error-row',error.message))
  }
}
