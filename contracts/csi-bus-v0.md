# C-Si-Bus 投递契约 v0.1

2026-12-09 修订。基线 `232aa86`。v0 草案为 `0419cf4`；v0.1 按同日评审意见修订，并采用三项裁决：成员收件复用 `member_tasks`、逻辑空间与物理位置分列两个 ID、工作项迁移同步启动（见 `docs/plan/work-item-migration.md`）。

本文定义跨端投递的消息、命令、目标、回执与补传语义。Server、onexd、Desktop、CLI、灵通 H5 与 MCP 工具共同实现本契约。

## 1. 定位与边界

C-Si-Bus 是 OneX Core 的跨端投递能力，承载人到人、人到 Agent、Agent 到人、Agent 到 Agent 的定向消息、命令与回执。

**负责：** 按目标投递、逐段回执、断线排队与补传、精确寻址、有效期与留存分别裁决。

**不负责：** 业务流程与验收（共工）；模型流量（本机直连上游）；大文件字节（制品存储的 HTTP）；群聊与已读；终端注入本身（由 onexd 按宿主能力决定）。

## 2. 身份与幂等

| 对象 | 前缀 | 含义 |
| --- | --- | --- |
| 逻辑空间 | `spc_` | 跨设备的项目空间。会话、工作项、材料的归集键，稳定不变 |
| 物理位置 | `wsp_` | 设备 + 规范路径摘要，对应现有 `workspaces` 行。执行位置的唯一身份 |
| 消息 | `msg_` | 一段内容：通知、任务说明、结果摘要 |
| 命令 | `cmd_` | 一次操作意图。一条消息对一个目标产生一条命令 |
| 目标投递 | `tdl_` | 命令 × 目标安装实例的投递记录 |
| 成员收件 | — | 复用 `member_tasks`。`bus_member_targets` 只做命令与任务的关联 |
| 材料交付 | `del_` | 不可变的材料清单（文件、bundle、摘要），有自己的可领取期 |
| 材料领取 | — | `material_claims`，每个接收者一行 |
| 待决批准 | `apr_` | OneX 签发的永久句柄，绑定一次原生工具请求 |
| 运行 | `run_` | 一次真正的执行尝试 |
| 实例 | `ins_` | onexd 启动的受管 Agent 实例 |
| 会话 | `ses_` | OneX 会话，`UUIDv5(device_uuid_ns, "<agent>:<native_id>")`。**例外：不是 ULID** |

**幂等规则。** 调用方在首次发送前生成并持久化 `op_key`。服务端与 daemon 都按 `op_key` 去重：

1. `command_id` 由服务端签发，调用方不生成。
2. onexd 在受理前把 `(tenant_id, user_id, op_key) → command_id` 原子落库；映射未完成前不启动、不预留预算。
3. 同 `op_key` 同规范载荷：返回首次结果。同 `op_key` 异内容：`conflict`，`detail.reason = "duplicate_content"`，保留首份。
4. 规范载荷指按字段名排序后的 JSON（排除 `issued_at` 等易变字段），服务端保存其 SHA-256。
5. 新的尝试必须是新的 `op_key`，可用 `retry_of` 指向前次。界面把"重发"与"重新跑一次"当作两个动作。
6. `result.submit` 用 `(command_id, session_id, content_hash)` 作为自己的幂等键，不复用根命令的 `op_key`。

发送人与租户由认证连接补全，不采信载荷中的自称。一对多时，一条消息发布一份材料（一个 `del_`），对每个目标各建一条记录，状态彼此独立。

### 2.1 签发归属

一次逻辑操作只有一个签发方，由它决定 `command_id` 与 `reservation_id`：

| 入口 | 签发方 | 说明 |
| --- | --- | --- |
| 灵通 H5、另一台设备、其他成员的 Agent | **Server** | 目标跨设备，必进总线 |
| Desktop、CLI、本机 MCP，目标是本机 | **onexd** | 不进总线；需要计量时仍向 Server 申请租约 |
| 本机发起但目标在其他设备 | **Server** | onexd 先落本地意图，把 `op_key` 交给 Server，由 Server 签发，onexd 记录同一映射 |

- `command_id` 的 ULID 主体由签发方生成；接收方**不得**另发一个。
- Server 只在 `(tenant_id, sender_id, op_key)` 未见过的情形下签发。
- onexd 把本地 `op_key` 上送时，若 Server 已有同一 `op_key` 的映射，返回原 `command_id`；onexd 用返回的 ID 覆盖本地意图记录。这样同一次意图不会在两端各有一份命令。

### 2.2 预算预留的权威与恢复

**预留一律由 Server 签发和记账**，即使命令由 onexd 签发。onexd 不自行创建额度；它只核对 `reservation_id` 存在、归属一致、未过期、金额覆盖 `budget_milli`。

预留以 `command_id` 为唯一键（`UNIQUE(command_id)`），重试同一 `op_key` 不会产生第二笔。三个阶段中断后的恢复：

| 已完成的步骤 | 恢复后 | 不得发生 |
| --- | --- | --- |
| 映射已建，预留未建 | 沿原 `command_id` 创建预留，然后继续 | 重新签发命令 |
| 预留已建，宿主未启动 | 找回原预留：有效则继续启动；已释放或过期则标 `failed`（`reason = "reservation_lapsed"`），要求新 `op_key` | 再次预留、静默启动 |
| 宿主已启动，启动回执未保存 | 按 `(command_id, generation)` 查实例；有实例即回报 `starting`/`running`，证据源记本地持久记录；无法判定则 `attempt_outcome = uncertain`，不重启 | 再启动一次、把无证据当作未启动 |

预留与租约的关系：预留是命令级的额度上限，租约是设备执行期的计量凭据。预留未用完按租约规则释放，释放不改变 `command_id`。

## 3. 按动作确定目标

| 动作 | `target.kind` | 必需目标与前置 | 回执应证明 |
| --- | --- | --- | --- |
| `work.assign` | `member` | 成员、逻辑空间、事项或消息、材料、`reply_to` | `member_tasks` 已登记并可读正文（读正文写审计）；成员实际接手另留痕 |
| `run.request` | `edge_launch` | 安装实例、该机位置 `workspace_id`、宿主类型、输入版本、预算 | onexd 已登记并启动受管实例，返回 `instance_id`；原生会话在宿主建立后绑定 |
| `session.append` | `native_session` | 成员、安装实例、实例、OneX 会话、原生会话、当前代次 | 该会话有证据接收了这一条输入 |
| `run.cancel` | `run` | `run_id`、实例、代次 | 目标运行实际结束 |
| `instance.stop` | `instance` | `instance_id`、代次、已确认的 `impact_revision` | 目标实例实际结束 |
| `approval.decide` | `approval` | `approval_id`（绑定安装、实例、原生请求、运行、代次） | 目标宿主实际采用该决定 |
| `material.accept` | `material` | 工作项、`delivery_id`、验收标准、有权验收人、预期修订 | 业务后端受理针对该版本的验收 |

目标形状：

```json
{"kind":"member","member_id":"usr_01J..."}
{"kind":"edge_launch","edge_id":"dev_01J...","agent":"codex"}
{"kind":"native_session","member_id":"usr_01J...","edge_id":"dev_01J...","instance_id":"ins_01J...","session_id":"ses_01J...","native_session_id":"...","generation":7}
{"kind":"instance","instance_id":"ins_01J...","generation":7,"impact_revision":3}
{"kind":"approval","approval_id":"apr_01J..."}
{"kind":"run","run_id":"run_01J...","instance_id":"ins_01J...","generation":7}
```

纯人工路径（`member`）不要求设备、实例或运行，也不占模型租约。成员日后选择机器时，再生成 `edge_launch` 命令。

## 4. 命令信封

```json
{
  "version": 1,
  "command_id": "cmd_01J...",
  "op_key": "opk_01J...",
  "action": "run.request",
  "space_id": "spc_01J...",
  "workspace_id": "wsp_01J...",
  "cave_id": "cav_01J...",
  "target": {"kind":"edge_launch","edge_id":"dev_01J...","agent":"codex"},
  "input": {
    "message_id": "msg_01J...",
    "delivery_id": "del_01J...",
    "instruction": "按 D1 的测试说明运行 Windows 验证，交回失败用例与日志。",
    "budget_milli": 500
  },
  "reply_to": {"space_id":"spc_01J...","edge_id":"dev_01J...","session_id":"ses_01J..."},
  "workflow": {"instance_id":"wfi_01J...","task_id":"tsk_01J..."},
  "expires_at": "2026-12-10T02:00:00Z",
  "retry_of": null,
  "created_at": "2026-12-09T09:00:00Z"
}
```

- `space_id` 必填。`workspace_id` 对 `edge_launch` 与 `native_session` 必填，对 `member` 可空；它只表示执行位置，不表示归属。
- `cave_id` 可空；有值时核对成员、设备与该洞天的位置绑定。
- `input.instruction` 上限 16,384 个 UTF-16 单元。
- `budget_milli` 是上限，不是可用证明。服务端受理时创建预留并返回 `reservation_id`；并发重试同一 `op_key` 只预留一次；未用完按租约规则释放。
- `workflow` 可空。只在共工已为该项工作启用流程时出现；总线不解释其语义，只随命令与回执透传。
- `expires_at` 必填。过期后不再发起新的投送；已发生的副作用按原证据核对。
- 设计稿中的 camelCase 字段与本契约逐项对应，传输层统一 snake_case。

## 5. 回执模型

投递记录由三个正交字段组成，不使用单一枚举混合：

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `stage` | `queued` / `edge_received` / `session_received` / `failed` / `expired` / `cancelled` / `skipped` | 最后可信的到达阶段或终态。**永不因"待核"被覆盖** |
| `attempt_outcome` | `none` / `ok` / `uncertain` / `failed` | 本次尝试的结果。`uncertain` 只表示"已尝试、结果未知" |
| `evidence_source` | `hook` / `native_record` / `host_ack` / `device` | 支撑当前阶段的证据来源 |

**可写回执的证据白名单：** 结构化 hook、适配器核验过的原生记录、宿主回执。三者都须与消息、会话、实例和代次匹配。进程启发式、目录扫描和屏幕推断**只用于展示**，不写回执、不进账本、不推进阶段。

Agent 自报的 `native_turn` 只作可查证引用，不是独立证据；适配器核对消息、会话、代次后才可推进到 `session_received`。

**阶段含义：**

| 阶段 | 由谁、凭什么确认 | 面板文案 |
| --- | --- | --- |
| `queued` | Server 核验发起身份与授权并持久保存 | 已受理，等待 Windows 测试机 |
| `edge_received` | 目标安装实例的 onexd 持久入箱并返回匹配的 `bus_ack` | 已到测试机，等待会话接收 |
| `session_received` | 白名单证据关联到同一消息、会话与代次 | 会话 A 已接收 |

不能作为消费证据的观察：HTTP 200、PTY 写入成功、进程心跳、模型自述完成、结构化表单已保存。

**待核。** onexd 已尝试写入、但在原生回执到达前掉线时：`stage` 保持最后可信值，`attempt_outcome = uncertain`，`uncertain_reason` 记原因。它不回退成 `queued`，也不盲目重发。出路只有：用同消息、同会话、同代次的原生证据推进；或由有权者用新 `op_key` 发起新尝试。

**取消与结束分开。** `run.cancel` 只表示"已请求取消"。运行进入 `cancelled` 必须等宿主回执；在此之前显示"已请求取消，等待宿主确认"。

**业务验收不属于总线。** `material.accept` 只记录业务后端的受理；它不改变投递阶段。

## 6. 补传与 ACK

事件与用量的 `ack_seq`（`edge-ws.md`「确认与保留」）保持不变。总线使用独立的投递流。

**游标定义。** `last_resolved_seq` 只表示**服务端投递队列已处置到哪个序号**，不表示送达、更不表示执行。设备是否收到由 `bus_ack` 决定，宿主是否执行由 `bus_receipt` 决定。三个量互不推导。

- 流由 `(device_id, gen)` 唯一确定。`stream_gen` 在设备重新注册或换发令牌时递增；旧代行保留用于对账。
- 服务端分别记录 `last_assigned_seq`（已分配的最高序号）与 `last_resolved_seq`（队列义务已终结的最高连续序号）。
- 序号分配与解析彼此独立：41 未解析不阻塞 42 的分配与投送。

**只有两类记录能推进 `last_resolved_seq`：**

| 情形 | 条件 | 结果 |
| --- | --- | --- |
| 从未尝试投送 | `stage = queued`，`attempt_outcome = none`，且从未下发过 | 过期或撤回时就地标 `skipped` / `cancelled`，发墓碑，计入 `last_resolved_seq` |
| 已尝试 | `attempt_outcome ∈ {ok, uncertain}`，或曾下发过 | **不得**跳过。过期只停止新的投送，不终结该条；解析只能等原生证据或撤回裁决 |

墓碑是一个 `stream_seq` 与 `command_id` 都保留、`tombstone: true` 的条目，随下一次 `bus_deliver` 下发，让 Edge 知道该序号不必再等。Edge 收到墓碑后按普通条目回 ACK，并丢弃本地同序号的待处理项（若存在）。墓碑重复下发是幂等的。

`bus_deliver` 的每个条目携带自己的 `stream_seq`，不共用批次序号。

Edge 回 `bus_ack`：

```json
{"type":"bus_ack","stream":{"device_id":"dev_01J...","gen":3},
 "acked_seq":42,"ids":["tdl_...","tdl_..."],
 "digest":"<gen 与已确认 id 集合的 SHA-256>","re":"m42"}
```

- `acked_seq`：**已连续**持久入箱（含墓碑）的最高序号。遇缺号不越过；缺号未解析前，更高序号的条目只能以 `ids` 逐条确认。
- `ids`：本次 `bus_ack` 所确认的 `tdl_` 列表，取自 `bus_deliver` 条目的 `target_delivery_id`。**`tdl_` 只能由 Server 签发**，Edge 不得由 `command_id` 推导或自行拼接。乱序已入箱的记录，服务端标记 `edge_received`，但不推进 `acked_seq` 之后的连续段。
- `digest`：UTF-8 文本 `gen + "\n" + 按字典序排序、换行分隔的 id` 的 SHA-256，小写十六进制；这里的 `id` 就是本帧 `ids` 里的 `tdl_`，不是本地收件箱全量。摘要不符视为无效回执，服务端重发。
- 这种回执**只表示设备入箱**，不表示宿主已消费。宿主消费另发 `bus_receipt`。

### 6.1 逐帧例子：41 已执行、ACK 丢失、42 继续、41 迟到回执

前提：设备 `dev_w`，`gen = 3`；`cmd_41` 是 `run.request`，`cmd_42` 是另一条通知。

| # | 谁 → 谁 | 内容 | 服务端状态 |
| --- | --- | --- | --- |
| 1 | Server → Edge | `bus_deliver{items:[{seq:41, command:cmd_41}]}` | 41 `queued`，`assigned=41`，`resolved=40` |
| 2 | Edge 本地 | 持久入箱，交付宿主，宿主开始执行 | — |
| 3 | （连接中断） | `bus_ack` 未发出 | 仍是 `queued`，`attempt_outcome=none`（服务端不知道尝试已发生） |
| 4 | 用户 → Server | 撤回 `cmd_41` | — |
| 5 | Server → Edge | `bus_cancel{command_id:cmd_41}` | — |
| 6 | Edge → Server | `bus_cancel_result{outcome:"already_started"}` | **撤回未生效**。不改投递阶段，不显示"撤回成功"，也不显示"已请求取消"；面板只显示「撤回未生效，宿主已开始」 |
| 7 | 人 → Server/onexd（可选） | 产品决定继续停止时，另发 `run.cancel{run_id, generation, op_key}`；它与 `bus_cancel` 是两条命令 | 该请求持久受理后，面板才显示「已请求取消，等待宿主确认」 |
| 8 | Server → Edge | `bus_deliver{items:[{seq:42, command:cmd_42}]}` | 41 仍未解析，**不标 skipped**；42 正常分配 |
| 9 | Edge → Server | `bus_ack{acked_seq:42, ids:[tdl_41,tdl_42], ...}` | 41、42 → `edge_received`；`resolved` 仍是 40（ACK 不推进 `last_resolved_seq`） |
| 10 | Edge → Server | `bus_receipt{command_id:cmd_41, stage:"session_received", source:"hook", ...}` | 41 → `session_received`；`resolved` 推进到 41 |
| 11 | Edge → Server | `bus_ack{acked_seq:42, ids:["tdl_41","tdl_42"], ...}`（重复确认） | 幂等；`resolved` 已在第 10 步推进到 41，本条不再改动它 |

四个结论与评审要求一一对应：

1. **42 能继续送达。** 序号分配不依赖 41 的解析。41 的 `bus_ack` 丢失由下一次**连续**确认一并补上（第 9 步 `acked_seq` 直接到 42），但 ACK 只表示入箱，`last_resolved_seq` 仍停在 40，直到第 10 步的原生证据。
2. **41 保留实际状态。** 服务端在第 7 步既不跳过、也不宣布撤回；第 9 步按原生证据把 41 推为 `session_received`，而不是 `expired`。
3. **"撤回成功"只在第 6 步返回 `cancelled` 时出现。** 本例返回 `already_started`，界面只能显示「取消请求已转交运行，等待宿主确认」；运行真正结束另由 `run_report` 证明。
4. **迟到证据归回原命令。** `bus_receipt` 用 `command_id` + 会话 + 代次定位，不依赖序号；即使 41 已被墓碑，墓碑也会被这次证据覆盖为真实阶段（墓碑只表示"队列不再等它"，不表示"它没发生"）。

若第 2 步从未发生（从未下发），第 4 步的撤回就直接把 41 标 `cancelled` 并随 42 发出墓碑；这是唯一会写 `skipped` / `cancelled` 的分支。

**换代。** 新代从 0 开始分配。旧代未解析的命令以同一 `command_id` 在新代重发，不产生第二条命令。旧代的迟到回执只补历史，不覆盖新代当前投影，也不触发再次执行。

**去重窗口**至少覆盖仍可能到达的有效重试。窗口外到达的同 `op_key` 命令按有效期与目标绑定拒绝。

## 7. 撤回

`bus_cancel` 是 Server 发给 Edge 的撤回意图，作用于**尚未确认宿主已开始**的命令。是否撤回由 Edge 按实际状态裁决：

| Edge 回报 | 含义 | Server 处理 |
| --- | --- | --- |
| `cancelled` | 尚未入箱，或已入箱未交付宿主 | 标 `cancelled`，计入 `last_resolved_seq` |
| `already_started` | 宿主已开始或已产生副作用 | 撤回未生效。不改投递阶段；界面只显示「撤回未生效，宿主已开始」。要继续停止须另发针对 `run_id` + 代次的 `run.cancel`，受理后才显示「已请求取消，等待宿主确认」 |
| `unknown` | 无法判定 | `attempt_outcome = uncertain`，等待原生证据 |

Server 不得仅凭"没收到 ACK"宣布撤回成功。

## 8. 有效期与留存

| 对象 | 有效期 | 留存 |
| --- | --- | --- |
| 批准、拒绝、停止 | 目标结束、被撤销或代次失效时立即失效 | 决定留审计 |
| 待接手事项（`member_tasks`） | 跨班次有效，默认 30 天，租户可配 | 完成后按审计策略 |
| `run.request` | 默认 72 小时，租户可配 | 至多覆盖补传窗口 |
| 材料交付 `del_` | 按发布时承诺的领取期限，默认 7 天 | 公共基线按租户策略长期保留 |
| 审计与去重记录 | — | 至少覆盖最大重试窗口，默认 30 天 |
| 过期、撤回、跳过记录 | — | 保留至审计窗口，确保能回答"为什么没送到" |

租户策略只能收紧，不能放宽平台上限。台账以持久记录为准；界面倒计时只是提示。

## 9. 输入权与代次

同一原生会话的外部输入必须有单一所有者。

- `generation` 是正整数，绑定变更时递增：接管、释放、宿主重启后重新接续、撤权。
- 接管先释放原持有者，再授予新持有者并递增代次。onexd 在实际写入前核对代次；旧代次返回 `conflict` + `stale_generation`。
- 互斥范围落在具体会话或冲突资源；同一设备上的其他独立会话可以同时工作。
- 只能串行的 TUI 不得并行注入。宿主无法协调原生键盘输入与外部写入时，明确给出三种状态之一：只读、待本机接管、可新开关联会话。

## 10. 授权

复用平台、租户、组、个人的能力合同链，补上空间成员、材料范围与具体执行动作的授权。分级沿用[工作项契约](work-item.md)第 4 节（正式契约部分）：

- L0 读：Agent 可直接查询本人可见范围。
- L1 本人范围写：本人或本人的 Agent；首次预授权后可常驻，授权随会话结束或工作项状态转移失效。
- L2 跨人写：派工给他人、改收件人、改受众、批预算、签收。**Agent 只能起草**，每次需人工确认。

跨人派工分四步留痕，每步可查：

1. Agent 起草（`work.assign` 草稿，L2）；
2. 人批准派发（签发 `command_id`）；
3. 接收方接手（`member_tasks` 领取记录）；
4. 接收方选择设备并启动（生成 `edge_launch`）。

每个远程运行注明发起人、执行身份、费用归属与预算预留。配额不足时，在目标机器启动前给出可处理原因。

## 11. 状态机

**目标投递**

```
queued ──bus_ack──► edge_received ──evidence──► session_received
   │                     │
   ├──expire──► expired  ├──attempt_failed──► failed
   ├──cancel──► cancelled└──lost_response──► attempt_outcome=uncertain（stage 不变）
   └──skip────► skipped
```

**运行**

```
requested ──launch──► starting ──host_ready──► running ──waiting_input──► running
    │                    │                       │
    └──expire──► expired └──fail──► failed       ├──ended──► ended
                                                 ├──cancel_requested──►（等待宿主回执）
                                                 └──host_confirmed_cancel──► cancelled
```

`cancel_requested` 不是终态。`cancelled` 只在宿主确认后成立。

**材料**

材料对象与修订归[工作项契约](work-item.md)第 2.5 节。发布产生不可变 `del_`，每接收者一行领取记录：

```
material_revision ──publish──► del_（available_until）
                                   │
        ┌──────────────────────────┼──────────────────────────┐
        ▼                          ▼                          ▼
   claim(user A)=verified     claim(user B)=notified     claim(user C)=failed
```

一份 `del_` 的整体状态不因某个接收者变化。业务验收另绑工作项、交付版本、验收人与标准。

## 12. 错误映射

沿用 `errors.md`，本契约新增 `not_applicable`（409）。四类失败的映射：

| 情形 | HTTP | WS / IPC / MCP |
| --- | --- | --- |
| 设备未协商所需能力 | 409 `unsupported_capability` | 同码，仅用于连接协商 |
| 宿主不支持该动作 | 409 `not_applicable`，`detail.capability` | 同码 |
| 当前状态不允许（代次、目标、重复） | 409 `conflict`，`detail.reason` | 同码 |
| 权限不足 | 403 `forbidden` | 同码 |
| 对象不存在或无权知道存在 | 404 `not_found` | 同码 |
| 命令过期 | 410 `expired` | 同码 |

`detail.reason` 取值：`duplicate_content`、`stale_generation`、`stale_impact`、`target_mismatch`、`already_claimed`、`already_processed`、`already_decided`。

`not_applicable` 必须用 `detail.reason` 区分两类原因，避免 H5 给出错误提示：

| 原因 | 含义 | H5 文案 |
| --- | --- | --- |
| `host_unsupported` | 宿主本身没有这个动作 | 「当前 Agent 不支持该操作」+ `detail.capability` |
| `migration_restricted` | 迁移期只开放旧模型可表达的子集 | 「迁移期间暂不可用，升级后开放」+ `detail.capability`、`detail.phase` |

## 13. 数据落点

```sql
CREATE TABLE bus_streams (
  device_id TEXT NOT NULL,
  gen INTEGER NOT NULL,
  last_assigned_seq INTEGER NOT NULL DEFAULT 0,
  last_resolved_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, gen)
) STRICT;

CREATE TABLE bus_commands (
  id TEXT PRIMARY KEY,                 -- cmd_
  tenant_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  op_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_json TEXT NOT NULL,
  space_id TEXT NOT NULL,              -- spc_
  workspace_id TEXT,                   -- wsp_；member 目标可空
  cave_id TEXT,
  workflow_json TEXT,
  input_json TEXT NOT NULL,
  reply_to_json TEXT,
  reservation_id TEXT,
  expires_at TEXT NOT NULL,
  retry_of TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, sender_id, op_key)
) STRICT;

CREATE TABLE bus_deliveries (
  id TEXT PRIMARY KEY,                 -- tdl_
  command_id TEXT NOT NULL REFERENCES bus_commands(id),
  device_id TEXT NOT NULL,
  stream_gen INTEGER NOT NULL,
  stream_seq INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN
    ('queued','edge_received','session_received','failed','expired','cancelled','skipped')),
  attempt_outcome TEXT NOT NULL DEFAULT 'none'
    CHECK (attempt_outcome IN ('none','ok','uncertain','failed')),
  evidence_source TEXT CHECK (evidence_source IN
    ('hook','native_record','host_ack','device')),
  uncertain_reason TEXT,
  skip_reason TEXT,
  last_evidence_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (device_id, stream_gen, stream_seq)
) STRICT;

CREATE TABLE bus_receipts (
  id TEXT PRIMARY KEY,
  target_delivery_id TEXT NOT NULL REFERENCES bus_deliveries(id),
  stage TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (target_delivery_id, stage, evidence_hash)
) STRICT;

CREATE TABLE bus_member_targets (
  command_id TEXT PRIMARY KEY REFERENCES bus_commands(id),
  member_id TEXT NOT NULL,
  member_task_id TEXT NOT NULL REFERENCES member_tasks(id),
  delivered_at TEXT NOT NULL,
  claimed_at TEXT,
  UNIQUE (member_task_id)
) STRICT;

CREATE TABLE material_deliveries (
  id TEXT PRIMARY KEY,                 -- del_
  material_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  available_until TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (material_id, revision)
) STRICT;

CREATE TABLE material_claims (
  delivery_id TEXT NOT NULL REFERENCES material_deliveries(id),
  user_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('notified','claimed','verified','failed','expired')),
  claimed_at TEXT,
  verified_at TEXT,
  detail_json TEXT,
  PRIMARY KEY (delivery_id, user_id)
) STRICT;

CREATE INDEX bus_deliveries_by_stage ON bus_deliveries(device_id, stage);
CREATE INDEX bus_commands_by_sender ON bus_commands(sender_id, created_at DESC);
```

`bus_receipts.target_delivery_id` 指向 `tdl_`；信封里的 `delivery_id` 指向 `del_`，两者不同名不同表。

## 14. 与现有实现、迁移的关系

| 现有 | 处理 |
| --- | --- |
| `edge-ws` 的 `events` / `usage` / `ack_seq` | 不变。总线使用独立帧 |
| `agent_state` | 保留为生命周期提示；运行状态以 `run_report` 为准 |
| `member_tasks` 系列 | **复用**为成员收件与纯人工路径；保留正文读取审计 |
| `task_delegations` | 本契约的 `run.request` 与其语义重叠；按迁移计划收敛，不在本契约内定义删除 |
| `.lntn` 本地绑定 | 不变；`cave_id` 的本地来源仍是最近 `.lntn/binding.json` |
| `member_tasks → work_items` | 迁移已启动，方案见 `docs/plan/work-item-migration.md`；本契约不重复迁移指令 |

## 15. 协议帧

**Server → Edge**

| type | 字段 | 作用 |
| --- | --- | --- |
| `bus_deliver` | `id`、`stream`、`commands[]`（每项含 `command_id`、`target_delivery_id`、`stream_seq`、`command`；墓碑条目另带 `tombstone: true`） | 批量投递；`id` 供 Edge 在 `bus_ack.re` 回填，`target_delivery_id` 是 Server 签发的 `tdl_`，Edge 回 ACK 时原样带回 |
| `bus_cancel` | `command_id`、`reason` | 撤回尚未开始的命令 |
| `instance.query` | `id`、`command_id`、`generation` | 崩溃恢复时询问本机是否已有该命令的实例（C3） |

**Edge → Server**

| type | 字段 | 作用 |
| --- | --- | --- |
| `bus_ack` | `stream`、`acked_seq`、`ids[]`、`digest`、`re` | 设备入箱确认 |
| `bus_cancel_result` | `command_id`、`outcome`（`cancelled`/`already_started`/`unknown`） | 撤回裁决 |
| `bus_receipt` | `command_id`、`stage`、`instance_id?`、`session_id?`、`generation?`、`source`、`evidence` | 原生阶段回执 |
| `run_report` | `run_id`、`event_id`、`revision`、`state`、`cancel_requested?`、`instance_id?`、`session_id?`、`generation?`、`evidence`、`at` | 运行状态变更；服务端按 `revision` 取最大，`event_id` 去重 |
| `instance.query.result` | `re`、`status`（`starting`/`running`/`not_found`） | 应答 `instance.query`；`re` 回填请求的 `id` |

`instance.query` 只用于 C3 恢复，不能用来推断送达或执行成功：`starting`/`running` 表示本机确有针对该 `command_id` 与本代次的实例，恢复时按已有实例续报，不重启；`not_found` 表示查不到，服务端只能据此把阶段记为 `uncertain`，同样不重启。查询本身不推进 `last_resolved_seq`，也不产生回执。

旧 Edge 不声明 `bus_v1` 时，Server 不下发 `bus_deliver`，也不把它计入可投递目标。

## 16. 明确不做

- 不用 `ack_seq` 表达业务消费。
- 不用设备在线推断会话可接收。
- 不用路径、标题或最近活动推断目标。
- 不把流程状态写进总线。
- 不在总线内传输材料字节。
- 不让成员目标伪造设备或运行。
- 不为兼容旧稿保留五元组的通用形式；五元组只用于 `native_session` 一个动作。

## 17. 联合验收用例

每条都要求 Server、Edge、客户端对**同一次操作**给出相同的目标、状态与副作用次数。结构验证（DDL 载入 SQLite）不等于通过本表。

| # | 场景 | 通过判据 |
| --- | --- | --- |
| A1 | H5 首次启动，回包丢失，用同一 `op_key` 再提交 | 一个 `command_id`、一次启动、一笔预留；第二次返回首次结果 |
| A2 | 同一 `op_key`，内容不同 | `conflict` + `duplicate_content`；保留首份，不产生第二次启动 |
| B1 | 41 已执行、ACK 丢失、撤回请求到达、42 已分配、41 原生证据迟到 | 按 §6.1 四个结论；41 最终 `session_received` 而非 `expired` |
| B2 | 41 从未下发即过期，42 有效 | 41 标 `skipped` 并随 42 发墓碑；Edge 的 `acked_seq` 能越过 41；41 不显示"已执行" |
| B3 | 同一 `op_key` 在换代前后到达 | 同一 `command_id`；旧代迟到回执不覆盖新代，不重复执行 |
| C1 | 命令映射完成、预留未建时崩溃 | 恢复后沿原 `command_id` 补预留并启动，不重签命令 |
| C2 | 预留已建、宿主未启动时崩溃 | 复用原预留；预留已失效则 `failed/reservation_lapsed`，要求新 `op_key`，不静默启动 |
| C3 | 宿主已启动、回执未保存时崩溃 | 查到实例即回报 `starting`/`running`；查不到则 `uncertain`，不重启 |
| D1 | 首次 `result.submit` 成功、响应丢失，同 `submit_key` 重发 | 返回原 `receipt_id`，只有一个 `del_` |
| D2 | 改一句摘要、仍写 `revision=1` | `conflict` + `already_submitted`；改成 2 才生成第二版 |
| E1 | 手机同意与桌面拒绝同一 `apr_`，随后宿主重启 | 唯一有效决定；另一入口看到 `already_decided` 与真实决定；新实例不复用旧批准 |
| E2 | `instance.stop` 前预览影响，执行时会话集合已变 | `conflict` + `stale_impact`，要求重新预览 |
| F1 | 给没有 Edge 的成员派工并签收 | 走 `member_tasks`，无设备、无流序号、无模型用量 |
| F2 | 同一 `del_` 发三人：一人通过、一人离线、一人校验失败 | 一份不可变交付，三条独立领取记录 |
| G1 | 目录移动、同名目录、第二台设备加入同一 `space_id` | 历史仍在原 `space_id`；位置按新绑定更新或新建；同名目录不串 |
| H1 | 没有洞天插件的普通目录 | 仍能按 `space_id` 组织多 Agent 会话；粗粒度状态可见 |

A/C/D 三组必须有自动化用例；B 组必须有一份保留的逐帧日志；E/F/G/H 可先做端到端脚本。
