# C-Si-Bus 投递契约 v0

2026-12-09 起草。基线 `232aa86`。本文定义跨端投递的消息、命令、目标、回执与补传语义。Server、onexd、Desktop、CLI、灵通 H5 与 MCP 工具共同实现本契约。设计依据见 `docs/plan/version-baseline.md` 与《OneX 0.2.x 整体设计》第 3、3.1、3.2、5 节。

## 1. 定位与边界

C-Si-Bus 是 OneX Core 的跨端投递能力，承载人到人、人到 Agent、Agent 到人、Agent 到 Agent 的定向消息、命令与回执。

**它负责：**

- 按目标投递一条消息或命令，并记录每一段可证实的回执。
- 断线期间的持久排队、重连补传与去重。
- 目标设备、实例、会话与代次的精确寻址。
- 有效期与留存期分别裁决。

**它不负责：**

- 业务流程、阶段、责任与验收。这些属于共工（`gonggong`）。
- 模型流量。模型请求继续由本机直接发往上游。
- 大文件字节。材料与 bundle 走制品存储的 HTTP 上传下载，总线只送通知与引用。
- 群聊、已读回执、@所有人。总线没有会话流的概念。
- 终端注入本身。能否向原生会话写入由 onexd 按宿主能力决定。

## 2. 身份

| 对象 | 前缀 | 含义 |
| --- | --- | --- |
| 工作空间 | `wsp_` | 设备 + 规范路径摘要。跨设备时是逻辑空间 |
| 消息 | `msg_` | 一段内容：通知、任务说明、结果摘要 |
| 命令 | `cmd_` | 一次操作意图。一条消息对一个目标产生一条命令 |
| 目标投递 | `tdl_` | 命令 × 目标安装实例的投递记录 |
| 材料交付 | `del_` | 不可变的材料清单（文件、bundle、摘要） |
| 运行 | `run_` | 一次真正的执行尝试 |
| 实例 | `ins_` | onexd 启动的受管 Agent 实例 |
| 会话 | `ses_` | OneX 会话，等于 `UUIDv5(device_uuid_ns, "<agent>:<native_id>")` |

约定：

1. `cmd_` 是幂等键。同一 `command_id` 同内容返回首次结果；同 ID 不同内容返回 `conflict`，`detail.reason = "duplicate_content"`，保留首份。
2. 新的尝试必须是新的 `command_id`，并可用 `retry_of` 指向前次。界面把"重发"和"重新跑一次"当作两个动作。
3. 发送人与租户由认证连接补全，不采信载荷中的自称。
4. 一对多时，一条消息发布一份材料（一个 `del_`），对每个目标各建一条 `tdl_`，状态彼此独立。

## 3. 按动作确定目标

| 动作 | `target.kind` | 必需目标与前置 | 回执应证明 |
| --- | --- | --- | --- |
| `work.assign` | `member` | 成员、事项或消息、材料、`reply_to` | 收件箱已登记；成员实际接手另留痕。纯人工协作可以全程无 Agent |
| `run.request` | `edge_launch` | 获准的安装实例、该机的工作位置、宿主类型、输入版本、预算 | onexd 已登记并启动受管实例，返回 `instance_id`；原生会话身份在宿主建立后绑定 |
| `session.append` | `native_session` | 成员、安装实例、实例、原生会话、当前代次 | 该会话有证据接收了这一条输入 |
| `run.cancel` | `run` | `run_id` 及有效实例代次 | 目标运行实际结束 |
| `instance.stop` | `instance` | `instance_id` 与代次，并显示影响范围 | 目标实例实际结束 |
| `approval.decide` | `run` 或 `instance` | 仍待决的原生请求 ID | 目标宿主实际采用该决定 |
| `material.accept` | `material` | 事项、`delivery_id`、验收标准、有权的验收人、预期修订 | 业务后端受理针对该版本的验收 |

`target` 的对象形状：

```json
{"kind":"edge_launch","edge_id":"dev_01J...","agent":"codex"}
{"kind":"native_session","member_id":"usr_01J...","edge_id":"dev_01J...","session_id":"ses_01J...","generation":7}
{"kind":"run","run_id":"run_01J...","generation":7}
```

`_01J...` 表示 ULID。服务端在持久化前校验目标是否存在、是否属于本租户、调用者是否有权。

## 4. 命令信封

```json
{
  "version": 1,
  "command_id": "cmd_01J...",
  "action": "run.request",
  "workspace_id": "wsp_01J...",
  "cave_id": "cav_01J...",
  "target": {"kind": "edge_launch", "edge_id": "dev_01J...", "agent": "codex"},
  "input": {
    "message_id": "msg_01J...",
    "delivery_id": "del_01J...",
    "instruction": "按 D1 的测试说明运行 Windows 验证，交回失败用例与日志。",
    "budget_milli": 500
  },
  "reply_to": {"workspace_id": "wsp_01J...", "edge_id": "dev_01J...", "session_id": "ses_01J..."},
  "workflow": {"instance_id": "wfi_01J...", "task_id": "tsk_01J..."},
  "expires_at": "2026-12-10T02:00:00Z",
  "retry_of": null,
  "created_at": "2026-12-09T09:00:00Z"
}
```

字段规则：

- `workspace_id` 必填。执行位置由目标实例上的绑定决定，Server 按规范路径摘要核对；命令中的路径不作为身份。
- `cave_id` 可空。有值时，Server 核对该成员、设备与该洞天的位置绑定。
- `input.instruction` 上限 16,384 个 UTF-16 单元。超出返回 `invalid`。
- `expires_at` 必填。过期后不再发起新的投送；已发生的副作用按原证据核对。
- `reply_to` 是逻辑返回地址。写回原会话前，按当前可验证的实例绑定决定能否写入。
- `workflow` 可空。只在共工已为该项工作启用流程时出现；总线不解释其语义，只随命令与回执原样透传，关联与校验由共工裁决。
- 设计稿中的 camelCase 字段与本契约逐项对应，传输层统一 snake_case。

## 5. 逐段回执

一段投递最多推进到下列阶段之一。每段保留命令 ID、目标、证据来源、观测时间与代次。

| 阶段 | 由谁、凭什么确认 | 面板文案 |
| --- | --- | --- |
| `accepted` | Server 核验发起身份与授权，持久保存命令与目标 | 已受理，等待 Windows 测试机 |
| `edge_received` | 目标安装实例的 onexd 将命令与去重信息持久入箱，并返回匹配的 `bus_ack` | 已到测试机，等待会话接收 |
| `session_received` | 目标宿主有能关联同一消息、原生会话与绑定代次的接收记录 | 会话 A 已接收 |

**不能作为消费证据的观察：** HTTP 200、PTY 写入成功、进程心跳、模型自述完成、结构化表单已保存。它们各自只能证明对应动作。

**`uncertain`。** onexd 已尝试写入、但在原生回执到达前掉线时，保留最后可信阶段并另记 `uncertain` 与原因。它不回退成 `accepted`，也不盲目重发。只允许两条出路：

1. 用同消息、同会话、同代次的原生证据核对后推进；
2. 由有权者发起新的 `command_id`。

超过有效期后停止新的投送。发现迟到的有效接收证据时补入历史，当前投影不倒退。

## 6. 补传与 ACK

事件与用量的 `ack_seq`（`edge-ws.md`「确认与保留」）保持不变。总线使用独立的投递流：

- 每条流由 `(tenant_id, device_id, stream_gen)` 唯一确定。设备重新注册或换发令牌时 `stream_gen` 递增，旧流不再接收新命令。
- 流内 `stream_seq` 单调递增、无空洞。

Edge 回 `bus_ack`：

```json
{"type":"bus_ack","stream":{"tenant_id":"ten_01J...","device_id":"dev_01J...","gen":3},
 "seq":41,"digest":"<ids 1..41 的 SHA-256>","re":"m42"}
```

规则：

1. 累计确认只跨过**已连续持久入箱**的记录。遇缺号时先补缺，或改用逐条回执。
2. 批量回执的范围与摘要必须对应确切的消息集合。摘要不符视为无效回执，Server 重发。
3. 这种回执**只表示设备入箱**，不表示宿主已消费。
4. 设备重连时先复核当前权限、目标代次与有效期，再补传。`stream_gen` 不匹配时，Server 重建流并从该设备最后确认处继续。
5. 去重窗口至少覆盖仍可能到达的有效重试。窗口外到达的同 ID 命令按有效期与目标绑定拒绝。

## 7. 有效期与留存

不再使用统一的 72 小时窗口。按对象分别裁决：

| 对象 | 有效期 | 留存 |
| --- | --- | --- |
| 批准、拒绝、停止 | 目标结束、被撤销或代次失效时立即失效 | 决定本身留审计 |
| 待接手事项 | 跨班次有效，默认 30 天，租户可配 | 完成后按审计策略 |
| `run.request` | 默认 72 小时，租户可配 | 至多覆盖补传窗口 |
| 材料交付 | 按发布时承诺的领取期限，默认 7 天 | 公共基线按租户策略长期保留 |
| 审计与去重记录 | — | 至少覆盖最大重试窗口，默认 30 天 |

租户策略只能收紧，不能放宽平台上限。台账以持久记录为准；界面上的倒计时只是提示。

## 8. 输入权与代次

同一原生会话的外部输入必须有单一所有者。

- `generation` 是正整数，绑定变更时递增：接管、释放、宿主重启后重新接续、撤权。
- 接管动作先释放原持有者，再授予新持有者并递增代次。onexd 在实际写入前核对代次，旧代次被拒，`detail.reason = "stale_generation"`。
- 互斥范围落在具体会话或冲突资源。同一设备上的其他独立会话可以同时工作。
- 宿主无法协调原生键盘输入与外部写入时，远程能力标为只读、待本机接管，或允许新开关联会话。三种情况分别显示，不合并成"不可用"。
- 只能串行的 TUI 不得并行注入。PTY 写入成功不代签结构化回执。

## 9. 授权

复用平台、租户、组、个人的能力合同链，补上工作空间成员、材料范围与具体执行动作的授权。分级沿用[工作项契约](work-item.md)第 4 节（正式契约部分）：

- L0 读：Agent 可直接查询本人可见范围。
- L1 本人范围写：本人或本人的 Agent；首次预授权后可常驻。
- L2 跨人写：派工给他人、改收件人、改受众、批预算、签收。**Agent 只能起草**，每次需人工确认。

每个远程运行注明发起人、执行身份、费用归属与预算租约。配额不足时，在目标机器启动前给出可处理原因。个人给自己的终端派工沿用已批准的执行范围。

## 10. 状态机

**目标投递**

```
queued ──edge_ack──► edge_received ──native_evidence──► session_received
   │                      │                                  │
   ├──expire──► expired   ├──attempt_failed──► failed        └──(终态)
   └──cancel──► cancelled └──lost_response──► uncertain ──evidence──► session_received
```

**运行**

```
requested ──launch──► starting ──host_ready──► running ──waiting_input──► running
    │                    │                        │
    └──expire──► expired └──fail──► failed        ├──ended──► ended
                                                  └──cancel──► cancelled
```

**材料交付**

```
preparing ──uploaded+verified──► available ──claimed──► claimed ──verify──► verified
     │                               │
     └──fail──► failed                └──expire──► expired
```

所有状态转移带预期修订。校验失败返回 `conflict`，原样重试返回已保存结果。

## 11. 错误码

沿用 `errors.md`，本契约新增：

| code | HTTP | 含义 |
| --- | --- | --- |
| `expired` | 410 | 命令已过 `expires_at`，不接受新的投送 |

以下使用现有 `conflict`，在 `detail.reason` 中区分：

| `detail.reason` | 含义 |
| --- | --- |
| `duplicate_content` | 同一 `command_id` 携带了不同内容 |
| `stale_generation` | 目标代次已失效 |
| `target_mismatch` | 命令目标与当前绑定不符 |
| `already_claimed` | 目标运行或实例已被新的尝试替代 |

能力缺失沿用 `unsupported_capability`，`detail.reason` 写具体宿主能力，例如 `native_session_input`。

## 12. 数据落点

租户库新增（迁移号开工时登记）：

```sql
CREATE TABLE bus_streams (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  gen INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id)
) STRICT;

CREATE TABLE bus_commands (
  id TEXT PRIMARY KEY,                 -- cmd_
  tenant_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_json TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  cave_id TEXT,
  input_json TEXT NOT NULL,
  reply_to_json TEXT,
  command_key TEXT NOT NULL UNIQUE,    -- 幂等键
  content_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  retry_of TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE bus_deliveries (
  id TEXT PRIMARY KEY,                 -- tdl_
  command_id TEXT NOT NULL REFERENCES bus_commands(id),
  device_id TEXT NOT NULL,
  stream_gen INTEGER NOT NULL,
  stream_seq INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN
    ('queued','edge_received','session_received','uncertain','failed','expired','cancelled')),
  uncertain_reason TEXT,
  last_evidence_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (device_id, stream_gen, stream_seq)
) STRICT;

CREATE TABLE bus_receipts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES bus_deliveries(id),
  stage TEXT NOT NULL,
  source TEXT NOT NULL,               -- hook / native_record / host_ack / device
  evidence_json TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;

CREATE INDEX bus_deliveries_by_stage ON bus_deliveries(device_id, stage);
CREATE INDEX bus_commands_by_sender ON bus_commands(sender_id, created_at DESC);
```

`bus_deliveries` 与材料交付 `del_` 分开存储。材料清单与访问范围见[工作项契约](work-item.md)第 2.5 节。

## 13. 与现有实现的关系

| 现有 | 处理 |
| --- | --- |
| `edge-ws` 的 `events` / `usage` / `ack_seq` | 不变。总线使用独立 `bus_deliver` / `bus_ack` 帧 |
| `agent_state` 帧 | 保留为生命周期提示。运行状态以 `run_report` 为准 |
| `member_tasks` 系列 | 保留。可作为共工后端候选；不在本契约迁移范围内 |
| `task_delegations` | 本契约的 `run.request` 与其语义重叠，P1 时按 `work-item.md` 第 6 节收敛 |
| `.lntn` 本地绑定 | 不变。`cave_id` 的本地来源仍是最近 `.lntn/binding.json` |

## 14. 协议帧

**Server → Edge**

| type | 字段 | 作用 |
| --- | --- | --- |
| `bus_deliver` | `commands[]`、`stream`、`seq` | 批量投递。Edge 持久入箱后回 `bus_ack` |
| `bus_cancel` | `command_id`、`reason` | 撤回尚未入箱的命令 |

**Edge → Server**

| type | 字段 | 作用 |
| --- | --- | --- |
| `bus_ack` | `stream`、`seq`、`digest`、`re` | 设备入箱确认 |
| `bus_receipt` | `command_id`、`stage`、`session_id?`、`generation?`、`source`、`evidence` | 原生阶段回执 |
| `run_report` | `run_id`、`state`、`session_id?`、`generation?`、`evidence`、`at` | 运行状态变更 |

三条帧都走现有管理连接。旧 Edge 不声明能力位时，Server 不下发 `bus_deliver`，也不把它计入可投递目标。

## 15. 明确不做

- 不用 `ack_seq` 表达业务消费。
- 不用设备在线推断会话可接收。
- 不用路径、标题或最近活动推断目标。
- 不把流程状态写进总线。共工拥有阶段与验收。
- 不在总线内传输材料字节。
- 不为兼容旧稿保留五元组的通用形式；五元组只用于 `native_session` 一个动作。
