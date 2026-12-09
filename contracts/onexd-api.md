# onexd 管理 API 与本地 MCP 服务 v0

2026-12-09 起草。基线 `232aa86`。本文定义 onexd 作为本机状态与动作权威的接口。Desktop、CLI、小灵通、灵通 H5 与受管 Agent 共用同一套方法，只是接入面不同。投递语义见[C-Si-Bus 契约](csi-bus-v0.md)。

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

**状态三级通道。** hook（唯一可写回执）→ `.lntn/state.json` 或等价本地文件（兜底，仅展示）→ 进程启发式（仅展示）。每级都标注来源；低级别证据不得写回执、不得计入账本。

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
  "target": {"kind":"edge_launch","edge_id":"dev_01J...","agent":"codex"},
  "workspace_id": "wsp_01J...",
  "instruction": "按 D1 的测试说明运行 Windows 验证。",
  "delivery_id": "del_01J...",
  "budget_milli": 500,
  "reply_to": {"workspace_id":"wsp_01J...","edge_id":"dev_01J...","session_id":"ses_01J..."},
  "command_id": "cmd_01J..."
}
```

- 长动作快速返回受理结果与 `command_id`。可靠投递、对账与后续回执由 daemon 驱动。
- 重复提交同一 `command_id` 同内容时返回原记录；不同内容返回 `conflict` + `detail.reason = "duplicate_content"`。
- 未给 `command_id` 时由 onexd 生成，并由上层负责持久化幂等键。

### 3.3 `result.submit`

```json
{
  "command_id": "cmd_01J...",
  "session_id": "ses_01J...",
  "summary": "Windows 验证完成：3 个失败用例，日志见 D2。",
  "delivery_id": "del_01J...",
  "evidence": {"kind":"native_turn","native_session_id":"...","turn_id":"..."}
}
```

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
| `run.cancel` | `run_id`,`generation` | `{accepted,effective?}` | 停本轮。只作用于该 `run_id` |
| `instance.stop` | `instance_id`,`generation` | `{accepted,effective?,affected_sessions[]}` | 停实例，先列出受影响会话 |
| `approval.decide` | `request_id`,`decision`（`allow_once` / `deny`） | `{recorded,effective?}` | 绑定仍待决的原生请求；宿主采用另取回执 |
| `session.resume` | `session_id` | `{instance_id?,supported}` | 宿主不支持恢复时返回 `supported=false` 与原因 |

所有控制动作区分 **已受理** 与 **已生效**。受理不等于宿主执行；生效必须有宿主回执。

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
