import { button, el } from './panel.js'
import { idempotencyKey } from './idempotency.js'

const path = '/platform/artifact-delivery'
const kinds = {
  agent: 'Agent 安装包', agent_runtime: 'Agent 配套引擎', tool: 'Tools',
  desktop: 'OneX 安装包', desktop_update: 'OneX 自动更新包',
}
const modes = { local: 'Mac mini 本机', cloud: '云端同域下载', redirect: '云端重定向' }

function modeOptions(selection, kind, inherit = false) {
  selection.replaceChildren()
  if (inherit) {
    const option = el('option', null, '沿用类型默认设置')
    option.value = ''
    selection.append(option)
  }
  for (const mode of kind === 'desktop' ? ['local', 'cloud', 'redirect'] : ['local', 'cloud']) {
    const option = el('option', null, modes[mode])
    option.value = mode
    selection.append(option)
  }
}

export async function artifactDeliveryPage(host, api, signal) {
  const page = el('div', 'form-grid')
  const notice = el('div', 'notice', '正在读取制品下载设置…')
  notice.setAttribute('role', 'status')
  host.append(notice, page)
  const tell = (message, error = false) => {
    notice.textContent = message
    notice.className = error ? 'notice error' : 'notice'
  }
  async function load() {
    const result = await api.get(path, { signal })
    if (signal?.aborted) return
    page.replaceChildren()
    for (const row of result.defaults) {
      const label = kinds[row.kind]
      if (!label) continue
      const field = el('label', 'field')
      field.append(el('span', null, label))
      if (!result.actions.includes('update')) {
        field.append(el('output', null, modes[row.mode]))
        page.append(field, el('div'))
        continue
      }
      const selection = el('select')
      modeOptions(selection, row.kind)
      selection.value = row.mode
      field.append(selection)
      const save = button('保存', async () => {
        const mode = selection.value
        save.disabled = selection.disabled = true
        try {
          const saved = await api.put(`${path}/${encodeURIComponent(row.kind)}`, { mode, revision: row.revision },
            { signal, idempotencyKey: idempotencyKey() })
          Object.assign(row, saved)
          tell(`${label}已设为${modes[saved.mode]}`)
        } catch (error) {
          if (signal?.aborted) return
          if (error.status === 409) {
            await load().catch(() => {})
            tell('设置已更新，请重新选择下载方式。', true)
          } else tell(error.message, true)
        } finally {
          selection.disabled = false
          save.disabled = selection.value === row.mode
        }
      }, 'primary')
      save.disabled = true
      selection.onchange = () => { save.disabled = selection.value === row.mode }
      const controls = el('div', 'toolbar')
      controls.append(save)
      page.append(field, controls)
    }
    if (result.actions.includes('update')) override()
  }

  function override() {
    const kind = el('select')
    for (const [value, label] of Object.entries(kinds)) {
      const option = el('option', null, label)
      option.value = value
      kind.append(option)
    }
    const digest = el('input')
    digest.maxLength = 64
    digest.spellcheck = false
    const mode = el('select')
    mode.disabled = true
    let current
    const reset = () => { current = undefined; mode.disabled = save.disabled = true }
    const lookup = button('读取设置', async () => {
      const sha256 = digest.value.trim().toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(sha256)) { tell('请输入完整 SHA-256。', true); return }
      reset()
      const activeKind = kind.value
      lookup.disabled = true
      try {
        const row = await api.get(`${path}/${activeKind}/${sha256}`, { signal })
        if (signal?.aborted || kind.value !== activeKind || digest.value.trim().toLowerCase() !== sha256) return
        current = row
        mode.value = row.mode ?? ''
        mode.disabled = false
        tell('已读取单个制品设置。')
      } catch (error) { if (!signal?.aborted) tell(error.message, true) }
      finally { lookup.disabled = false }
    })
    const save = button('保存单个制品设置', async () => {
      if (!current) return
      const row = current
      mode.disabled = save.disabled = true
      try {
        const response = await api.put(`${path}/${row.kind}/${row.sha256}`, { mode: mode.value || null, revision: row.revision },
          { signal, idempotencyKey: idempotencyKey() })
        if (current === row) current = response
        tell('已保存单个制品设置。')
      } catch (error) {
        if (signal?.aborted) return
        if (error.status === 409) { reset(); tell('设置已更新，请重新读取。', true) }
        else tell(error.message, true)
      } finally {
        mode.disabled = !current
        save.disabled = !current || (mode.value || null) === current.mode
      }
    }, 'primary')
    save.disabled = true
    kind.onchange = () => { modeOptions(mode, kind.value, true); reset() }
    digest.oninput = reset
    mode.onchange = () => { save.disabled = !current || (mode.value || null) === current.mode }
    modeOptions(mode, kind.value, true)
    const label = (text, input) => {
      const field = el('label', 'field')
      field.append(el('span', null, text), input)
      return field
    }
    const heading = el('h3', 'wide', '单个制品设置')
    const controls = el('div', 'toolbar')
    controls.append(lookup, save)
    page.append(heading, label('制品类型', kind), label('SHA-256', digest), label('下载方式', mode), controls)
  }
  try {
    await load()
    if (!signal?.aborted) tell('已在云端校验的制品可以使用云端下载。')
  } catch (error) {
    if (!signal?.aborted) tell(error.message, true)
  }
}
