# onexd 管理 API 与本地 MCP 服务 v0.1

2026-12-09 起草，同日按五份契约评审修订为 v0.1。基线 `232aa86`。本文定义 onexd 作为本机状态与动作权威的接口。Desktop、CLI、小灵通、灵通 H5 与受管 Agent 共用同一套方法，只是接入面不同。投递语义见[C-Si-Bus 契约](csi-bus-v0.md)。

## 1. 定位

onexd 是本机唯一的运行现场权威。它管理受管 Agent 的实例、原生会话与运行，保存证据，执行管理动作。

三个接入面，一套方法：

| 发起方 | 接入路径 | 身份来源 |
| --- | --- | --- |
| Desktop、CLI、小灵通 | 本机 IPC | 本机用户 + 已登记设备 |
| 灵通 H5（手机） | Server HTTPS API → Edge 管理 WebSocket → onexd | 已认证成员 + 目标设备 |
| 受管 Agent | 宿主 MCP Client → `onex mcp --stdio` 桥 → 本机 IPC | 受管启动绑定 |

约定：

1. 不为此部署面向手机的独立 HTTP 服务。手机侧统一经 Server 路由。
2. 本机可选监听回环地址的 Streamable HTTP 端点，仅作为 MCP 传输的替代，不改变授权模型。
3. IPC 契约是本篇；`desktop-ui/IPC.md` 的 `desktop_call` 是它在 Desktop 桥上的受限投影。

## 2. 观察对象

| 对象 | 要回答的问题 | 有效证据 |
| --- | --- | --- |
| Edge / daemon | 最近可达、服务是否就绪、何时最后联络 | 认证连接、心跳、重连对账 |
| Agent 安装与能力 | 哪类宿主、哪版、已装、可启动、获准哪些动作 | 宿主探测、有效合同、适配器声明、版本实测 |
| 运行实例 | 有哪些实例、谁启动、在哪台设备与工作区、进程还在吗 | 不随 PID 复用的实例身份；本机进程句柄；外部实例以可验证的本地绑定为准 |
| 原生会话 | 属于哪个工作空间、由哪个实例承载、能否打开、寻址、回送、恢复 | OneX 会话编号 + 宿主原生标识 |
| 运行 Run | 等启动、执行中、等输入、等授权、完成、失败、取消、结果待核 | 与输入版本、执行主体、目标会话相联的最近可信事件 |

**证据规则。** 每条观察标注对象、来源、观测时间和顺序，只更新它能证明的字段。工具调用结束可能只是某一步完成；进程存在可能正在等人。只能确认进程存活时，返回"实例在运行，当前步骤未知"。

**证据分级。** 只有三类证据能推进投递阶段、写回执、计入账本：结构化 hook、适配器核验过的原生记录（`native_record`）、宿主回执（`host_ack`）。三者都须与消息、会话、实例和代次匹配。`.lntn/state.json` 或等价本地文件、进程启发式只用于展示（`process`、`cache`），不写回执、不计账本、不推进阶段。每级都标注来源。

## 3. 方法

方法名用 `域.动作`，参数与返回为 JSON，字段 snake_case。所有方法都带：

- `observed_at`：本次观测的 UTC 时间。
- `source`：`hook`、`native_record`、`host_ack`、`process`、`cache`。
- `stale`：布尔。为 true 时界面显示"最后所见"。

### 3.1 首批方法（P1）

| 方法 | 入参 | 返回 | 授权 |
| --- | --- | --- | --- |
| `context.get` | 无 | `{tenant_id,user_id,device_id,workspace?,session?,cave_id?,actions[]}` | 由可信启动绑定确定调用者 |
| `agent.status` | `edge_id?`,`agent?` | `{observed_at,source,stale,instances[],degraded[]}` | L0 |
| `inbox.list` | `limit`,`cursor?` | `{items[],next_cursor}` | 本人范围 |
| `inbox.ack` | `message_ids[]` | `{acked[],ignored[]}` | 本人范围 |
| `run.request` | 见 3.2 | `{command_id,accepted_at}` | L1；跨人时 L2 |
| `run.get` | `command_id?` 或 `run_id?` | `{stage,run?,last_evidence,observed_at}` | L0 |
| `result.submit` | 见 3.3 | `{receipt_id,delivery_id?,accepted}` | L1 |

`inbox.list` 的条目只含摘要，不含正文：

```json
{"message_id":"msg_01J...","command_id":"cmd_01J...","kind":"notice|task|result",
 "summary":"复核总用量","from":{"user_id":"usr_01J...","name":"甲"},
 "received_at":"2026-12-09T09:00:00Z","deadline":"2026-12-12T09:00:00Z"}
```

### 3.2 `run.request`

```json
{
  "op_key": "opk_01J...",
  "target": {"kind":"edge_launch","edge_id":"dev_01J...","agent":"codex"},
  "space_id": "spc_01J...",
  "workspace_id": "wsp_01J...",
  "instruction": "按 D1 的测试说明运行 Windows 验证。",
  "delivery_id": "del_01J...",
  "budget_milli": 500,
  "reply_to": {"space_id":"spc_01J...","workspace_id":"wsp_01J...","edge_id":"dev_01J...","session_id":"ses_01J..."}
}
```

- `op_key` 必填，由调用方在首次发送前生成并持久保存。`command_id` 的签发方按[csi-bus §2.1](csi-bus-v0.md)确定：目标是本机时由 onexd 签发；跨设备或跨人时由 Server 签发，onexd 把本地意图的 `op_key` 上送并采用返回的 `command_id`。IPC、WS、HTTP、MCP 四个接入面把各自的请求映射到同一 `op_key`。
- 受理动作的顺序固定：先把 `(tenant_id, user_id, op_key) → command_id` 原子落库，再向 Server 申请预留，再启动。三个窗口的中断恢复见 [csi-bus §2.2](csi-bus-v0.md)；onexd 不自行创建额度，只核对 `reservation_id` 的存在、归属、有效期与金额覆盖。
- 长动作快速返回受理结果。可靠投递、对账与后续回执由 daemon 驱动。
- 同 `op_key` 同规范载荷：返回首次结果（含首次的 `command_id`）。同 `op_key` 异内容：`conflict`，`detail.reason = "duplicate_content"`，保留首份。
- "重发"与"重新跑一次"是两个动作。后者必须用新的 `op_key`，可带 `retry_of` 指向前次。

返回：

```json
{"command_id":"cmd_01J...","run_id":"run_01J...","accepted":true,
 "accepted_stage":"queued","reservation_id":"rsv_01J...","accepted_at":"2026-12-09T09:00:00Z"}
```

`accepted: true` 只表示 onexd 受理了**请求**并持久化，不表示目标宿主已开始。`accepted_stage` 与 `run.get` 的 `stage` 取值一致。

### 3.3 `result.submit`

```json
{
  "submit_key": "sbk_01J...",
  "command_id": "cmd_01J...",
  "session_id": "ses_01J...",
  "deliverable_revision": 1,
  "content_hash": "<规范化载荷的 sha256>",
  "summary": "Windows 验证完成：3 个失败用例，日志见 D2。",
  "delivery_id": "del_01J...",
  "evidence": {"kind":"native_turn","native_session_id":"...","turn_id":"..."}
}
```

三个身份各管一件事，不能合并：

| 字段 | 由谁生成 | 管什么 |
| --- | --- | --- |
| `submit_key` | 调用方，首次提交前持久化 | **重试身份**。网络重试用同一个 |
| `deliverable_revision` | 调用方，按 `(command_id, session_id)` 单调递增 | **成果版本**。改内容必须加一 |
| `content_hash` | 调用方，覆盖 summary 与附件清单的规范 JSON | **内容一致**。同版本同哈希才是重放 |

判定：

1. 同 `submit_key`、同载荷 → 重放，返回首次 `receipt_id`。
2. 同 `submit_key`、异载荷 → `conflict` + `duplicate_content`，保留首份。
3. 新 `submit_key`、`deliverable_revision` 与已存相同、`content_hash` 不同 → `conflict` + `already_submitted`，提示加版本号。
4. 新 `submit_key`、`deliverable_revision` 更大 → 新版本，生成新的 `del_`，旧版本保留。**新版本必须换新 `submit_key`**，不得沿用上一版的键。
5. 新 `submit_key`、`deliverable_revision` 与已存相同、`content_hash` 也相同 → 视为同一成果的**重放**，返回该版本原有的 `receipt_id` / `delivery_id`，不生成第二个 `del_`；新 `submit_key` 绑定到同一回执，此后用它重试同样重放。调用方重启后重新生成键不应被当成新版本。重放按 `(command_id, session_id, deliverable_revision, content_hash)` 判定，与已存版本的新旧无关。

两个例子：

- **首次回包丢失。** 第 1 版提交成功、响应丢失。Agent 用同 `submit_key`、同版本、同内容再发 → 第 1 条命中，返回原回执，不产生第二个 `del_`。
- **改了摘要再交。** Agent 把摘要改了一句再发。内容变了，必须用 `deliverable_revision = 2`。若仍写 1，按第 3 条拒绝；写成 2 则生成第 2 版，第 1 版仍在。**"修改摘要"是第二版成果，不是重试。**

`evidence.kind = "native_turn"` 是 Agent 自报，只作可查证引用。适配器核对消息、会话、代次后，才能把它当作 `native_record` 推进回执。

返回受理结果。成果是否被验收由业务后端（共工）另行裁决，本方法不代签验收。

### 3.4 会话互联（随灵通技能开放）

方法名与已有技能工具保持一致：

| 方法 | 入参 | 返回 |
| --- | --- | --- |
| `session.list` | `workspace_id?`,`agent?`,`state?` | `{items[]}` |
| `session.read` | `session_id`,`cursor?` | `{state,messages[],next_cursor}` |
| `session.send` | `session_id`,`generation`,`message_id`,`content` | `{stage}` |

`session.read` 在目标仍在执行时返回 `state = "running"`，并如实说明"还在跑"。不得把在跑显示为完成。`session.send` 只允许发给本人的会话；写入前核对代次。

### 3.5 控制动作

| 方法 | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `run.cancel` | `run_id`,`generation`,`op_key` | `{accepted,effective?}` | 停本轮。只作用于该 `run_id`。`effective` 需宿主回执 |
| `instance.impact` | `instance_id`,`generation` | `{impact_revision,affected_sessions[],affected_runs[],in_flight[]}` | 只读预览。修订随会话与运行集合变化 |
| `instance.stop` | `instance_id`,`generation`,`impact_revision`,`op_key` | `{accepted,effective?,affected_sessions[]}` | 先预览后执行。`impact_revision` 不符回 `conflict` + `stale_impact` |
| `approval.decide` | `approval_id`,`decision`（`allow_once` / `deny`）,`expected_revision`,`op_key` | `{recorded,revision,effective?}` | 见下 |
| `session.resume` | `session_id` | `{instance_id?,supported}` | 宿主不支持恢复时返回 `supported=false` 与原因 |

**批准句柄。** `approval_id`（`apr_` + ULID）是 OneX 签发、**永不复用**的句柄，落库时绑死：

```
(install_id, instance_id, native_request_id, run_id, generation, request_revision)
```

- 原生请求编号只在一个宿主内唯一；手机不能只凭 `request_id` 批。`approval_id` 是跨端唯一可验证的目标。
- 首次决定按当前授权与 `expected_revision` 原子写入。重复同意返原结果；相反决定回 `conflict` + `already_decided`，并在 `detail.decision` 给出真实决定。
- `recorded` 与 `effective` 分开。"我已决定"是 `recorded`；宿主采用该决定是 `effective`，必须有宿主回执。
- 实例或代次已变时，旧 `approval_id` 一律 `not_found`（或 `conflict` + `stale_generation`），新实例不复用旧批准。

所有控制动作区分 **已受理** 与 **已生效**。受理不等于宿主执行；生效必须有宿主回执。`op_key` 对控制动作同样去重，规则同 `run.request`。

### 3.6 收件箱确认与总线确认

`inbox.ack` 与 `bus_ack` 不是一回事：

| 名称 | 谁发 | 语义 |
| --- | --- | --- |
| `bus_ack`（WS 帧） | onexd → Server | 设备已把命令**持久入箱**。只推进 `edge_received` |
| `inbox.ack`（方法/工具） | 界面或 Agent → onexd | 某人或某 Agent 已**处理**收件箱条目。推进业务侧已读，不改投递阶段 |

`inbox.list` 返回的是成员收件（复用 `member_tasks`）与本人范围内的消息摘要；它不承担设备投递流的序号语义。

## 4. MCP 工具映射

`onex mcp --stdio` 是轻量桥：宿主启动它，它经本机 IPC 连接常驻 onexd。一个宿主断开只结束该连接。桥只暴露下列工具，不暴露任意命令、路径或环境变量。

| MCP 工具 | 映射方法 | 说明 |
| --- | --- | --- |
| `onex_context_get` | `context.get` | 不能确定原生会话时返回 `unbound`，要求显式关联 |
| `onex_agent_status` | `agent.status` | 本机返回现场证据；远端返回标时效的快照 |
| `onex_inbox_list` | `inbox.list` | 与前台已读分开记账 |
| `onex_inbox_ack` | `inbox.ack` | 收件箱已存好与宿主已消费分别回执 |
| `onex_run_request` | `run.request` | 受限派工；返回请求号与受理状态 |
| `onex_run_get` | `run.get` | 查询同一个 run |
| `onex_result_submit` | `result.submit` | 校验执行身份、输入版本与输出权限 |
| `list_sessions` | `session.list` | 沿用灵通技能既有名称 |
| `read_session` | `session.read` | 如实返回 `running` |
| `send_session_message` | `session.send` | 只限本人的会话 |

工具描述由 onexd 按宿主与授权动态生成。未获授权的工具不出现，而不是出现后报错。MCP 的 Tasks 扩展如被宿主支持，可把任务句柄关联到 `command_id` 或 `run_id`，但状态的权威仍是 onexd 的持久记录。

## 5. 本机调用身份

在受管启动或经授权的绑定流程中建立短期、可撤销的本机调用身份，绑定：

```
(tenant_id, user_id, host_instance_id, workspace_id?, session_id?, run_id?)
```

规则：

1. 只读方法按范围返回。
2. 写方法每次复核合同、目标和作用域。
3. 不能凭模型自填的目录、ID 或会话扩权。归属不明时退到受限发现，或提示用户绑定。
4. 撤销启动即丢弃其待用凭据。撤权后旧实例不能复用旧身份。
5. 已处理的旧提醒再次点击时展示处理结果，不重放动作。

## 6. 离线语义

- 本机可在仍有效的本地授权范围内读取现场、暂存带幂等标识的结果。
- 需要中心审批、跨账号交接或新预算的动作显示"待连接"或"待授权"。
- 恢复连接后重查有效期、状态和权限，再下发。
- 多客户端复用同一个状态服务；每次受理的命令只有一个持久结果。

## 7. 入站结果回到哪里

MCP 的工具发现与调用是客户端发起。另一条能力链是原生 hook、宿主支持的消息注入与会话恢复。

- 有权注入且目标会话活跃：适配器定向投递并取回执。
- 宿主已关、休眠或缺接口：onexd 先持久入箱；灵通面板显示待接续；小灵通按用户设置提醒；下次有权的 Agent 主动取件。
- 仅因本地 MCP 端点可访问而把消息标成"原 Agent 已读"，不满足验收。

## 8. 能力声明与降级

设备在 `hello` 中声明能力位。首批：

| 能力位 | 含义 |
| --- | --- |
| `bus_v1` | 支持 `bus_deliver` / `bus_ack` / `bus_receipt` |
| `onexd_api_v1` | 支持本文方法集 |
| `mcp_bridge_v1` | 支持 `onex mcp --stdio` 与首批工具 |
| `session_interconnect_v1` | 支持 `list_sessions` / `read_session` / `send_session_message` |

每个受管宿主单独声明动作支持度，取值与 `edge-ws.md` 的 `cave_capabilities` 相同：`supported`（原生实现，执行仍需授权）、`configured`（已下发，将在受管启动时装配）、`unavailable`（未提供）。新增宿主只声明已验证项；未声明按 `unavailable` 处理，不报错。

**零配置可见。** 未做适配的新 Agent 也必须以粗粒度出现在状态列表里（进程、目录、最近活动），不能隐形。粗粒度状态只展示，不写回执。

## 9. 验收要点

| 场景 | 通过判据 |
| --- | --- |
| 同目录两种宿主，一方等授权 | 能指向正确实例与 run；有效动作随权限与宿主能力变化 |
| 断网后本机查询 | 仍能在有效授权内工作；恢复后不重复启动 |
| 桌面与 H5 同时批准同一请求 | 只有首次有效决定被记录；区分已提交与宿主已采用 |
| 过期停止命令 | 不能停掉新实例 |
| 跨空间工具调用 | 被拒，`forbidden` |
| 无洞天插件 | 核心状态、收件与回流仍可用 |

## 10. 明确不做

- 不让 WebView 或模型直接持有设备令牌。
- 不提供任意命令执行、任意文件读取或环境变量入口。
- 不用启发式状态写回执或计费。
- 不把业务验收、流程阶段放在 onexd。
- 不在本机起面向公网的监听端口。
