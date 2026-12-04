# Windows x64 内测安装器

在 Windows PowerShell 中执行。构建端使用 Git、Rust MSVC、Bun 1.4.5 和 Tauri CLI 2.10.0。构建脚本按 [deploy/bun-version](../bun-version) 检查 Bun，使用 mise 时在仓库根目录运行 `mise install`。按 Tauri 指南准备 Microsoft C++ Build Tools 的「使用 C++ 的桌面开发」工作负载及 WebView2。 [Tauri Windows 前置条件](https://v2.tauri.app/start/prerequisites/#windows)

## 从 colima-release 接手本批构建

2026-12-04 生产目录核对时，macOS Desktop 与 Linux x64 CLI 上一批已发布 `0.1.0-rc62`，Windows x64 为 `0.1.0-rc59`。本批 Windows 发布机使用 `0.1.0-rc63` 独立构建和验收。本批源头为 GitHub 的 `deploy/colima-release`。以下命令在干净的 Windows 工作副本根目录运行，使用交接给发布机的完整 SHA 锁定源码；其他开发环境可从该提交另开分支。[生产 Desktop 目录](https://x.onec-ai.com/v1/desktop-releases) · [Git 主线](https://github.com/signhuwei/wanxiang/tree/deploy/colima-release)

```powershell
$sourceSha = Read-Host '本批次交接的 40 位 Git SHA'
if ($sourceSha -notmatch '^[0-9a-f]{40}$') { throw '需要完整 Git SHA' }
if (git status --porcelain) { throw '请使用干净的发布工作副本' }
git fetch https://github.com/signhuwei/wanxiang.git refs/heads/deploy/colima-release
if ($LASTEXITCODE -ne 0) { throw '无法读取生产主线' }
git merge-base --is-ancestor $sourceSha FETCH_HEAD
if ($LASTEXITCODE -ne 0) { throw '交接提交不在生产主线历史内' }
git switch --detach $sourceSha
if ($LASTEXITCODE -ne 0) { throw '未能切换到交接提交' }

$version = '0.1.0-rc63'
$env:ONEX_PUBLIC_ORIGIN = 'https://x.onec-ai.com'
$env:ONEX_DESKTOP_UPDATE_KEY = (Get-Content -Raw deploy/mac/production-update.pub).Trim()
.\deploy\windows\build.ps1 -Release -Version $version
```

发布机保留脚本最后输出的 JSON。核对 `revision` 与交接 SHA 相同，`version` 与本批版本相同，并保存 `installer`、`desktop_update` 所指的文件。`deploy/mac/production-update.pub` 是编入客户端的公开更新验签密钥，已核对能验证在产 Windows rc59 清单。正式构建还使用 Python 3 打包 CLI；本批独立 PowerShell CLI 仅留作构建产物。

### 发布并核对公开下载

在已获授权的签名机，用同一提交的脚本和 Windows 验收过的两个制品发布。如果签名机与构建机分离，随两个制品交接构建输出及各自的 SHA-256，在签名机逐一核对。下例的 `$sourceSha`、`$version` 和 `$env:ONEX_PUBLIC_ORIGIN` 沿用本次构建值。命令从本地文件读取平台登录令牌，使用 Edge 的 Ed25519 私钥给 `.onex-update` 签名。Server 镜像使用另一对发布密钥。

```powershell
$installer = Read-Host '本批 NSIS installer 的本机完整路径'
$bundle = Read-Host '本批 desktop_update 的本机完整路径'
$env:ONEX_RELEASE_LOGIN_TOKEN_FILE = Read-Host '签名机已有的平台登录令牌文件路径'
$env:ONEX_EDGE_UPDATE_PRIVATE_KEY = Read-Host '签名机已有的 Edge 更新签名私钥路径'
bun --no-env-file deploy/release.ts publish-windows $env:ONEX_PUBLIC_ORIGIN $version $sourceSha $installer $bundle
if ($LASTEXITCODE -ne 0) { throw 'Windows 发布未完成，请核对草稿及制品摘要' }
```

发布结果应为 `windows/x64`、本批版本和 SHA，状态为 `published`。同一 Windows 版本已绑定其他提交时，保留该记录，使用新版本重新构建。到公开目录核对安装器的大小与 SHA-256，再到自动更新清单核对 `version`、`kind=windows-edge-bundle` 及 `.onex-update` 摘要。从 rc59 测试设备完成一次标题栏更新，核对设备身份、运行中的 Agent 和空闲后的 daemon 版本。手工下载与自动更新验收分别留回执。[安装包目录](https://x.onec-ai.com/v1/desktop-releases) · [Windows 更新清单](https://x.onec-ai.com/v1/desktop-updates/windows/x64) · [发布契约](../../contracts/desktop-releases.md)

## 内测与安装验收

内测时可以用 `-ServerOrigin` 覆盖环境变量。

```powershell
.\deploy\windows\build.ps1 -ServerOrigin 'http://192.168.3.211:18700' -Version '0.1.0-rc20'
```

脚本编译 x64 原生 onex 与 onexd，执行锁定依赖的 Rust 工作区测试，并用 Tauri 打包当前用户模式的 NSIS 安装器。输出中包含 Git 提交、应用版本、安装器路径、文件字节数和 SHA-256。安装器默认写入 `edge\target\onex-windows\x86_64-pc-windows-msvc\release\bundle\nsis`。

`-Version` 写入安装器和 Desktop 应用。正式构建同时指定 `-Release`。各平台发行批次见 [Edge 构建与发布](../README.md#平台维护与发布)。

启用标题栏更新时，将同一次构建输出的 `desktop_update` 文件作为签名更新制品。该 `.onex-update` 包含同一版本的 Desktop、`onex.exe` 和 `onexd.exe`。确认后 Desktop 先更新并重启。已启动的 Agent 继续由原 daemon 纳管，CLI 和 daemon 在后台空闲后切换。首次启用完整自动更新时需要安装支持该制品的 NSIS 版本。

安装器一起安装 OneX Desktop、`onex.exe` 和 `onexd.exe`，并为当前用户注册 Edge daemon 登录自启和终端命令。安装完成后完全退出并重新打开 Windows Terminal 或 PowerShell，可运行 `(Get-Command onex).Source` 查看命令路径，运行 `onex status` 查看设备状态。CLI 和 Desktop 使用同一 daemon 与设备身份。

Edge 安装器写入应用前会执行 `git --version`，并检查 Git for Windows 的注册表安装路径。缺失时优先用当前用户的 WinGet 安装官方 `Git.Git`。没有 WinGet 的设备从 Git for Windows 官方发行下载固定的 x64 安装器，按微软清单核对 SHA-256 后执行。Git 仍不可用时，安装器显示错误并退出。Edge 会从注册表找到新装的 Git，安装器启动的首个 Agent 也可直接使用。 [Git for Windows 安装](https://git-scm.com/install/windows) · [WinGet 安装命令](https://learn.microsoft.com/en-us/windows/package-manager/winget/install)

在 Windows x64 测试快照里验收两种情况。在已有 Git 的快照上，记录安装前后的 `git --version`，确认原版本继续可用。在没有 Git 的快照上，以普通用户运行 NSIS 安装器，确认安装器安装了 Git，再直接从完成页启动 OneX Desktop。登录内测租户后，从 OneX 启动 Agent 并执行 `git --version`。用没有 WinGet 的快照走一遍官方安装器下载路径。恢复一个已有 Edge、无 Git 的快照并暂时断网，执行原地重装，确认报告失败，原 Edge 和自启项保留。

Windows 验收记录编译与测试退出状态、安装器及摘要，并在指定的测试用户下验证安装、自启、登录、受管终端、重开后的设备身份和卸载清理。测试只使用内测账号与合成对话。[Tauri NSIS 安装器](https://v2.tauri.app/distribute/windows-installer/)

验收 CLI 时，在重开的 PowerShell 执行 `(Get-Command onex).Source`，确认它指向本次安装的 `onex.exe`。用 `onex --version` 核对本次发行号，再用 `onex status` 核对 Desktop 登录后的设备。测试租户授权后，在测试目录分别启动下列 Agent，确认终端能输入提示词，工作台能看到运行实例，结束后用量正常回流。

```powershell
onex run claude-code --managed
onex run codex --managed
onex run kimi-code --managed
```

验证标题栏更新时，先在终端保持一个受管 Agent 运行，记录 `onex --version` 和 `onex status` 中的设备 ID。确认更新后，Desktop 应显示新版，工作台仍有原来的运行实例，终端可继续同一会话。退出最后一个 Agent 后，确认 `onex --version` 切换到新版、设备 ID 一致，然后再用命令行启动一次。原地重装后，本安装新增的 PATH 项应只有一条。卸载后确认仅清除了安装器新增的项，卸载前已有的 PATH 项均保留。

Windows x64 的 DeepSeek Harness Desktop 由 OneX 下载并校验原厂制品，随后从 OneX 私有缓存启动原厂 GUI。测试租户的有效合约须授予 DeepSeek 和模型，服务端须缓存并启用符合精确资格的 Windows 发行。验收时记录首次下载进度、原生会话冷恢复、两轮模型回复、回流、租约结算和退出后 `dsh://` 关联恢复。

NSIS 内附原样的 7-Zip 26.06 命令行程序和 DLL，用于解包固定的原厂制品。7-Zip 采用 GNU LGPL 许可。安装目录内的 `onex-tools/7zip/License.txt` 和 `Source.txt` 记录组件许可和源码位置。 [7-Zip 项目](https://www.7-zip.org/) · [7-Zip 26.06 源码](https://github.com/ip7z/7zip/releases/tag/26.06)
