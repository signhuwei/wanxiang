# Tooth 能力包怎样跨 Agent 安装和工作

2026-12-04 核对成员工作分支与原厂公开规范。本次核对区分三个问题：一个宿主能被 OneX 启动和计量吗，它能发现哪种包组件，它能完成洞天的哪项操作？接入新宿主时，这三个答案可以不同。

## 宿主目录与洞天的实际证据

| OneX 受管宿主 | Tooth v1 目录允许的种类 | 洞天或相关原生证据 |
| --- | --- | --- |
| Claude Code CLI | skill、stdio MCP、macOS hook、HTTP 搜索 | 2.1.116 在 Mac 产生私人来源会话。本轮在隔离租户签发 1.0.1 后，原生斜杠命令将洞天技能正文送入模型请求。撤权后的新启动移除了该插件。早期 P13 实验还通过洞天 MCP 派发过复核。 |
| Codex CLI | skill、stdio MCP、HTTP 搜索 | 0.164.0 在 Mac 完成受管委派、用量回传与签收。本轮另用原生插件市场安装标准包，通过 `skills/list` 查到已启用技能，卸载后消失。Ubuntu x64 有独立的真实 Tooth MCP 发现、调用和撤权记录。 |
| Kimi Code CLI | skill、stdio MCP、HTTP 搜索 | 2.3.0 在 Mac 的 1.0.0 对照中未获得洞天技能。显式签发 1.0.1 后，原生 Kimi 发现技能并通过自己的 Skill 工具加载完整正文。撤权后新启动不再收到该技能。 |
| DeepSeek Harness Desktop | skill、stdio MCP | macOS arm64 固定原厂 GUI 已发现并读出洞天技能，从宿主调用独立 stdio MCP。移除后新启动同时撤去两项。Windows 和受管洞天进度需单独验收。[回执](../../tests/e2e/member-work/portability/deepseek-observed.json) |
| WorkBuddy | skill、stdio MCP、macOS hook | 本目录限 macOS arm64。另有原厂 GUI 基础纳管证据。 |
| Codex Desktop | skill、stdio MCP | 本目录限 macOS arm64。CLI 的委派回执不能作为桌面版的回执。 |
| Claude Desktop | skill、stdio MCP、macOS hook | 本目录限 macOS arm64。桌面原生工具发现和洞天操作需要独立回执。 |

三种 CLI 的 Linux 可执行 MCP 限 x64，并需新版 Edge 握手。HTTP 搜索是 OneX Server 执行的计价服务。上轮 Linux ARM64 成员在虚拟机中读写真实文件，Agent 的 WS 事件由测试客户端产生。上轮 Mac 的两个来源会话是在洞天包签发前产生的，只有后续 Codex 委派记录证明任务材料进入了模型输入，模型使用回环上游。[发行目录](../../server/src/tool-targets.json) · [CLI 装配](../../edge/onexd/src/tools.rs) · [委派回执](../../tests/e2e/member-work/native-delegation-observed.json) · [Linux MCP 回执](../../tests/e2e/linux-mcp/observed.json) · [跨系统成员回执](../../tests/e2e/member-work/cave-linux/observed.json)

## rc62 原厂升级验收（2026-12-04）

Edge 构建提交为 `b4638a13c90477ce7b88d4e4d8261d98e8766a1d`。在 macOS arm64 上，Claude Code `2.1.336`、Codex CLI `0.174.0`、Kimi Code `2.9.0` 都从真实原生会话调用了 `cave_progress` 并通过会话内撤权复测。Codex 还完成了单次任务委派、共享摘录隔离、计量和交付签收。这组资格按平台和可执行文件 SHA-256 匹配。Windows 和 Linux 的安装、GUI 与洞天动作需用对应设备分别记录。[进度回执](../../tests/e2e/member-work/portability/progress-observed.json) · [Codex 委派回执](../../tests/e2e/member-work/native-delegation-0.174.0-observed.json)

| 桌面候选 | 原厂包中实际核对的内容 | 启用前仍需验收 |
| --- | --- | --- |
| Claude Desktop `18.35363.0` | macOS 主程序身份为 `com.anthropic.claudefordesktop`，签名团队 `Q6L2SF6YDW`。包内发行清单指定 Code 引擎 `2.1.335`，已核对引擎归档 SHA-256 `b86f1352acdc2fe831f7b57c7d8cf95996dcf2e7dbdde70b618c116fb778c181` 及原厂签名 | 在配置受管策略的 Mac 打开原生 Code 界面，核对会话回流和账本，再登记该引擎资格 |
| Codex Desktop `26.1123.101703`（build `33106`） | 新 Mac 包的内置 app-server 通过双会话、分支、冷恢复和四轮 thread/turn 身份核对 | 从 OneX 启动原厂 GUI，验证同一聊天恢复、真实事件和用量归属 |
| WorkBuddy `5.11.3` | Mac 包通过签名及公证。应用标识从 `com.workbuddy.workbuddy` 变为 `com.tencent.workbuddy.mac`，启动会注册 `workbuddy://` | 使用独立图形用户和厂商测试身份，核对双任务模型限制、回流、结算，Windows x64 单独验收 |
| DeepSeek Harness `0.2.2-rc.5` | 官网默认发布为 RC。Mac 包通过签名及公证，应用标识 `com.deepseek.dsh`，启动会注册 `dsh://` | 使用独立图形用户验证自配模型、原生会话恢复及两轮回流计量，Windows x64 单独验收 |

## rc63 本机桌面验收（2026-12-04）

本轮使用 Apple Silicon Mac、隔离的 OneX 租户、各宿主的原厂窗口和本机回环模型。以下资格用于受管启动、会话回流和计量。洞天工具仍按每个宿主及动作单独登记。

| 宿主和版本 | 本机实测结果 | 本批目录处理 |
| --- | --- | --- |
| Codex Desktop `26.1123.101703` | GUI 和 daemon 都退出后，重开恢复同一设备和原聊天。两轮问答、两笔完整用量共实扣 4 毫橡皮。 | 通过 macOS arm64 精确制品资格。[回执](../../tests/e2e/codex-desktop/observed-26.1123.101703.json) |
| DeepSeek Harness `0.2.2-rc.5` | 可以跳过个人登录。原生窗口重开同一 SID，Server 收到对话与用量，租约实扣与回执一致。 | 通过 macOS arm64 精确制品资格。Windows x64 单独验收。[适配与回执](agents/deepseek-desktop.md) |
| Claude Desktop `18.35363.0` | 搭配官方引擎 `2.1.335`，3P Code 窗口可问答、冷恢复和回流。本机未注册 MDM。 | 保留候选，员工放行前核对设备策略能持续锁定 3P 和原厂设置。[原厂窗口实测](agents/claude-desktop.md#18353630-本机复验) |
| WorkBuddy `5.11.3` | 原厂窗口可到登录页，受管后台因新版取消旧入口而启动失败。 | 保留候选，延用已有资格的发行。[阻塞复现](agents/workbuddy.md) |

## 包作者可共用什么

1. **指导与工具共用一份源。** Agent Plugins 1.0 用根目录 `plugin.json`、`skills/<name>/SKILL.md` 和可选的根 `mcp.json` 表达通用组件。Agent Skills 规定技能的名称、说明和资源目录。只具备技能发现能力的宿主也可以使用指导材料。可调用动作优先采用具名 MCP tool 和 JSON Schema 输入，按实测支持标明传输、协议修订和可用的 tools 操作。读取规则、发现工具、调用业务命令分别验收。[Agent Plugins 1.0](https://agent-plugins.org/specification) · [Agent Skills](https://agentskills.io/specification) · [MCP 工具](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
2. **安装由适配器翻译。** 同一组技能文件和工具接口可以投影为宿主的原生配置。Claude Code 有自己的插件清单，OpenAI 支持根清单及旧布局，Kimi 有自己的插件声明，WorkBuddy 的连接器有独立的运行时和凭据配置，DeepSeek 的原生扩展依托 Harness。生态外的 Gemini CLI 用 `gemini-extension.json`。原厂支持某项功能是适配的起点，还需核对受管发行的版本、平台与行为。[Claude Code](https://code.claude.com/docs/en/plugins/manifest-reference) · [OpenAI](https://developers.openai.com/plugins/build/plugins) · [Kimi](https://moonshotai.github.io/kimi-code/en/customization/plugins.html) · [WorkBuddy](https://open.workbuddy.cn/en/docs/connector) · [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/en/reference/config-catalog) · [Gemini CLI](https://geminicli.com/docs/extensions/reference/)
3. **会话控制单独声明。** MCP 使宿主可以取工具和材料。向指定原生对话追加消息、启动新会话、排队和恢复是不同操作。能读取 stdin 的 Codex 子进程证明了该启动方式；它没有证明其他宿主都支持向正在运行的会话投递。可对提供相应能力的宿主验证 ACP 会话控制，对独立 Agent 服务验证 A2A 消息与任务。原生 hook 的事件时机、能否阻止操作、失败时怎样恢复均按宿主验证。OneX 的访问规约在命令执行时复核。[ACP](https://agentclientprotocol.com/overview/introduction) · [A2A](https://a2a-protocol.org/latest/topics/what-is-a2a/)

洞天的标准插件版本是 1.0.0，只含技能组件。Tooth 的 1.0.0 与 1.0.1 是 OneX 的两份发行登记，装入同一份技能文件。1.0.1 增加 Kimi 目标。原厂 Codex 的标准包安装使用独立的本地市场。Claude、Kimi 的技能测试使用 OneX 测试租户真实签发和受管启动。[标准插件目录](../../server/src/dongtian/plugin/plugin.json) · [Tooth 构建入口](../../server/src/dongtian/tooth.ts) · [三种宿主的复跑入口与回执](../../tests/e2e/member-work/portability/README.md)

正式任务委派由 Server 与 onexd 的 Codex 执行适配器承接。Kimi、Claude 的技能读取回执只证明相应的原生技能动作。面向第三方的标准包导入、包自带业务处理器、远端 MCP 和更多宿主的事件适配仍须分别实现和验收。[委派接口实现](../../server/src/task-delegations.ts)

## DeepSeek、WorkBuddy、OpenCode 和 Hermes

| 原厂宿主 | 把技能和工具交给宿主 | hook、插件与会话控制 | OneX 当前能承诺什么 |
| --- | --- | --- | --- |
| DeepSeek Harness Desktop | 受管适配器准备私有技能目录，并将 stdio MCP 转成原生 client 配置。 | Harness 开发接口有 Cordis 插件与拦截点。OneX 对这个桌面宿主公布 skill、MCP。原生 Desktop、Harness 引擎与单独的 CLI 各自需要版本证据。 | 固定版 Mac GUI 的真实会话目录已列出洞天，原生技能服务读取正文后比对摘要，原生工具服务调用 stdio 取得随机挑战值。生产验收仍需关联成员、设备、工作区和撤权。[GUI 回执](../../tests/e2e/member-work/portability/deepseek-observed.json) · [Harness 配置](https://deepseek-harness.github.io/deepseek-harness/en/reference/config-catalog) · [原生插件 API](https://deepseek-harness.github.io/deepseek-harness/en/reference/cookbook/extension-cookbook) |
| WorkBuddy Desktop | OneX macOS arm64 适配器可装配技能、stdio MCP 和 PostToolUse。 | 厂商插件可包含 Skill、MCP、Hook 等，宿主版本和生命周期影响加载。OneX 目录中没有通用 WorkBuddy 原生插件发行种类。 | 既有资格为 5.3.8。本机 5.3.3 安装未通过严格签名校验，其内置引擎在空配置和技能配置下均只完成 ACP 初始化，新会话请求超时。此项没有取得技能发现回执。[原厂桌面插件](https://www.workbuddy.cn/docs/workbuddy/Plugins) · [OneX 宿主目录](../../server/src/tool-targets.json) |
| OpenCode 1.19.6 | macOS arm64 的原厂 CLI 从隔离目录发现同一技能，原生 skill 工具读出正文，并通过 stdio MCP 实际调用 `identify(nonce)`。 | 在装有原厂对应版本插件 SDK 的环境中，JS 插件实际收到了读技能和调用 MCP 各自的 before/after。用原生 SID 续接后能读回工具结果。 | 被测版本加载技能还依赖 ripgrep。OneX 尚未登记该受管宿主。[原生回执](../../tests/e2e/member-work/portability/opencode-observed.json) · [技能](https://opencode.ai/v1/docs/skills/) · [MCP](https://opencode.ai/v1/docs/mcp-servers/) · [插件](https://opencode.ai/v1/docs/plugins/) |
| NousResearch Hermes Agent 0.11.0 | 原厂客户端在私有 profile 的 skills 目录加载相同正文，通过自己的 MCP 工具注册表实际调用同一 `identify(nonce)`。 | 该版原生插件列表未识别整个标准包。拆出技能并登记 `mcp_servers` 后可用。另装 `plugin.yaml` 声明的 Python 插件后，工具分发器实际触发了一次 `post_tool_call`。厂商新文档另列 Agent Plugins 1.0 支持子集。 | 已证原生组件可用及新进程移除效果。OneX 尚未登记该受管宿主。更换 Hermes 版本后可重新验证整包直装。[原生回执](../../tests/e2e/member-work/portability/hermes-observed.json) · [官方插件规范](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins) |

洞天当前在 `plugin.json` 的 `extensions["com.onec-ai.onex"].release` 声明 Tooth 发行版本、组件种类、适用宿主和交付方式。构建入口读取这段描述生成登记请求。签发后，Edge 依照设备收到的发行清单装配。支持标准插件的其他客户端仍可独立发现技能。OpenCode 与 Hermes 的隔离试验读取同一份 `mcp.json`，将其中的服务名、stdio、Python 运行时、参数和包根转换成各自的配置，实际调用的探针源文件摘要相同。这个只读探针独立于洞天正式发行。[共享 MCP 描述](../../tests/e2e/member-work/portability/mcp.json) · [桌面端本机核查回执](../../tests/e2e/member-work/portability/desktop-observed.json)

OpenCode 和 Hermes 的正式纳管还需要 onexd 宿主适配器。次序是核对原厂发行及运行依赖，创建本次启动的私有配置，按租户、设备、成员和宿主的能力选择组件，再由宿主原生注册。一次真实调用应能核对授权、结果、会话回流与产生的用量。撤权后检查下载、新启动和存活进程后续业务写入。追加到已有会话还须核对目标设备、原生 SID、会话所有者及“实际进入对话”的回执。一个宿主通过其中一项即可展示该项能力。

后续设计把“能否装配”与“是否获准”分开。包作者声明某个动作需要技能发现、本地或远端 MCP、哪种时机的 hook、是否要追加到原会话。宿主适配器申报原厂版本与平台分别通过了什么，Edge 据此生成安装和启动计划。再与发行目标、租户签发及成员授权取交集。这样新增一个实现相同 MCP 的 Agent 可以复用工具本体，新增一个原生 hook 通常只需为该宿主写事件转换。Tooth v1 的既有 `agents` 仍是已签发范围，新宿主的准入不会改写旧授权。

例如，一个新的“问洞天进度”工具可以让包在 `mcp.json` 声明服务名和 stdio 入口，定义带洞天 ID 的查询及返回修订。宿主适配器负责将同一入口写入各自的私有配置，灵通在调用时向 OneX 核对当前读者身份。需要在原会话里提醒时，另查这台设备、这个宿主版本的投递与回执能力。无法注入原会话时，可把提醒送到该成员获准的洞天收件箱，由 Agent 下一次主动查询。这是下一轮业务验收，当前的 `identify` 探针仅验证工具通路。

## 下一版清单的安装、部署与运行要求（提案）

| 包作者描述 | OneX 怎样解释 | 洞天例子 |
| --- | --- | --- |
| 业务动作、输入输出、所需权限，哪些组件是该动作必需或可选 | 按具体动作公布可用性和缺项。网页、MCP 和获准的命令行入口复用后端身份、权限、幂等、用量和回执。 | 只装 skill 可读工作规则；启用查询工具后可在 Agent 内问进展；向原会话发消息另需目标宿主支持对应操作。 |
| 本地工具的制品来源、固定版本、摘要、OS/架构、运行时及版本、入口、参数、工作目录、配置和秘密引用 | onexd 选择获准变体，在隔离的受管启动目录校验和装配。复用 MCP Registry `server.json` 的包/远端描述，评估 MCPB 的自包含制品。凭据按当前成员、设备和调用注入。 | 同一个“读进度”工具可提供 macOS arm64 与 Linux x64 的 stdio 可执行文件，业务输入和回执一致。 |
| 托管工具的传输、服务地址、认证方式、协议修订和部署责任方 | 本地 stdio 与远端 Streamable HTTP 分别协商、验权、探测。远端形态须验证断线、调用重放、凭据失效和租户隔离。 | 只有远端连接能力的宿主可选择已授权的 HTTP 变体；缺少可用变体时保留人工查看入口。 |
| 注册、启用、升级、重启、停用、卸载，以及 hook、视图和事件订阅的宿主条件 | 解释器生成该宿主的配置。按设备记录版本、摘要、启用结果和失败原因，区分已下载、已安装、宿主已发现、实际调用成功。保留同名旧版签发与历史读取语义。 | 更换灵通技能版本只影响被激活的新启动。撤权后已有会话可能仍列出旧工具，新业务调用须被拒绝。 |

MCP 的协议修订、传输和授权分别记录。工具发现成功后须做一次带输入的调用，并核验返回值与来源身份。支持某个版本的 stdio 无从证明远端传输、另一修订或全部 MCP 能力也可用。[MCP 传输](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) · [协议版本](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [MCP Registry 包描述](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/generic-server-json.md) · [MCPB](https://blog.modelcontextprotocol.io/posts/2025-11-20-adopting-mcpb/)

## 并行验收

洞天 1.1.0 的进度查询已接入正式成员数据。Edge 在受管启动时核对宿主发行的系统、架构、版本与摘要，使用同一份 Tooth 工具描述装配本机 stdio MCP。每次调用由 Server 核对当期签发、会话归属和洞天工作空间绑定，返回配置修订及本人参与的任务状态计数。Desktop 的“工作”和 `onex cave status` 可按宿主查看已配置的动作。“已配置”表示下次受管启动会装配，实际请求还要取得上述业务授权。[HTTP 接口](../../contracts/http-api.md) · [原厂宿主资格记录](../../server/src/lntn/host-qualifications.json)

- **三个 CLI**使用同一份技能原文和同一项只读 MCP 业务操作。逐个验证平台签发、受管安装、原生发现、查询同一洞天的预期修订、撤权后的新调用与重新启动。对可执行任务的宿主另验结果、用量和签收。记录 Agent 版本、系统、制品摘要、调用及回执。
- **四个桌面宿主**各从已取得资格的原厂 GUI 版本进入，分别验证技能发现、工具调用与权限提示。只有明确支持 hook 的组合才测 hook，Windows 单列。对只支持读取或手动进入的端，按已通过的动作展示。
- **增加一个生态外对照**，例如 Gemini CLI 或 VS Code。用同一标准目录和同一工具接口做发现与调用，记录是否只需增加原生配置适配。随后用第二个独立包测试同一版 OneX 宿主能否安装、升级和卸载它。外部宿主互操作和 OneX 的计量、回流、签发各自留证。
