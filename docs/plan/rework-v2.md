# OneX 第二轮大改造：方案

2026-12-06 起草。起点 `4ec86ba`（`deploy/colima-release` / `build/onex-0.1.0-rc68`）。
替换 `docs/plan/master-plan.md` 第 5 节的冲刺划分；第 1–4 节（目标、架构、数据层、仓库布局）继续有效。
实体与 API 见 `contracts/work-item.md`，验收见 `docs/plan/acceptance-standard.md`，
分工见 `docs/plan/parallel-workstreams.md`。

## 1. 一句话

把「一件工作」提升为一等实体，让**计量归位置、协作归工作项、授权归人**；
控制面与执行面接口分离但触发不分离。洞天保留身份，降为工作项的聚合视图与受众定义。

## 2. 诊断（每条都有代码或文档出处）

| # | 症状 | 机制性来源 | 证据 |
| --- | --- | --- | --- |
| 1 | 派一件事要 9 步、跨 2 台机器、5 个界面 | Agent 对控制面完全只读；写操作只能人敲 CLI | `cave_progress` 只查计数；`lntn_draft_inspect` 的 SKILL.md 写「该工具只读」；写操作只在 `onex-core/ipc.rs` 的 IPC 动词里 |
| 2 | 洞天的 token 开销统计是空的 | `usage` 表无 `workspace_id`/`cave_id`，只能经 `session → workspace → cave_workspace_bindings` 反推；一个 workspace 可绑多个 cave，归属歧义 | `001_initial.sql` 的 `usage` 定义；`git grep 'ALTER TABLE usage'` 无归属列 |
| 3 | 个人多设备、无洞天的工作无法单独计量 | 位置归属被塞进 `cave_workspace_bindings`，只有洞天视角 | `031_caves.sql:36` |
| 4 | 小洞天被迫用独立 `cave_id` 表达层级 | 层级只存在于 cave 实体 | `039_gngn_workspaces.sql` 的 `lntn_subcaves` |
| 5 | 滚动升级期多 Edge 协同断裂 | 能力位是硬门控，不协商就收不到新路由 | `contracts/routing-one-chain.md`「只协商原有能力的 Edge 继续接收…原生 Responses 路由」 |
| 6 | 交接期拒绝服务 | 换池时新请求返回 503 等待后继 | `contracts/routing-lease-gate.md` 本地新增段 |
| 7 | 余额耗尽的渠道仍在下发 | 60 s 轮询 | `channelExhaustedForRouting` + `routingPollMs = 60_000` |
| 8 | 两套预算体系在同一笔用量上对齐 | 租约 + `task_request_holds` 并列，三个触发器兜底 | `030_task_delegations.sql` |
| 9 | 跨端从没在真双机验过 | 验收在「一台 Apple Silicon Mac 上注册两个独立 Edge 身份」 | `docs/plan/lntn-foundation.md:60`；同文档 :19 / :62 自认待做 |
| 10 | 技能文档长达两页、Agent 把流程当仪式 | 技能里写的是合规清单而非动词 | `server/src/lntn/releases/1.2.0/SKILL.md` |
| 11 | 调研没生效 | 五家参考只有「可借鉴的实现」一节，每家一行，未进架构 | `docs/plan/workspace-return-infra.md` 末节 |

## 3. 目标模型

```
物理层  workspace   = device_id + 规范路径摘要      永远存在，永远单独计量
逻辑层  work_item   = owner + executor + 可选位置    永远存在，个人也多设备
协作层  cave        = 成员 + 模板 + 材料受众         可选，多人时启用
```

三条判定：

1. 没启用灵通的目录，仍是一个 `workspace`，仍产生独立的用量、费用、审计。
2. 洞天不创造新的计量单位；它是工作项的聚合与受众。
3. 同一 `workspace` 可在多个 `cave`，因此归属必须在写入时确定。

## 4. 阶段与出口条件

阶段的目标是**每一步都能独立交付并独立验收**，不追求一次到位。

### P0 基线冻结（1–2 天）

| 交付 | 出口条件 |
| --- | --- |
| 四份文档冻结（本文、`contracts/work-item.md`、验收标准、并行分工） | 用户签字；契约改动走 `contracts/` 独占规则 |
| 从 `4ec86ba` 切出 `feat/work-item-v2` | 干净工作树，`cargo test` / `bun test` 基线全绿 |
| 建立 L3 验收夹具骨架（两台真机脚本的空壳 + 设备注册） | 脚本能起两个 Edge 身份、两台设备各自上报一次用量 |

> **不**在 P0 合并本地那 6 处执行面改动。它们先搁置，理由见 §6。

### P1 计量主干与授权分级（约 1 周）

| 交付 | 出口条件 |
| --- | --- |
| `usage` 增加 `workspace_id`（必填）、`work_item_id`、`cave_id`；写入时确定 | 一笔真实用量在库里有完整归属；无法确定 workspace 时拒绝写入而非写零 |
| 个人工作空间视图：按 workspace 聚合会话、用量、费用 | 无洞天的目录能看到自己的费用；两台设备分别可见 |
| `actor = (user_id, agent_session_id, release_id)` 三级动作表 | L0/L1/L2 各有测试；L2 在 Agent 侧只能起草 |
| 能力位改为协商降级，不拒绝 | 同一份投影里新旧两种形状并存，旧 Edge 仍能收路由 |
| 余额剔除改为「失败即疑似耗尽，成功即恢复」，去掉 60 s 轮询 | 零轮询；一次失败后下一次成功即恢复资格 |
| 交接期不再返回 503：旧租约服务到自然到期，新请求直接领新租约 | 换池窗口内无 5xx |

### P2 工作项一等实体（约 2 周）

| 交付 | 出口条件 |
| --- | --- |
| `work_items` 建表；`member_tasks`、`lntn_drafts` 迁入 | 旧任务与草稿在新表可读，`status` 一一对应 |
| `task_request_holds` / `task_unstarted_requests` 删除，预算并入租约 `model_budgets` | 用量只有一个入口；三个触发器可删 |
| `cave_workspace_bindings` → `work_item_locations`（位置信息迁移）；`lntn_subcaves` 保留为洞天层级绑定，不迁入 `work_items.parent_id`（见 `work-item-migration.md §2.1`） | 工作项位置在 `work_item_locations` 可查；三级洞天层级通过 `lntn_subcaves` 读路径对齐通过验收 |
| `caves.excerpt` → `materials` + 受众 | 「私人宝地」「公共材料」在数据层可区分，读审计到位 |
| `GET /work-items/:id/readiness` | 派工前单次点名；所有派工测试第一步必须是它 |

### P3 触发打通与轻量互联（约 1 周）

| 交付 | 出口条件 |
| --- | --- |
| Agent 可触发 L1 动作（建草稿、提交给本人、在自己 workspace 启动） | 从 Agent 内完成一次「建→提交→启动」而不敲 CLI |
| 轻量会话互联：`list_sessions` / `read_session` / `send_session_message` + @点名 | 对方在跑时如实返回「还在跑」，不谎报完成 |
| 技能文档重写为动词表，不超过一页 | Agent 不再复述流程；同一任务 token 消耗可对比 |

### P4 移动端与材料（约 1 周）

| 交付 | 出口条件 |
| --- | --- |
| 移动端 HTML：只读 + 批准/拒绝/停止 | 402×874 真机浏览器验收；触摸目标 ≥ 44 px |
| 材料受众、私人宝地、项目记忆 | 越权读取被拒且无新增写入 |

## 5. 不做什么

- 不做常驻「管家 Agent」。
- 不让 Tooth 承载授权判断。
- 不做完整移动端 App / 小程序；先 HTML。
- 不做跨租户协作。
- 不为了对齐参考项目而放弃租约硬上限与待核对（这是 OneX 比 Paperclip 强的地方）。

## 6. 关于本地那 6 处未提交改动

它们（precharge failover、StreamMeter、`upstream_request` 协议头、多协议选择、
`desktop_bundle` 安装锁、余额剔除）在**执行面**是正确的，且三方合并证明可干净叠加到 `4ec86ba`。

但 P1 已经包含「余额剔除去轮询」，P2 会改动同一批文件。因此：

- **保留**：`precharge_rejected` 判定（402/403/429 + `executed:false && charged:false`）、
  `StreamMeter` 终态计量、`upstream_request` 的 `anthropic-version`/`anthropic-beta` 透传、
  多协议共用部署凭据、`flock` 安装锁。
- **时机**：在 P1 末尾、P2 开始前，作为一次独立提交摘入。不在 P0 做。
- **丢弃**：三个已被远端吸收的迁移（041/042/043）、`026_route_pool_device_capabilities`
  （逐字节相同）；`027_route_precharge_rejection` 重新编号到 `040+`（远端 tenant 已用到 039）。

## 7. 与旧计划的关系

| 旧 | 处理 |
| --- | --- |
| `master-plan.md` §1–4（目标、架构、数据层、布局） | 继续有效 |
| `master-plan.md` §5 冲刺划分 | 由本文 §4 取代 |
| `master-plan.md` §6 多进程分工 | 由 `parallel-workstreams.md` 取代 |
| `docs/plan/lntn-foundation.md` | 降为历史记录；其中「已验场景」作为回归用例保留 |
| `docs/plan/workspace-return-infra.md` | `workspaces` 部分升为 P1 主干；「可借鉴的实现」扩写为正式调研 |
| `contracts/http-api.md` 派工/洞天/草稿三节 | 实体部分由 `contracts/work-item.md` 取代，路径保留 |

## 8. 风险

| 风险 | 应对 |
| --- | --- |
| P2 的迁移量大，旧数据形态多 | 每个租户库先在副本上演练；迁移前后比对会话数、事件数、费用、未关联比例 |
| 工作项取代任务/草稿会改动管理端页面 | 页面按 `actions[]` 渲染布局不变，只换数据源；P2 期间双写期一周 |
| 两台真机的验收依赖设备资源 | L3 夹具先用同一台机两个独立系统用户 + 独立 ONEX_HOME 起步，L4 再上物理双机 |
| Agent 触发控制面带来误操作 | L2 永远单次人工确认；L1 授权随会话失效；全部写操作带 revision |
