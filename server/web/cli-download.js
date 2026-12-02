const host = document.getElementById('cli-releases')
const targets = {
  'linux-x64': ['Linux x64 · Bash', 'bash ./'],
  'windows-x64': ['Windows x64 · PowerShell', '.\\'],
}

try {
  const response = await fetch('/v1/cli-releases')
  if (!response.ok) throw new Error('Download listing unavailable')
  const { items } = await response.json()
  host.replaceChildren()
  for (const item of items) {
    if (!Object.hasOwn(targets, item.target) || !/^dsk_[A-Z0-9]+$/.test(item.id)) continue
    const [label, command] = targets[item.target]
    const article = document.createElement('article')
    article.className = 'download-card'
    const heading = document.createElement('h2')
    heading.textContent = `${label} · ${item.version}`
    const link = document.createElement('a')
    link.href = `/v1/cli-releases/${item.id}/${item.target}/download`
    link.textContent = '下载安装脚本'
    const code = document.createElement('code')
    code.textContent = command + item.filename
    const install = document.createElement('p')
    install.append(code)
    const checksum = document.createElement('p')
    checksum.textContent = `SHA-256 ${item.sha256}`
    checksum.style.overflowWrap = 'anywhere'
    const ws = new URL('/v1/edge/ws', location.origin)
    ws.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const start = document.createElement('pre')
    start.textContent = item.target === 'linux-x64'
      ? `export ONEX_HOME="$HOME/.onex-cli/state"\nexport ONEX_SERVER='${ws.href}'\nonexd`
      : `$env:ONEX_HOME = Join-Path $HOME '.onex-cli/state'\n$env:ONEX_SERVER = '${ws.href}'\nonexd`
    const labelStart = document.createElement('p')
    labelStart.textContent = '设置 PATH 后，在第一个终端启动服务。第二个终端使用相同的 ONEX_HOME。'
    article.append(heading, link, install, checksum, labelStart, start)
    host.append(article)
  }
  if (!host.childElementCount) host.textContent = '暂无已发布的命令行安装脚本'
} catch {
  host.textContent = '加载失败，请刷新页面重试'
}
