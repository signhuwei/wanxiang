# Edge ↔ Server WebSocket 协议 v0

模式化合约的 `hello` 协商、完整策略快照和 `config_applied` 见[能力合约 v2](capability-policy-v2.md#3-edge-设备协议)。

## 连接

- 地址：`wss://<server>/v1/edge/ws`。请求头 `Authorization: Bearer <device_token>`，`OneX-Edge-Version: <semver>`，`OneX-Protocol: 0`。
- `device_token` 在 Desktop 登录后由 `POST /v1/devices` 签发，存系统钥匙串。与用户会话令牌分开，有效期 30 天，滑动续期。
- 使用同一账号恢复原设备时，Edge 通过[设备恢复接口](http-api.md)更换设备令牌。旧令牌的连接以关闭码 1008 `device unavailable` 结束。新连接沿用设备 ID 和已确认的回流序号。
- 一台设备同时只能有一条连接。新连接建立后，Server 关闭旧连接（关闭码 4001 `replaced`）。
- 每条消息是一个 JSON 文本帧：`{"type": "...", "id": "<msg_id>", ...}`。需要应答的消息由对方回 `{"type": "ack", "re": "<msg_id>", "ok": true}` 或带 `error`（见 errors.md）。

## 握手

Edge 连上后第一条发 `hello`：

```json
{"type":"hello","id":"m1","edge_version":"0.1.0","os":"darwin","arch":"arm64",
 "config_revision":12,"lease_id":"lse_...","outbox_last_seq":4810}
```

Server 回 `welcome`：

```json
{"type":"welcome","re":"m1","device_id":"dev_...","user_id":"usr_...","tenant_id":"ten_...",
 "server_time":"2026-11-19T08:00:00Z","ack_seq":4790,"heartbeat_ms":15000}
```

`ack_seq` 是 Server 已持久化的最大回流序号，Edge 从 `ack_seq + 1` 开始补传。

## 心跳

双方每 `heartbeat_ms` 发 `{"type":"ping","id":"..."}`，对方回 `{"type":"pong","re":"<ping 的 id>"}`。应答类消息（`welcome`、`pong`、`ack`、`events_ack`）用 `re` 关联请求，不必带自己的 `id`。连续 3 次没有回应就断开重连。Edge 重连用指数退避：1 s 起，上限 30 s，加 ±20% 随机抖动。

## Server → Edge

v0.15 的 `config` 可携带平台合约和租户配置修订，字段和兼容规则见[能力合约接口](capability-contract.md#edge-下发)。

| type | 字段 | 作用 |
| --- | --- | --- |
| `config` | `revision`、`routes[]`、`agents[]`、`rates[]` | 全量配置。Edge 原子替换，回 ack；revision 不大于当前值时忽略。route 字段：`model`（精确名、`前缀*` 或 `*`，按精确、最长前缀、`*` 的顺序匹配）、`model_id`（对应 rates）、`provider_id`、`protocol`、`base_url`、`upstream_model?`、`auth`（`x_api_key` 或 `bearer`）、`proxy?`（见下方“网络代理”） |
| `secret` | `provider_id`、`ciphertext`、`nonce`、`key_id` | 加密的上游密钥，只在内存解密。算法见下方“密钥下发” |
| `lease` | `lease_id`、`expires_at`、`budget_milli`、`seq` | 额度租约。Edge 在 `expires_at` 前或已用 80% 时发 `lease_renew` |
| `cutoff` | `reason`（`balance`、`quota`、`disabled`、`contract`）、`settled_lease_id?` | 立即断流：拒绝新请求，中断进行中的流。带 `settled_lease_id` 表示该租约已在本次续租中结清（v0.13） |
| `diag` | `diag_id`、`kind`（`logs`、`status`）、`upload_url` | `logs` 将白名单日志打包，经当前控制连接同源的 `/v1/diag/:id/upload` 上传，使用该连接的设备令牌。`status` 直接回 `diag_result` |
| `agent_cmd` | `agent`、`action`（`stop`） | 管理指令 |

`routes[].input_capabilities` 可含 `modalities: ["text", "image"]` 和可选 `valid_until`（UTC 时间）。Edge 将缺失或已过期的字段按仅支持文本处理。Server 只对经审核且有有效图片输入证据的 `openai_chat` 和 `anthropic` 路由下发该字段。普通 Provider 路由还须匹配当前活动池中的默认账户、端点、协议、认证方式和原始型号。

有已审核模型身份的 `routes[]` 可带 `maker_id`，取自签约型号当前的身份修订。该字段用于展示模型厂牌，独立于上游 Provider 和协议。旧客户端可忽略此字段。

普通 `config` 可带 `model_limits`，按本帧实际下发的 `model_id` 提供签约型号的 `context_window` 及已登记的 `max_output_tokens`，单位均为 Token。受管 DeepSeek 在启动时按型号读取这些值，输出上限还受显式签发的 `policy.runtime["model.max_output_tokens"]` 约束。字段缺失时才使用客户端默认值。模型参数和额度租约独立处理。

### 成员任务委派的会话与回流

常规配置与路由池配置在生效策略内通过可选的 `lntn_granted: true` 下发当前成员的灵通签发。只有已应用匹配身份的策略、本机用户初始化了 `.lntn` 且策略可用时，onexd 报告 `lntn_enabled`。灵通入口可供无合格 Agent 的成员使用。 灵通 `lntn@1.2.0` 支持三个 CLI 和四个桌面宿主。设备在 `hello` 声明 `tooth_v1` 和 `lntn_desktop_skill_v1` 后，Server 按平台、已获配的 Agent 及 `desktop_tool_targets` 交集下发桌面技能。旧 Edge 沿用三个 CLI。模型池只接收其已投影宿主的灵通技能。原生进度、草稿工具和委派仍按具体宿主发行核定。

onexd 的本机 `status` 应答可以在 `managed_agents[]` 中返回 `cave_capabilities`。设备使用当前身份、已应用的 Tooth 工具清单，以及当前 OS、架构选中的受管宿主发行生成此字段。缺少签发、策略待应用或本机没有合格宿主时省略该字段。Desktop 与 CLI 共用五个动作。

| 字段 | 动作与状态含义 |
| --- | --- |
| `read_rules` | `configured` 表示本次策略为普通受管启动配置了第一方洞天技能。1.0.0 允许 Claude Code、Codex，1.0.1 增加 Kimi Code。 |
| `call_tools` | `configured` 表示 1.1.0 的洞天进度 MCP 已为该普通启动配置。onexd 核对宿主平台、架构、版本和原厂可执行制品摘要。每次读取须有符合成员和工作空间范围的授权。 |
| `start_task` | `supported` 表示此宿主版本与平台在原生新会话上已完成受管委派验收。本轮已有 macOS arm64 的 Codex 0.164.0 回执。启动时仍须验证任务、设备、工作目录、模型和预算。 |
| `resume_session`、`append_session` | 分别表示 OneX 恢复指定原生会话，以及向指定活动会话追加输入的能力。 |

`unavailable` 表示当前组合缺少相应组件或受管操作的资格。配置状态适用于选中的发行和下一次普通启动。原生发现与调用结果在对应入口另行验证。旧版客户端可忽略该字段。

洞天任务通过同一条 CLI 命令启动。onexd 将规范启动目录的摘要附在设备绑定请求中，Server 在匹配洞天、执行成员、设备及已登记目录后返回模板规则和显式共享的摘录。支持私有标准输入的 CLI 在本机启动请求中声明 `private_stdin`，通过子进程 stdin 交给 Codex。规则、任务和成员资料各有独立字段。命令行参数、启动文件和绑定请求均不含摘录正文。旧 CLI 与旧 Edge 可以继续执行独立任务。洞天任务缺少可验证的目录或私有输入支持时拒绝启动。

成员用 `onex run codex --delegation <dlg_id>` 从当前工作目录启动签约 Codex CLI。onexd 在设备的私有配置中创建新会话，向 Server 绑定设备、执行成员和任务，将本次任务的标题与说明放入原生首轮输入。委派需要有原生轮次身份的发行版。收到的 `x-codex-turn-metadata` 必须与本次工作目录及配置中的真实 Codex 记录一致，Server 把首个原生会话固定到该委派。

每次模型请求都经设备 HTTP 授权预留。上界取已签约上下文容量乘输入、缓存读写的最高单价，再加实际发往上游的输出 Token 上限乘输出单价。新请求使用独立请求号，委派只发送到一次选定的渠道。已知尚未发出的预留可以带原随机数撤回。已发出请求继续通过下表的 `usage` 帧回流，完整、身份相符的记录按实耗结清。回执和撤回都失联，或实耗尚不完整时，保留预留金额待核对。

原生进程成功退出后，onexd 读取其 `--output-last-message` 文件，用设备身份提交终答并核验 Server 返回的 SHA-256。终答最多 16,384 个 UTF-16 单元。收到正确确认后删除本地待传文件，回执丢失时可用原命令重传。如果 daemon 在记录原生进程成功退出前重启，原始输出保留在设备目录 `task-results/<session_id>/<launch_id>` 供人工核对，此时无法自动确认完整终答。被停止或撤权的委派无法追加支出或提交新的结果。执行成员在「我的工作」中复核终答，决定是否提交交付。设备 HTTP 字段见[成员任务接口](http-api.md)。

## Edge → Server

| type | 字段 | 作用 |
| --- | --- | --- |
| `events` | `batch[]`：`{seq, session_id, kind, at, payload}` | 会话事件回流。`seq` 每台设备单调递增、无空洞。Server 持久化后回 `events_ack{ack_seq}` |
| `usage` | `batch[]`：`{seq, request_id, session_id, lease_id, provider_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_milli, at, status, complete}` | 用量计量。与 events 共用 seq 空间。`status`：`ok`、`upstream_<HTTP 状态码>`、`upstream_error`、`client_cancelled`，以及 Edge 主动断流的 `lease_exhausted`、`lease_expired`、`cutoff`。条目带 `model_id`。`complete=false` 表示流中断、用量不全，cost 按已收到的部分计算，Server 记为待结算，不当作零 |
| `lease_renew` | `lease_id`、`used_milli`、`op_id` | 续租。`used_milli` 是该租约从签发起累计的绝对值（不是增量），Server 据此在租约上限内幂等扣款。签发新租约或回 `cutoff` |
| `diag_result` | `diag_id`、`ok`、`detail` | detail 可省略、为 null 或为序列化后最多 4096 个 UTF-8 字节的 JSON 对象。格式无效时回 invalid 并保留待处理状态；持久化时仅保留诊断字段白名单 |
| `lease_request` | `op_id` | 没有租约时申请新租约（v0.13）。Server 按签发规则回 `lease` 或 `cutoff`，不缓存结果，同一 `op_id` 可重发 |
| `agent_state` | `agent`、`session_id`、`state`（`started`、`exited`、`crashed`）、`exit_code` | Agent 生命周期 |

### 会话事件 kind

| kind | payload |
| --- | --- |
| `session_start` | `agent`、`agent_version`、`cwd_hash`、`model`、可选 `workspace` |
| `session_resume` | 可选 `workspace`，兼容 `{}`。已结束的原生会话出现新的实际活动，从原会话续接 |
| `user_message` | `content`（本轮新增的用户输入，不含重发的历史上下文） |
| `assistant_message` | `content`、`model`、`stop_reason` |
| `system_message` | `content`。Agent 原生记录明确标为用户可见的系统提示，不计用户轮次 |
| `tool_call` | `tool_call_id`、`tool`、`input` |
| `tool_result` | `tool_call_id`、`output`（超过 64 KB 截断，标 `truncated`） |
| `session_end` | `reason` |
| `gap` | `reason`、`offset`：采集缺口 |
| `compact` | `summary`：上下文压缩产生的摘要，不是用户输入，也不是模型回答 |

启动和恢复事件的可选字段 `workspace` 有以下含义。

- 对象 `{"root_hash":"<64 位小写 SHA-256>","name":"项目"}` 表示经过核验的启动目录或原生会话工作根目录。Edge 解析目录别名与符号链接，在 Unix 对规范路径的原始字节取摘要，macOS 使用打开目录在卷上的实际拼写，Windows 对去掉扩展路径前缀的规范路径 UTF-8 文本取摘要。`name` 只取可显示的目录末段，可以省略。默认只上传这一摘要和可选名称。
- 找到本地灵通绑定时，Edge 还可在同一对象内报告 `work_id`（现有洞天 ID）和 `work_root_hash`（包含该 `.lntn` 的规范目录的 SHA-256）。从项目的子目录启动时，`root_hash` 仍是实际工作目录的摘要；两端接入同一洞天时可使用相同的 `work_id`。这两项是归属提示，Server 须核对签发、成员、设备与登记的洞天目录绑定。Server 优先采用标记所在目录的有效绑定。如果父目录未在该洞天登记，允许采用同设备、同成员、同洞天下实际启动目录 `root_hash` 的精确规范路径绑定。两种归属都要求成员资格和目录绑定在事件发生时已生效。读取仍受原会话权限和保留期限约束。本地标记缺失、未绑定或无效时，Edge 省略这两项，继续回流普通个人会话。
- 显式 `null` 表示来源不足或目录由 OneX 托管，例如桌面默认工作目录、私有配置内的临时任务。Server 尊重这个值，即使同一事件带有 `cwd_hash`，也不从该哈希推导归属。
- 字段缺失兼容旧 Edge 和已排队的事件。`cwd_hash` 继续沿用各采集器原有的输入与哈希算法。重传沿用原序号、时间、会话 ID 和已入队的 payload。
- Server 在认证的租户、成员和设备范围内固定会话的第一次可靠归属。恢复可用已核验的原始工作目录补充归属。工具执行目录、子 Agent、后续消息和缺少来源的历史记录都不能覆盖它。缺少可靠依据的会话显示为“未关联”。

本地命令 `onex lntn init` 在操作系统当前用户的主目录建立 `.lntn`。已有服务端洞天和位置绑定后，可在所选目录运行 `onex lntn bind <cav_id> [目录]`，写入 `.lntn/binding.json`，内容为 `{"version":1,"cave_id":"<cav_id>"}`。重复指定同一绑定可重试，发生不同绑定冲突时返回错误。此命令只写本地声明。运行 `onex lntn status [目录]` 可查看主目录是否初始化及本地选中的位置。查找从规范化的实际目录向上直到最近的 `.lntn`；用户主目录内的工作目录最多查到主目录，其他位置最多查到该文件系统路径的根。空标记屏蔽上层绑定，格式有误时本地状态显示错误。主目录的空标记只表示初始化；在主目录显式绑定后才有默认洞天。

所有会话事件的 payload 另带原始行的 `uuid`、`parentUuid`，以及 `sidechain`（布尔）和 `agent_id`（子 Agent 的标识，主会话为 null）。图片只回元数据 `{type:"image", media_type, bytes}`，不回原图（S1）。

共工使用同一组 `work_id,work_root_hash,root_hash`。命中小洞天或孙级洞天时只报告最近标记的 ID，服务端从注册关系读取上级。由已核验洞天覆盖的普通子目录启动新会话时，已建立层级或已启用共工的洞天可以成为会话首次归档的工作区，事件中仍保留真实启动目录摘要。已有归档和手动归档继续生效。设备端共工启动与目录登记走 [HTTP 接口](http-api.md#共工启动与小洞天)。

会话事件来自 Agent 自己写的会话记录（Claude Code 是 `$CLAUDE_CONFIG_DIR/projects/<项目>/<session-id>.jsonl`），按字节偏移增量读取；不从模型请求里拼接对话。router 只负责用量、时延和错误。两者通过 `session_id` 关联。见 `docs/specs/agents/claude-code.md` 第 5 节（v0.4）。

- `at` 使用原生时间。原生记录没有有效时间或事件由 Edge 生成时，使用 Edge 记录事件的 UTC 时间。旧版本已排队、缺少 `at` 的待传记录在升级时补时间，原有序号和游标保持不变。
- 事件带 `source_offset`（在会话文件中的字节偏移），读取游标、事件和 outbox 在一个本地事务里提交。
- 读到坏行、未知类型、文件被替换或截短时，发一条 `kind: "gap"` 事件，payload 为 `{reason, offset}`，不能把缺口显示为完整。
- 一个 `session_id` 只属于第一次上报它的那台设备。其他设备用同一个 `session_id` 上报，Server 拒绝整批（`conflict`）并记日志，不记正文。员工换电脑后 resume 会产生新的会话。
- 原厂配置与会话文件保存在设备目录，受管发行制品按 SHA-256 独立缓存。升级 Edge 或受管发行时继续使用已验证的原设备目录。换账号后由该账号的设备目录提供会话、游标和待回传事件。
- WorkBuddy 和 DeepSeek 的留存从最后一次确认的结束时间起算。应用退出时，Edge 先补传可见记录，再结束本次实际使用的会话。Edge 本身异常退出后，重新打开受管应用时补记此前未关闭的会话。扫描旧记录不会重开会话。
- 续聊仍使用原 `session_id`。Edge 先排入 `session_resume`，再排入本次新的可见记录。Server 按设备序号忽略落在恢复之前的迟到结束事件。正文已到期的会话恢复后，只接收从恢复事件开始、原生时间晚于上次结束的可见记录。旧正文和分享不会回填，原用量和审计保留。
- thinking 内容、签名和凭据不回流。会话文件中的 `api-request`、`api-request-blob` 行含完整模型请求，也不回流。

## 密钥下发（v0.7）

- 设备注册时提交 32 字节 X25519 公钥（标准 base64）。没有公钥的设备不下发 secret。
- 每条 `secret` 由 Server 新生成一对临时 X25519 密钥。`key_id` 是临时公钥（32 字节，标准 base64）。
- 共享密钥经 HKDF-SHA256 派生：不加 salt，info 为 UTF-8 的 `onex-edge-secret-v1`，输出 32 字节。
- 用 XChaCha20-Poly1305 加密，`nonce` 为 24 字节；AAD 为 UTF-8 的 `provider_id`；`ciphertext` 是密文后接 16 字节 tag。所有二进制字段都用标准 base64。
- 只下发当前合约允许的模型所用的 Provider。

## 确认与保留

- `events_ack{ack_seq}` 是累计确认：seq ≤ ack_seq 的全部 events 和 usage 都已持久化。它是应答类消息，可带 `re`，不要求。
- Edge 收到确认后不立即删除，保留已确认条目 72 小时（且总量不超过 200 MB，超出时先删最旧的）。
- 如果 `welcome.ack_seq` 小于本地已确认的最大 seq，说明 Server 丢了数据。Edge 从 `ack_seq + 1` 重传仍保留的条目，并发一条 `diag_result`（`diag_id` 为 `"ack_regression"`），带本地已确认的 seq 和能重传的范围，同时写警告日志。

## OpenAI Chat 路由（v0.10）

- `protocol: "openai_chat"` 的路由由 Edge 把 Anthropic Messages 转成 OpenAI Chat。`base_url` 以 `/v1` 结尾时直接接 `/chat/completions`，否则先补 `/v1`。
- Qwen3.5 及之后的 Qwen3.x OpenAI Chat 上游按实际发送的模型名识别。Edge 将非空 `system` 文本按原顺序合并为一条开头消息，并保留其他角色的相对顺序。其他 Chat 上游沿用各自已有的消息顺序兼容规则。
- 用量按 OpenAI 口径：`prompt_tokens` 包含缓存，`input_tokens = prompt_tokens − cached_tokens − cache_write_tokens`；`reasoning_tokens` 是 `completion_tokens` 的子集，只作明细，不重复计费。
- Provider 以后可以声明 `usage_semantics` 覆盖口径，S1 不实现。

## 网络代理

Edge 连 Server 和上游时，默认使用环境变量中的代理设置（`HTTPS_PROXY`、`NO_PROXY`）。访问 `127.0.0.1` 和 `localhost` 一律不走代理。route 的 `proxy` 字段可以覆盖：`"none"` 表示直连，URL 表示指定代理。企业员工的电脑上常有公司代理，所以默认遵从代理。

## 离线

- 断线期间 Edge 继续使用当前租约，直到 `expires_at` 或 `budget_milli` 用完，先到先停。
- 事件和用量写本地 outbox，重连后按 seq 补传。outbox 超过 500 MB 时停止接受新请求并提示。
- 能力合约 v2 的设备租约额度取实际可用余额、生效的单设备租约上限及已配置的租户、个人和各级组剩余配额中的最小值。旧合约的默认单设备上限为 2 粒，余额的 5% 向下取整至毫橡皮，最低为 0.001 粒，作为额外上限。租约期限由生效合约指定，默认 10 分钟。活跃租约继续按原签发金额结算，下次续租使用当前规则。

## 租约生命周期（v0.5）

- `hello` 不带 `lease_id`，且租户有可用余额时，Server 在 `welcome` 之后发初始 `lease`。
- `hello` 带 `lease_id` 时，Server 不在握手时自动结算，等 Edge 发 `lease_renew` 报 `used_milli`。
- `lease_renew` 带 `op_id`（缺省时用消息 `id`），重复的 `op_id` 返回第一次的结果，不重复扣款。
- 每条 `usage` 带 `lease_id`，记的是放行这次请求时的租约。没有 `lease_id` 的条目只标“待核对”，不重复扣款。
- **续租用量快照是 `lease_renew.used_milli`**，租户扣款取实报与 `budget_milli` 的较小值。实报超过额度时，Server 在同一事务里按上限结清旧租约、单列差额待核对，并按剩余余额签发新租约或返回 `cutoff`。重放同一 `op_id` 返回原结果，沿用原始快照，扣款和差额各只入账一次。
- 超租约差额不转入下一份租约。新租约确认旧续租快照已处理，Edge 从本地累计用量中移除完整原始快照，只把快照后产生的实际用量计入新租约。
- `usage.cost_milli` 保留真实用量，跨租约的请求仍引用放行时的租约。Server 按设备比较实际用量与已结算金额，有差额时保留待结算状态。独立的待核对流水关联旧租约及续租操作。
- 租约过期后，它的预留一直保留，直到 Edge 回连并报 `used_milli`。S1 不自动释放，以免离线用量超发。监察页列出超过 24 小时未回连的租约，由管理员人工处理（S2 再设计自动处理）。

## 多 Agent 接入（v0.12，S2）

- `agent` 取值：`claude-code`、`codex`、`kimi-code`。合约 `allowed_agents` 与 `agent_releases.agent` 用同一组名字。
- 本机 router 按入口协议选路，共用租约、计价和 usage 上报。受管启动签发的本机令牌只能用于其 Agent 的协议入口。
  - `POST /v1/messages`：Claude Code 和 Kimi Code 使用。可选上游为 `anthropic` 和 `openai_chat`。`POST /v1/messages/count_tokens` 沿用 Messages 的选路结果，仅在该路由为 `anthropic` 时透传。
  - `POST /v1/responses`：Codex 使用。平台可下发 `openai_responses` 原生路由和 `openai_chat` 转换路由。只有不兼容的匹配路由时返回 `model_not_allowed`。
- 启动时只接受 Agent 协议支持的模型，默认从兼容路由的精确别名和可匹配的通配候选中依序选择。请求先筛兼容上游，再按精确名、最长前缀、`*` 的优先级匹配。匹配精度相同时优先同协议上游。
- Responses 用量口径：`input_tokens` 含缓存，计费输入 = `input_tokens − input_tokens_details.cached_tokens`；`output_tokens_details.reasoning_tokens` 是输出的子集，只作明细。
- 拒绝时按入口协议返回错误：Messages 用 Anthropic 错误体；Responses 未发响应头时用 `{"error":{"type","code","message"}}`，已发头时写 `response.failed` 事件。`code` 取 `errors.md`。
- 会话事件的 `kind` 和 payload 不变，`session_start.agent` 写实际 Agent 名。采集来源：
  - Codex：受管 `CODEX_HOME/sessions/**/rollout-*.jsonl`，只取 `response_item` 的 user/assistant 可见文本与 function/custom 调用及结果；`event_msg` 与 `compacted` 不生成发言（压缩生成 `compact`）。原生 thread id 只作来源标识。
  - Kimi Code：受管 `KIMI_CODE_HOME/sessions/**/agents/<agent>/wire.jsonl`，取 `agent.message.appended` 的公开消息与 `context.append_loop_event` 的 `tool.call`/`tool.result`；子 agent 写 `agent_id`。
  - 未知记录形状一律生成 `gap`，不猜测。细节见 `docs/specs/agents/codex.md`、`docs/specs/agents/kimi-code.md`。

## 断流后的恢复（v0.13）

S1 起存在的缺陷：续租回 `cutoff` 后，Edge 保留旧租约并重放同一 `op_id`，Server 返回缓存的 `cutoff`，充值、调高配额或跨月后都无法恢复。改为：

- Server 对 `lease_renew` 的回复如果是 `cutoff`，且旧租约已在这次操作中结清，`cutoff` 带 `settled_lease_id`。`lease_operations` 照常缓存这份回复，重放同一 `op_id` 仍返回它（含 `settled_lease_id`）。`disabled` 在结清前判定，不带该字段。
- Edge 收到带 `settled_lease_id` 且等于当前租约的 `cutoff`：在同一次落盘中删除当前租约和续租快照，累计用量减去快照的 `used_milli`（与 v0.5 收到新租约时一致，不清零），保留 `cutoff` 原因。快照之后结束的请求、被 cutoff 中断后才释放的流，花费继续累加在这份“无租约用量”里，拿到新租约后整体带入新租约。之后 `hello` 不再带 `lease_id`。
- 处于 `cutoff` 且**没有待发或待回的续租**的 Edge（无论是否还持有租约），在每次连上后和每隔 60 秒（加 ±20% 抖动）发一次 `lease_request`；`onex run` 启动 Agent 时也立即发一次。收到新租约即解除 `cutoff`；收到与当前相同的租约（Server 回已有 active 租约）走“重申”分支，只解除 `cutoff`、不结算。持有租约且 `used_milli > 0` 时，先按 v0.5 发续租结清，续租有了结果之后才轮到 `lease_request`。
- Server 处理 `lease_request`：设备不可用回 `cutoff{disabled}`；已有 active 租约直接回该租约；否则按签发规则回 `lease` 或 `cutoff`。不写 `lease_operations`。
- 不带 `settled_lease_id` 的 `cutoff`（例如 `disabled`、或 Server 主动推送）：旧租约和快照保留，恢复后重放续租结清；没有用量要结清时由上一条的 `lease_request` 恢复。

### 断流原因优先级

签发或续租时依次判断，取第一个命中的：`disabled` > `contract` > `balance` > `quota`。

## 多 Agent 接入补充（v0.13）

- **OneX session_id**：`session_id` = UUID v5（命名空间为设备 ID 的 UUID v5，名字为 `<agent>:<原生会话 ID>`）。同一原生会话无论第几次启动（Codex `resume`、Kimi `--session`）都得到同一个 `session_id`，只发一次 `session_start`。采集游标按原生会话文件持久保存在设备本地，续接时从旧游标往后读，不重报旧内容。原生会话 ID 未知前产生的模型请求，usage 的 `session_id` 用本次启动的 launch 级 UUID；拿到原生 ID 后，后续 usage 用该会话的 `session_id`。
- Codex 与 Kimi 的每次启动仍拥有独立的配置、工具和本机模型凭据。启动时搬入同一设备、同一工作区已经关闭的原厂历史，保留原生会话 ID 和游标。打开列表本身不回流旧内容。Claude Code 从自己的持久化工作区恢复，Edge 用原厂 Messages 请求的会话标识与本地原生文件核对续聊归属。
- **费用归属**：当前 Codex CLI 的 `x-codex-turn-metadata.thread_id`、Kimi Code 的原生 `metadata.user_id` 均逐笔核对本次启动的工作区与历史来源，续聊或者切换会话后直接记入对应会话。较旧的客户端缺少原生标识时，继续使用该启动的会话发现结果。
- **payload 公共字段**：`uuid` 取原生记录 ID，没有就填 null；`parentUuid` 同理；`sidechain` 只有子 Agent 为 true；`agent_id` 主会话为 null，子 Agent 填原生子 Agent 名或 ID。Kimi 主 agent 的 `agent_id` 为 null。
- **系统注入不算发言**：Codex 的 `developer` 消息、`environment_context`、`user_instructions` 等注入，Kimi 的同类注入，不生成 `user_message`，不计入 `turn_count`。
- **已知忽略清单**：各采集器在代码里显式列出已识别、无需上报的记录类型（如 Codex `session_meta`、`turn_context`、`reasoning`，Kimi 流式分片和 context 重放），列表内的跳过且不生成 `gap`，列表外的未知类型生成 `gap`。清单要有测试。
- **压缩**：能读到压缩摘要时生成 `compact`；读不到摘要只知道发生过压缩时，生成 `compact` 且 `summary` 为 null。

### Responses 入口补充

- **预留**：有 `max_output_tokens` 时按它计输出；没有时按 4096 输出 token 预留，但不超过当前租约剩余额度（取较小值，最低 1 个 token），不因缺省值报 TooLarge。估算输入照旧。Responses 入口的 TooLarge 文案不提 max_tokens，写“这次请求预估花费超过单个额度租约的上限，请缩短上下文或联系管理员调高租约额度”。
- **受管 DeepSeek**：保留签约模型对外公布的上下文与输出上限。每轮采用原生请求上限，并在预留事务内按当前设备租约及模型剩余额度收窄可负担的输出上限。发给上游的上限与预留一致。输入加最低输出仍无法覆盖时拒绝，实际耗用仍按上游用量核算。
- **错误**：未发响应头时，HTTP 状态按 `errors.md`，响应体 `{"error":{"type":"<kind>","code":"<errors.md code>","message":"..."}}`，`kind` 与 Anthropic 错误体同一组取值（`billing_error`、`permission_error`、`invalid_request_error`、`api_error`）。已发头时写一条 `response.failed` 事件（`response.status = "failed"`，`response.error = {code, message}`），然后结束流，不再发 `response.completed`。
- **字段处理**：同协议转发时原样透传 `previous_response_id`、`store`、`include`、`reasoning` 等字段。转 Chat 时：带 `previous_response_id` 的请求返回 `invalid` 并说明需要关闭服务端会话存储；`reasoning` 输入项丢弃；`include` 忽略；`store` 不转发。受管 Codex 的本机令牌固定使用 `store=false`，由 Edge 在原生 Responses 转发时落实。
- **计量**：与 `/v1/messages` 共用同一套实时计量（router 的 Meter）：放行前按预留检查租约，流式期间按已收到的输出增量估算花费并检查租约，超额时中断。流中断（取消、cutoff、上游断开）或缺 usage 时，按已收到的部分计价，`complete=false`。
- **转 Chat 的工具与条目**（v0.13）：`function` 工具照转；`custom` 工具（如 `apply_patch`）转成一个只有字符串参数 `input` 的 function，回传时还原成 `custom_tool_call`；`local_shell` 转成参数为 `{command: string[], workdir?, timeout_ms?}` 的 function，回传还原成 `local_shell_call`；`web_search` 等托管工具从请求中去掉（onexd 生成的 Codex 配置已禁用它们）。input 里的 `custom_tool_call`、`local_shell_call` 及其 output 按同样映射转成 tool_calls 和 tool 消息；`reasoning` 丢弃；`instructions` 和 `input` 内 `developer`、`system` 的文本按原顺序合并为首条 `system` 消息，其他对话和工具项沿用原顺序。同一轮的多个调用合并进一条 assistant 消息的 `tool_calls`。Codex 的 `namespace` 定义展开为唯一的 Chat 工具名，回传时恢复原始 `namespace` 和工具名。
- **转 Chat 的输出条目**：`response.output_item.done` 和 `response.completed.output` 必须带完整条目：message 条目有 `id`、`role:"assistant"`、`content:[{type:"output_text",text}]`；function 条目有 `id`、`call_id`、`name`、`arguments`。同一条目在 added 和 done 里的 `id` 一致。缺 call_id 时生成稳定 ID，不留空串。
- **同协议转发**：URL 拼接规则同 Chat（`base_url` 以 `/v1` 结尾时直接接 `/responses`）。只转发白名单请求头（`content-type`、`accept`、`openai-beta`、`user-agent`），认证头换成上游密钥。
- **仅匹配到 anthropic 上游**：返回 `model_not_allowed`，`message` 写明“该模型的上游协议暂不支持 Codex，请联系管理员调整路由”。

### 桌面 Agent 的 Chat Completions 入口

- `POST /v1/chat/completions` 校验受管桌面 Agent 专用本机 Bearer。关联会话以 daemon 签发时的绑定为准。仅允许合约生效的 `openai_chat` 路由，认证头由 daemon 按渠道重建。
- 支持单候选的 JSON 和 SSE，保留工具调用 ID、参数和原始输出帧。流式要求上游返回 usage，且由 `[DONE]` 结束；异常时返回 Chat 错误并结束流。共用租约预留、实时中断和用量结算。
- 平台暂存的完整安装包须先通过对应版本和操作系统的原生运行验证，之后才可进入 Edge 的可启动发行目录。

## Server 缓存制品（v0.14）

- 支持新缓存协议的 Edge 在 `hello` 加 `agent_cache: true`。Server 在对应 `config` 回传 `agent_cache: true`，且 `agents` 仅带当前设备平台、架构及能力合约允许的已缓存启用发行。
- 新登记的发行还须通过版本配发或平台推送进入成员的可用列表。在线设备接收新的配置，离线设备重连后取得当前列表。员工可在 Desktop 或通过 `onex update <agent>` 确认更新，已有会话可先完成。详情见[Agent 制品库](maintenance-releases.md#agent-制品库)。
- 缓存协议的 `agents[].url` 是 `/v1/edge/agent-artifacts/<release_id>`。Edge 使用当前连接的 OneX Server 作为下载服务器，沿用同一协议、主机和端口，携带设备 Bearer，拒绝重定向。落入本机缓存前核对原始字节数及 SHA-256。缓存协议启用时，IPC 拒绝调用方指定的非受管可执行文件。
- 已接收的制品字节按固定摘要保存在设备私有目录。下载中断后，Edge 以已保存的字节数发送 `Range`，并以固定摘要的强 ETag 作为 `If-Range`。追加前校验 `206` 的 `Content-Range` 与固定大小。收到旧 Server 的完整 `200` 时，从该响应的首字节重写临时文件。只有完整大小和 SHA-256 均通过校验后才发布到可启动的缓存路径。
- 合约固定发行时按完整的发行身份匹配。管理员可通过版本配发或推送，显式追加同一 Agent、系统和架构的版本。停用或缺少缓存的发行会从可下载列表移除。
- 无固定发行的设备平台上，不带能力位的旧 Edge 继续收到登记的厂商地址。固定发行的平台要求新版 Edge，旧 Edge 收到空配置和 `cutoff{contract}`。旧 Server 可忽略新 `hello` 字段。


### 原生桌面发行协商

Apple Silicon Edge 在 hello 中声明 `agent_cache: true` 与 `mac_desktop_v1: true`。支持 Claude Desktop 或 Codex Desktop 的 Edge 另行声明相应的 `claude_desktop_v1: true` 或 `codex_desktop_v1: true`。缺少对应能力位时该发行从配置中省略。Server 同时核对设备注册平台、受管缓存、成员有效合约及精确发行资格。Edge 在私有目录验证完整 DMG、Apple 签名、bundle 标识与代码摘要后启动原厂窗口。桌面通过既有下载与启动 IPC 展示准备、下载、验证、启动和运行状态。

Server 为 Windows x64 的 DeepSeek Harness Desktop 接受独立的 `windows_deepseek_desktop_v1` 能力位。下发要求设备声明此能力及 `agent_cache: true`，并通过同样的合约、精确发行资格和完整缓存校验。WorkBuddy Windows x64 使用独立的 `windows_workbuddy_desktop_v1`，同样要求 Agent 缓存。

支持精确版本协商的 Edge 在 hello 中发送 `desktop_release_sha256`，列出本机适配器已验证、可运行的桌面安装包 SHA-256。数组最多 256 项，每项为 64 位小写十六进制。Server 取声明摘要、宿主能力位、设备平台、正式发行资格和成员已签发行的交集。空数组表示不接收桌面发行。旧 Edge 省略此字段时，只可接收资格清单中明确标为 `legacy_hello: true` 的历史安装包。合约只固定新版而 Edge 只支持旧版时，该宿主不出现在设备配置中。管理端仍按现有权限查询有效合约，设备下载仍须满足原有的身份和精确发行授权。

原厂 DeepSeek Cordis 适配器使用 `POST /v1/onex/desktop/ready` 标记本机适配器就绪。模型列表来自当前设备获准且有生效费率的 Chat Completions 和 Anthropic Messages 路由。每次模型请求由 `POST /v1/onex/desktop/session` 携带本次私有启动凭据以及 `{native_id,workspace,model,bind_model:true,records:[]}` 换取有效期 60 秒、单次使用的会话模型凭据。凭据同时绑定所选模型和协议。启动目录是默认工作区。适配器从当前私有原生会话的历史头和原生工作区目录核对 SID、会话来源及实际本地目录，新建会话可以选用不同目录。Edge 规范化 `workspace` 并把目录摘要与设备、Agent 和原生 SID 绑定。同一个 SID 的后续请求和记录批次必须匹配绑定目录，转发时仍复核当前模型配置。旧适配器省略 `workspace` 时使用启动目录。上传公开记录时传 `bind_model:false`，以原生序号推进游标。同一原生会话切换模型继续使用同一 OneX 会话编号，每笔费用归属实际使用的模型。撤销启动立即丢弃其待用凭据。

WorkBuddy 受管窗口创建或恢复任务时，用本次启动的控制凭据向本机 `POST /v1/onex/workbuddy/session` 提交 `{native_id,source:{project,cwd}}`。Edge 校验签名发行对应的私有 profile 和记录来源后返回 `{model_token}`。令牌只属于本次启动的该原生任务，供任务自己的模型客户端使用。macOS 5.3.8 的受管列表只显示合约及原厂均允许的模型。使用原厂自定义模型与命令 Hook 的版本允许同时显示厂商内置模型和自动档。OneX 只计量进入本地 Router 的合约模型请求。

模型请求可使用 Bearer 或原厂的 `x-api-key`。Edge 依据任务令牌确定 OneX 会话，并在每笔请求前复核当前合约模型、发行和租约。带 `X-Conversation-Request-ID` 时校验已知轮次归属。公开 Hook 使用独立的控制端凭据向 `POST /v1/onex/workbuddy/turn` 登记或结束轮次；使用启动级模型凭据的请求须携带已登记的轮次。任务专用凭据支持原厂未附轮次头的任务内辅助请求。设备退出或该窗口结束时撤销其凭据，上游只接收路由指定的认证。

Windows WorkBuddy 5.3.8 使用原厂命令 Hook 和本次启动的本机模型凭据。`UserPromptSubmit` 在校验私有工作区和记录来源后登记正在运行的任务，即使 Hook 没有提供轮次 ID。模型请求须带对应的原生会话 ID 和本轮请求 ID。Edge 在该任务首笔请求时登记本轮请求 ID，后续请求须与它一致。`Stop` 关闭同一个任务的本轮授权，旧请求 ID 在本次启动内不可重用。原厂生成标题的请求和无法证明归属的请求在转发及占用租约前拒绝。GUI 配置仅含本次启动的本机凭据，上游认证仍由 Edge 重建。

Hook 根据原厂 `transcript_path` 取得私有 profile 内项目目录的单段名称，使用核对过的工作区绝对路径。Edge 按设备和 profile 记住 SID、项目目录和工作区，核对 `projects/<project>/<SID>.jsonl` 逐行的原生 SID 与工作区。仅回流普通用户或助手已经完成的可见正文。退出及冷重开仍使用同一来源索引，完整行的字节偏移和事件原子提交，同一行只计入一次。回流记录与该原生任务的模型费用共用同一个 OneX 会话编号。

Codex Desktop 使用公开 App Server 的 thread 和 turn ID。私有启动控制端将 `{session:{thread_id,turn_id},started}` POST 到 `/v1/onex/desktop/codex-turn`。原生 Responses 请求携带模型凭据和 `x-codex-turn-metadata`，注册映射、真实线程 ID、轮次 ID 和本次分配的模型须一致。冷恢复使用同一原生 thread 派生 OneX 会话编号。归属冲突或发行从合约中移除时，请求在占用租约前被拒绝。

Claude Desktop Code 使用 3P gateway 的凭据助手与 Messages 接口。Edge 交叉核对请求中原生 `session_id`、受管工作区内原生 transcript 的首条完整用户记录和分配模型，之后将可见对话和用量归到同一 OneX 会话。退出时撤销窗口和任务凭据。重开后只能由新窗口以匹配的原生证据接续。模型、原生会话或发行不满足生效合约时，拒绝转发。
