# 工作项迁移计划

2026-12-09 起草。基线 `232aa86`（0.2.x 开发线）；生产基线 `4ec86ba` 见 `version-baseline.md`。

本计划承接契约评审第 7 条与三项裁决之一「迁移同步启动」。它取代 `contracts/work-item.md` §6 的旧迁移表——那份是设计草案，不具契约效力。

## 1. 结论先行

**不删表，不换名，不并行跑两套语义。** P1 先把 `work_items` 作为**新增读模型**与 `member_tasks` 并存，写入只走 `member_tasks`，读取按开关分流；P2 才把写入切到 `work_items`，`member_tasks` 降为只读历史。任何一步都可停、可退。

理由：`member_tasks` 已在生产（`4ec86ba`）承载 Web 端人对人派工，P1 的 P0 契约还没有实现。同一发布里既改协议又删表，回退就没有落点。

## 2. 迁移对象与不迁移对象

| 旧对象 | 处理 | 阶段 |
| --- | --- | --- |
| `member_tasks` | 保留。新增 `work_items` 读模型；`bus_member_targets` 继续引用 `member_tasks` 原主键 | P1 读并存 |
| `member_task_deliveries` / `member_task_receipts` | 保留。视图映射到 `work_item_deliveries` / `work_item_receipts` | P1 |
| `lntn_drafts` | **不迁移**。它承载的是"灵通草稿"，不是已提交工作项；按 §2.2 只映射为 `draft` 状态的候选来源 | P2 起评估 |
| `lntn_subcaves` | **不迁移**。评审已指出它可能承载个人工作位置与受众，不能仅凭 `parent_id` 恢复 | 待确认 |
| `task_delegations` | 语义并入 `run.request` + 租约；表保留至 P2 | P2 |
| `task_request_holds` | 保留至 P2，由 `op_key` 幂等键吸收后再删 | P2 |
| `task_unstarted_requests` | 同上 | P2 |
| `cave_workspace_bindings` | 保留。`work_item_locations` 是新增，不是替换 | P2 |
| `usage.workspace_id` | 加列、回填，**先于**任何读模型上线 | P0.5 |
| `caves.excerpt` | 保留。`materials` 是新增 | P2 |

## 3. 阶段

### P0.5 加列与回填（无协议变化）

1. `ALTER TABLE usage ADD COLUMN workspace_id/work_item_id/cave_id`，全部可空。
2. 回填 `usage.workspace_id`：按 `session → workspace_locations` 命中；**命中多行的一律留空并进待归属桶**，不猜。
3. 回填期间新用量双写：设备上报时带 `workspace_id`，缺失则拒绝该笔（`invalid` + `detail.fields=["workspace_id"]`）。
4. 验收门：`usage` 中无法归因的行数只降不升；`SELECT count(*) FROM usage WHERE workspace_id IS NULL` 有基线快照。

### P1 读模型并存（bus v1 同期）

1. 建 `work_items` 全表与索引（`work-item.md` §2.2 的 DDL，含 CHECK）。
2. 一次性回填：`member_tasks` → `work_items`，ID 映射见 §4。
3. 读路径加开关 `work_item_read_mode = legacy | mirror | v2`：
   - `legacy`：只读旧表（默认，可随时回退）。
   - `mirror`：读旧表，同时读新表做**影子比对**，差异进 `work_item_mirror_diff` 表，不影响响应。
   - `v2`：读新表。
4. 写入一律走旧表；新表由触发器或应用层同事务双写（二选一，选应用层，理由见 §5）。
5. `bus_member_targets.member_task_id` 继续指向 `member_tasks`。契约允许它这么做，见 csi-bus v0.1 §13。
6. 验收门：`mirror` 模式下连续 7 天、覆盖全部状态转移的比对零差异，才允许租户级切 `v2`。

### P2 写入切换

1. 按租户灰度：`work_item_write_mode = legacy | v2`。
2. `v2` 写入 `work_items`，同事务写 `member_tasks` 兼容行（反向双写），供尚未升级的 Web 与 H5 读。
3. 旧写入入口（`POST /member-tasks/*`）转成 `work_items` 的适配层，不再直接写表。
4. 验收门：灰度租户 14 天无回退请求；`member_tasks` 兼容行与新表一致率 100%。

### P3 收敛

1. 停止反向双写。
2. `member_tasks` 标只读；保留 90 天供审计与对账。
3. 之后单独评审是否删表。**不在 P1/P2 的任何发布中删表。**

## 4. ID 映射

| 旧 | 新 | 规则 |
| --- | --- | --- |
| `member_tasks.id`（`mt_`） | `work_items.id`（`wi_`） | **保留原值换前缀**：`mt_01JABC` → `wi_01JABC`。同 ULID 主体，可逆，可对账 |
| `member_tasks.issuer_id` | `work_items.owner_id` | 直映 |
| `member_tasks.assignee_id` | `work_items.executor_id` + `executor_kind='member'` | 直映 |
| `member_tasks` 无位置 | `work_items.workspace_id = NULL` | 允许；工作项可暂未确定执行位置 |
| `member_tasks.status` | `work_items.status` | 见下表 |

状态映射：

| `member_tasks.status` | `work_items.status` | 说明 |
| --- | --- | --- |
| `open` / `pending` | `submitted` | |
| `claimed` / `in_progress` | `claimed` | |
| `returned` | `returned` | |
| `accepted` | `accepted` | 保持，不回退 |
| `cancelled` | `cancelled` | |
| 表中不存在的值 | **不映射** | 进 `work_item_migration_blocked` 表，人工裁决，不猜 |

保留原 ULID 主体是为了：`bus_member_targets`、审计日志、外部链接里的旧 ID 都能直接换算，不需要额外的映射表。

## 5. 为什么不全程用触发器

- 触发器在 SQLite 里难以表达"谁在写"（迁移脚本 vs 应用），会互相触发。
- 双写需要在同一事务里复核 `revision` 与幂等键（`create_key_hash`），这在应用层已有实现。
- 触发器故障不报错只静默，影子比对会掩盖它。

因此：**应用层同事务双写 + 影子比对表**。迁移脚本单独连接，显式声明 `migration_mode`，不触发应用双写。

## 6. 在途请求恢复

P1 上线瞬间可能有命令在途。规则：

1. `bus_deliver` 携带的 `input.delivery_id` 与 `command_id` 都已在 `bus_commands` 落库，迁移不改这两张表。
2. `member_tasks` 行迁移只是复制，原行不动；在途命令引用的旧主键仍可解析。
3. 若某命令的 `member_task_id` 在回填时被阻塞（状态无法映射），该命令的投递标 `failed` + `skip_reason = "migration_blocked"`，并给出新 `op_key` 供重发。
4. 运行中的 `task_delegations` 不动；P2 才改。

## 7. 回退条件

| 触发 | 动作 |
| --- | --- |
| `mirror` 出现任意差异且 24 小时内未修复 | 停在该模式，不切 `v2`；差异进工单 |
| 灰度租户报告写丢失或状态错乱 | 租户级回 `legacy`；`work_items` 保留，不删 |
| `usage` 空 `workspace_id` 行数上升 | 停止 P0.5 推进，先修回填 |
| 迁移脚本中断 | 幂等重跑；回填按 `id` 分页，已存在行跳过 |

回退不需要数据回滚：P1/P2 期间旧表始终是完整权威。

## 8. 验收门（合并进联合验收）

| 场景 | 通过条件 |
| --- | --- |
| 旧 Web 派工一条任务，新读模型可见 | `work_items` 行与 `member_tasks` 行逐字段一致；`wi_` 前缀可还原 `mt_` |
| 同一 `op_key` 重试派工 | 一条命令、一条 `work_items`、一次预算预留 |
| 迁移中断后重跑 | 无重复行；`UNIQUE(owner_id, create_key_hash)` 吸收 |
| 状态无法映射的旧行 | 进阻塞表，命令标 `migration_blocked`，**不被静默丢弃** |
| 灰度租户回退 | 15 分钟内恢复旧写入路径，无数据丢失 |
| `usage` 回填 | 多命中行留空并可见，不出现"猜出来的"归属 |

## 9. 明确不做

- 不在同一发布中删任何旧表。
- 不用目录结构或 `parent_id` 反推 `lntn_subcaves` 的语义。
- 不用触发器做双写。
- 不让 `space_id` / `workspace_id` 从路径推断；两者都来自已确认绑定。
- 不在迁移期间改变 `member_tasks` 的状态机；迁移只读它的状态。
