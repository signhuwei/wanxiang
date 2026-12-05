# 洞天技能在原生 Agent 中的验收

## 灵通 1.1.0 原生会话定向查看草稿

2026-12-05 在 macOS arm64 使用本次开发版 onexd、官方 Codex CLI 0.164.0（SHA-256 `d8990e3ee7acfbc26f91265b12a1a83f0fee40d0e0f8f1f40a37d4ec21f499cf`）和本机回环模型。隔离租户发布并签发 `lntn@1.1.0`（SHA-256 `a099fa00abca68d42fe9d2aadc42e6e194524fa00a4ceaa5a08693366ce6f414`）。宿主的第一段原生会话登记项目目录，成员绑定洞天并邀请收件人。第二段会话开始后，测试驱动通过成员 Web API 创建草稿，将查看权限授予第二段会话的真实 SID。原生 MCP 调用 `mcp__onex_lntn__lntn_draft_inspect`，读到与成员草稿一致的正文、收件人、修订及只读动作。原生会话运行中撤销签发，第二次调用返回拒绝。草稿保持未提交。

在 macOS arm64 配置构建的 `ONEX_POC_DAEMON` 和原厂 `ONEX_POC_CODEX`，在仓库根目录运行以下命令。回环模型按固定脚本调用工具，本次验收覆盖单机受管适配及正式服务端授权链路。

```sh
bun --no-env-file tests/e2e/member-work/portability/progress.ts codex --draft-inspect
```

## 灵通 1.0.0 原生进度与撤权

2026-12-05 在 Apple Silicon Mac 使用此分支构建的 `onexd`、官方 Codex CLI 0.164.0 和本机回环模型，在隔离租户中通过 Tooth 正式接口发布并签发 `lntn@1.0.0`。测试以 APFS clone 预置原厂 CLI 的下载缓存，Edge 启动时复核其摘要。灵通制品从设备授权的下载端点装配。第一个原生会话登记项目目录，测试成员将其绑定到洞天。第二个原生会话调用 `mcp__onex_dongtian__cave_progress` 返回预期修订 2 和本人任务计数。撤回签发后，同一会话的下一次调用被拒。宿主使用已有 MCP 服务名，以兼容既有工具调用。

| 项目 | 本次记录 |
| --- | --- |
| 灵通发行 SHA-256 | `82fca04cfd4e127a30aff928a361abf3e512e3d38bbd67ea12f5b1b2b8eb75f7` |
| Codex CLI SHA-256 | `d8990e3ee7acfbc26f91265b12a1a83f0fee40d0e0f8f1f40a37d4ec21f499cf` |
| 执行范围 | 单机真实原生 CLI、开发版 daemon、隔离 Server、回环模型；使用当前工作目录的精确绑定 |

在 macOS arm64 配置本次源码构建的 `ONEX_POC_DAEMON` 和上述原厂可执行文件 `ONEX_POC_CODEX`，在仓库根目录执行以下命令。成功时输出发行版本、双方摘要、原生工具名、洞天修订以及撤权结果。

```sh
bun --no-env-file tests/e2e/member-work/portability/progress.ts codex --lntn
```

## 1.1.0 受管原生会话中的洞天进度查询

在 Apple Silicon Mac 配置 `ONEX_POC_DAEMON` 和对应的原厂可执行文件 `ONEX_POC_CLAUDE`、`ONEX_POC_CODEX` 或 `ONEX_POC_KIMI`。在仓库根目录执行 `bun --no-env-file tests/e2e/member-work/portability/progress.ts <agent>`，参数可选 `claude-code`、`codex`、`kimi-code`。

每次运行单独创建测试租户并发布、签发同一份 Tooth。第一个原生会话登记本机目录，成员从正式 API 将目录绑定到评审洞天。第二个会话原生调用 `cave_progress`，回环上游收到工具返回的洞天标识、修订和本人任务计数。在同一会话两次调用之间撤销签发，第二次调用返回拒绝。无交互测试为 Claude 和 Codex 显式批准这一只读工具。已验原厂发行的 SHA-256 及各自回执见[进度验收结果](progress-observed.json)。

2026-12-04 已用本地候选 onexd 对 macOS arm64 的 Claude Code 2.1.336、Codex 0.174.0 和 Kimi Code 2.9.0 分别复跑上述流程。候选构建在 rc61 源码基线 `1a69000` 上编入了这三份原厂可执行文件的精确摘要，三者都收到绑定工作空间的修订 2，撤权后下一次原生调用均被拒。对照运行中，含原 rc61 资格表的 onexd 启动 Kimi 2.9.0 完成了原生问答，宿主提供给模型的工具列表缺少 `cave_progress`。设备须升级至含新资格表的 Edge 才能为这些版本启用进度查询。

同批还用真实 Codex 0.174.0 复跑了绑定目录委派。回环上游记录一次请求，另一成员读取原会话返回 404，账本记录 2 毫橡皮并完成 v1 签收。记录包含测试 daemon、CLI、宿主摘要及原生会话标识。[委派验收回执](../native-delegation-0.174.0-observed.json)

## Codex CLI 标准插件安装

从仓库根目录运行 `ONEX_POC_CODEX=/absolute/path/to/codex python3 tests/e2e/member-work/portability/codex-plugin.py`。脚本在独立用户目录中创建本地市场，用原生 CLI 安装标准插件 1.0.0，经 app-server 查技能名称和启用状态，卸载后重新查询。该用例覆盖独立插件消费，无需 OneX 租户或模型。[Codex 结果及官方 schema 校验](codex-plugin-observed.json)

## Claude Code 受管技能

在 Apple Silicon Mac 设置 `ONEX_POC_DAEMON` 和 `ONEX_POC_CLAUDE` 为各自可执行文件的绝对路径，运行 `bun --no-env-file tests/e2e/member-work/portability/claude-skill.ts`。测试为隔离成员签发 Tooth 1.0.1，使用 Claude 的原生斜杠命令，直接在回环上游确认技能正文。撤权后再次启动，核对插件已从启动参数移除、普通请求成功且无技能正文。[Claude 结果](claude-skill-observed.json)

## Kimi Code 受管技能

在 Apple Silicon Mac 上准备本次构建的 `onexd` 及 Kimi Code 2.3.0 的 `darwin-arm64` 原厂可执行文件。验收脚本对照厂商清单核验 SHA-256，然后在临时目录启动独立 Server、Edge、受管 Kimi 和回环模型服务。它在测试租户内分别发布两版洞天 Tooth，使用普通测试成员运行 Kimi。[厂商制品摘要](https://code.kimi.com/kimi-code/binaries/2.3.0/manifest.json) · [Kimi Code Agent Skills](https://moonshotai.github.io/kimi-code/en/customization/skills)

```sh
ONEX_POC_DAEMON=/absolute/path/to/onexd \
ONEX_POC_KIMI=/absolute/path/to/kimi-code-darwin-arm64 \
bun --no-env-file tests/e2e/member-work/portability/kimi.ts
```

1. 签发洞天 1.0.0。Kimi 正常发起一次推理，技能列表中没有洞天。
2. 仅签发 1.0.1。Edge 已接收新策略，并向下一次受管启动安装与发行制品逐字节一致的 `SKILL.md` 和 `templates.json`。首次推理呈现原厂发现的技能列表与工具 schema。回环模型请求调用该版本 Kimi 的内建 `Skill` 工具。第二次推理在上游观察到 Kimi 提供的完整洞天 skill 正文。
3. 撤回签发。Edge 确认新修订后，新受管会话的目录和技能列表均无该包，推理仍然成功。成员网页使用的 `GET /v1/caves` 同时撤去 `create` 动作。

这组证据覆盖 Kimi 2.3.0 的 macOS ARM64 skill 下发、发现和读取。模板文件核对到安装字节。Kimi 侧的委派、MCP 调用、原生插件安装以及其他平台仍需分别验收。[实测回执](observed.json)

## OpenCode、Hermes 与两款桌面宿主

OpenCode 和 Hermes 的试验从相同的 [MCP 声明](mcp.json) 和 [只读工具](../../linux-mcp/probe.py) 生成各自的临时宿主配置。再装入同一份洞天技能和独立观察插件，核对原厂工具返回、hook 和移除效果。OpenCode 使用回环模型，Hermes 直接调用宿主工具分发器。两条链均在 OneX 正式纳管之外。[OpenCode 脚本](opencode.ts) · [OpenCode 回执](opencode-observed.json) · [Hermes 脚本](hermes.py) · [Hermes 回执](hermes-observed.json)

早期 WorkBuddy 5.3.3 与 DeepSeek 适配器检查见[桌面回执](desktop-observed.json)。后续在本机 Edge 缓存找到 WorkBuddy 5.3.8 与 Claude Desktop 6.28899.6，均通过 macOS 严格签名校验。Claude 的 DMG 和引擎 2.1.330 符合固定摘要。两者的原厂 GUI 仍待验证洞天技能和业务工具。Codex Desktop 的本机版本为 26.1123.92249，目标版本为 26.1117.41037。

## DeepSeek Harness Desktop 的技能和 stdio MCP

在 Apple Silicon Mac 运行以下命令。脚本只读挂载固定版 DMG，校验完整摘要、原厂签名和签名团队，在临时用户目录启动原厂窗口。Cordis 观察插件为真实工作区创建会话，从原厂目录发现洞天，按该会话的默认预设读取完整技能正文，再经原生工具服务调用只读 stdio MCP。移除两个组件后重新启动，使用同一个临时用户目录核查两项都已消失。

```sh
ONEX_DEEPSEEK_QA_DMG=/absolute/path/to/deepseek-0.2.1-rc.3.dmg \
python3 tests/e2e/member-work/portability/deepseek.py
```

这一实验使用与 OpenCode 和 Hermes 相同的独立 Python 探针。后续生产验收需从成员的受管 GUI 会话通过正式洞天进度 MCP 取得绑定工作区的修订，并在撤权后验证存活进程的新请求被拒绝。[原厂 GUI 回执](deepseek-observed.json) · [Harness 技能服务](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/skills) · [Harness 工具服务](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/tools)
