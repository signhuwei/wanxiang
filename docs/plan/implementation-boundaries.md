# 实现边界：P1 跨端投递三条线

2026-12-09 起草。基线 `232aa86`。依据 [csi-bus v0.2](../contracts/csi-bus-v0.md)、[onexd-api v0.1](../contracts/onexd-api.md)、[work-item-migration](work-item-migration.md)。

当前窗口只负责架构、契约定稿与验收；三条实现线各开新窗口。本文是派工依据，不是契约。

## 0. 先认账：已有实现

下面这些在本文之前已经落地，边界是**在既有模块上增量**，不是重起炉灶：

| 位置 | 提交 | 内容 |
| --- | --- | --- |
| `server/migrations/tenant/041_work_items.sql` | `0249bc2` | `work_items` 建表并回填旧任务 |
| `042_work_item_locations.sql` | 同上 | 位置绑定与原子签出索引 |
| `043_work_item_blocks.sql` | 同上 | `blocked` 原因的追加表 |
| `044_materials.sql` | 同上 | 带受众与修订的材料 |
| `045_work_item_usage.sql` | 同上 | `task_delegations.work_item_id` 与用量索引 |
| `046_task_reservations.sql` | `2257444` | 预留并入租约预算与幂等键 |
| `047_session_messages.sql` | 同上 | Agent 会话间消息 |
| `048_material_roles.sql` | `8b4141a` | 材料增加 `memory` 角色 |
| `server/src/work-items.ts` | — | 路由、状态转移、`readiness` |
| `server/src/task-delegations.ts` / `task-reservations.ts` | — | 委派与预留 |
| `server/src/edge-work-actions.ts` | — | 设备侧工作动作 |

新契约要求的 `bus_*`、`spc_`、`material_deliveries/claims`、`apr_` 尚无对应表。它们从 `049` 起新增。

## 1. 三条线

### 1.1 Server 线（`server/`）

**负责：**

- 总线状态机与持久化：`bus_commands`、`bus_deliveries`、`bus_receipts`、`bus_streams`、`bus_member_targets`、`material_deliveries`、`material_claims`、`spaces`、`approvals`。
- 跨设备/跨人命令的**签发**与 `op_key` 映射（csi-bus §2.1）；预留的签发与记账（§2.2），复用 `task-reservations.ts` 的存储，不建第二本预留账。
- 流分配与游标：`last_assigned_seq` / `last_resolved_seq`、墓碑、换代重绑（§6）。
- 成员收件：复用 `member_tasks`，`bus_member_targets` 只做关联（§3）。
- H5 与 Desktop 的 HTTP 面：`/v1/work-items`、`/v1/inbox`、`/v1/approvals`、`/v1/runs`、`/v1/materials`。
- `readiness` 与授权分级（L0/L1/L2）。

**入口模块：** `server/src/work-items.ts`、`task-delegations.ts`、`task-reservations.ts`、`edge-work-actions.ts`、`lntn/*`、`api.ts`。

**不得做：**

- 不根据"没收到 ACK"推断撤回成功或执行失败。
- 不把 `last_resolved_seq` 当送达或执行（csi-bus §6）。
- 不在 P2 期间写入旧模型表达不了的工作项（迁移计划 §3）。
- 不解析宿主私有输出格式；那属于 Edge。

### 1.2 Edge 线（`edge/onex-core`、`edge/onexd`、`edge/onex-cli`）

**负责：**

- 接收 `bus_deliver`（含墓碑）、持久入箱、`bus_ack`（`acked_seq` + `ids` + `digest`）。
- 宿主证据采集与 `bus_receipt`：hook、`native_record`、`host_ack` 三类白名单；`.lntn/state.json` 与进程只用于展示。
- 撤回裁决：`bus_cancel_result` 的 `cancelled` / `already_started` / `unknown`。
- 输入权与代次：写前核对 `generation`；`run_report` 的 `event_id` + `revision`。
- `apr_` 批准句柄的本地绑定、`instance.impact` 预览、`instance.stop` 的 `impact_revision` 复核。
- `result.submit` 的三身份：`submit_key` / `deliverable_revision` / `content_hash`。
- 本机 `op_key` 映射；跨设备时上送 Server 签发。

**入口模块：** `edge/onex-core/src/ws.rs`、`daemon.rs`、`ipc.rs`、`lntn.rs`、`transport.rs`、`run_lock.rs`；`edge/onexd`；`onex-cli`。

**不得做：**

- 不自行创建额度或预留；只核对 Server 的 `reservation_id`。
- 不用启发式写回执、计账本、推进阶段。
- 不自签跨设备 `command_id`；不重复启动已存在实例（csi-bus §2.2 第三个窗口）。
- 不把 `session_messages`（047，Agent 间聊天）当作总线消息。

### 1.3 Desktop / H5 线（`server/web/`、`desktop-ui/`）

**负责：**

- 控制面：我的 Edge 列表、实例与运行状态、收件箱、材料领取、审批页。
- 状态文案按 csi-bus §5 的阶段表显示；`uncertain` 显示「已到设备，原会话接收待核」之类，不显示完成。
- 「重发」与「重新跑一次」两个按钮，分别对应同 `op_key` 与新 `op_key`。
- 撤回只显示「已请求取消，等待宿主确认」，直到 `bus_receipt`/`run_report` 证明结束。
- `instance.stop` 先展示 `instance.impact` 的影响范围与 `impact_revision`。
- 审批页只用 `apr_` 句柄；`request_id` 不作为跨端地址。

**入口：** `contracts/desktop-ui/IPC.md` 的 `desktop_call` 投影；HTTP `/v1`。

**不得做：**

- 不用路径、标题、最近活动推断目标。
- 不在无 `effective` 证据时显示"已生效"。
- 不缓存并复用其他用户的审批或收件。

## 2. 接缝

| 接缝 | 权威方 | 另一侧怎么拿 | 契约 |
| --- | --- | --- | --- |
| `command_id` | 见 §2.1 规则：跨设备 Server，纯本机 onexd | HTTP 响应 / IPC 返回 | csi-bus §2.1 |
| `reservation_id` | Server | 命令受理响应带回，onexd 只读核对 | csi-bus §2.2 |
| `bus_*` 帧 | Server 发、Edge 回 | WS | csi-bus §15 |
| onexd 方法 | Edge | IPC；H5 经 Server 转发 | onexd-api §3 |
| 收件 | Server（复用 `member_tasks`） | HTTP `/v1/inbox`；onexd `inbox.list/ack` | csi-bus §3、onexd-api §3.6 |
| 审批 | Edge 签发 `apr_`，Server 转发 | HTTP `/v1/approvals/:id`；IPC | onexd-api §3.5 |
| 材料领取 | Server | HTTP；`del_` + 每接收者一行 | csi-bus §11 |

## 3. 数据归属

| 表 | 唯一写入方 | 备注 |
| --- | --- | --- |
| `work_items`、`work_item_locations`、`work_item_blocks` | Server | 已有 |
| `materials`、`material_audiences`、`material_readers` | Server | 已有；新增 `del_`/claims 也归 Server |
| `bus_commands`、`bus_deliveries`、`bus_receipts`、`bus_streams`、`bus_member_targets` | Server | 新增 049+ |
| `spaces`、`space_workspaces` | Server | 新增；`space_id` 的唯一来源 |
| `approvals` | Server 存转发视图；**绑定事实由 Edge 持有** | `apr_` 落库需两侧一致 |
| `member_tasks` 及其 deliveries/receipts | Server | 迁移期仍是权威 |
| 本机实例、会话、运行、证据 | Edge | 不发回 Server 全量，只发回执与状态 |

## 4. 与既有实现的五处对齐（开工前必须先处理）

1. **预留形态。** `046` 把预留放进 `idempotency`，scope 是 `task.reserve:<device_id>`，key 是 `request_id`。总线要求按 `command_id` 找预留。做法：在 `task-reservations.ts` 增加 `command_id` 索引或映射列，**不新建第二本预留账**，避免同一笔额度被记两次。
2. **`task_delegations.work_item_id` 已存在。** 迁移计划里「P2 前不动」的表述已过时，按实际写：已加列、已建索引，回填按 P0.5 执行。
3. **`session_messages`（047）不是总线消息。** 它是 Agent 会话间聊天，不经 `bus_commands`，也不产生投递阶段。两者在 UI 上可并列，在数据上不合并。
4. **材料缺交付层。** `044` 只有 `materials` + 受众；csi-bus 要求的 `material_deliveries`、`material_claims` 需新增迁移。
5. **`space_id` 无落点。** 现有 `workspaces` 是物理位置。需要新增 `spaces` 与 `space_workspaces`，否则信封里的 `space_id` 无处校验。

## 5. 迁移编号

- 新增迁移从 `049` 起，**不修改 041–048**。
- 每个迁移文件头部写明对应的契约章节与回退条件。
- 建表顺序：`spaces` → `space_workspaces` → `bus_*` → `material_deliveries/claims` → `approvals`。

## 6. 分阶段

| 阶段 | 内容 | 依赖 | 可并行的判据 |
| --- | --- | --- | --- |
| W1 | Server：049–053 迁移、签发与预留映射、`/v1` 读接口、流分配 | 无 | 先用固定 fixture 回放 §6.1 |
| W2 | Edge：`bus_deliver`/墓碑/`bus_ack`、证据与回执、撤回裁决、代次 | W1 的帧格式冻结 | 可用本地假 Server |
| W3 | Desktop/H5：控制面、收件箱、审批页、影响预览、两键区分 | W1 的 HTTP 面 | 可用静态 fixture |
| W4 | 联调：csi-bus §17 的 B/E 组 | W1–W3 | — |

D 组（`result.submit`）在 W2 与 W4 之间；A/C 组由 W1+W2 共同覆盖。

## 7. 验收分工

| 组 | 主责线 | 配合线 | 通过方式 |
| --- | --- | --- | --- |
| A1/A2（幂等与重发） | Server | Edge、H5 | 自动化 |
| B1–B3（游标、墓碑、换代） | Server | Edge | 自动化 + 保留逐帧日志 |
| C1–C3（三个中断窗口） | Server | Edge | 自动化（注入崩溃点） |
| D1/D2（提交身份） | Edge | Server | 自动化 |
| E1/E2（审批与影响） | Edge | H5、Server | 端到端脚本 |
| F1/F2（成员与材料） | Server | H5 | 端到端脚本 |
| G1/H1（space 与无洞天） | Server | Desktop | 端到端脚本 |

## 8. 跨线规则

1. `contracts/` 与 `docs/plan/` 只由本窗口（架构线）改；实现线发现问题发信，不直接改。
2. 实现线与契约不一致时，先按契约写，代码标 `// CONTRACT-PENDING` 并发信；不要自作主张改语义。
3. 每条线只改自己的目录：Server 线 `server/src/`、`server/migrations/`、`server/test/`；Edge 线 `edge/`；UI 线 `server/web/`、`desktop-ui/`。
4. 测试命令：Server `bun test`、`bun run typecheck`；Edge `cargo test -p onex-core`、`cargo build`。新增用例按 §7 的分组命名，例如 `bus_cursor_41_42`。
5. 不把结构探针（SQLite 建表）当成联合用例通过；两者在报告里分开写。
