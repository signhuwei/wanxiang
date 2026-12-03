import { renderForm } from './form.js'
import { idempotencyKey } from './idempotency.js'
import { button, el } from './panel.js'

export function renderPasswordForm({ body, foot, signal: parentSignal }, api, { memberId, close, done } = {}) {
  const reset = memberId !== undefined
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal])
  const form = renderForm(body, { mode: 'edit', sections: [{ fields: [
    ...(!reset ? [{ key: 'current_password', type: 'password', label: '当前密码', autocomplete: 'current-password' }] : []),
    { key: 'new_password', type: 'password', label: '新密码', hint: '至少 12 个字符' },
    { key: 'confirmation', type: 'password', label: '确认新密码' }
  ] }] })
  const inputs = [...body.querySelectorAll('input[type="password"]')]
  const clearPasswords = () => { for (const input of inputs) input.value = '' }
  signal.addEventListener('abort', clearPasswords, { once: true })
  window.addEventListener('pagehide', clearPasswords, { signal })
  let key = idempotencyKey()
  body.addEventListener('input', () => { key = idempotencyKey() }, { signal })
  const label = reset ? '确认重置' : '保存密码'
  const save = button(label, async () => {
    const { current_password, new_password, confirmation } = form.collect()
    if ((!reset && !current_password) || !new_password || Array.from(new_password).length < 12 ||
        new TextEncoder().encode(new_password).length > 256 || new_password !== confirmation) {
      form.setNotice('请输入所需密码。新密码至少 12 个字符、最多 256 字节，两次输入须一致。', 'error')
      return
    }
    save.disabled = true
    for (const input of inputs) input.disabled = true
    try {
      const path = reset ? '/members/' + encodeURIComponent(memberId) + '/password' : '/auth/password'
      await api.request(path, { method: 'PATCH', signal, idempotencyKey: key,
        body: reset ? { new_password } : { current_password, new_password } })
      if (signal.aborted) return
      clearPasswords()
      key = idempotencyKey()
      if (done) {
        controller.abort()
        done()
      } else form.setNotice('密码已修改。')
    } catch (error) {
      if (!signal.aborted) form.setNotice(error.message, 'error')
    } finally {
      save.disabled = false
      for (const input of inputs) input.disabled = false
    }
  }, 'primary')
  const back = close ? button('取消', () => { controller.abort(); close() }, 'link') : null
  foot.replaceChildren(...(back ? [back, save] : [save]))
  body.querySelector('.notice').setAttribute('role', 'status')
  inputs[0].focus()
}

export function accountPasswordPage(host, api, signal) {
  host.classList.add('page')
  const body = el('div', 'page')
  const foot = el('div', 'inline-foot')
  host.append(el('h2', null, '修改密码'), body, foot)
  renderPasswordForm({ body, foot, signal }, api)
}
