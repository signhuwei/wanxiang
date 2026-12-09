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
| `lntn_subcaves` | **不迁移为 `work_items.parent_id`**。已核实建表：它保存 `parent_cave_id`、`cave_id`、`workspace_id`、`device_id`、`parent_directory_id`、`child_name`、`child_root_hash`、`directory_id`，是**洞天层级 + 位置绑定**，不是任务树。见 §2.1 | 不迁移 |
| `task_delegations` | 语义并入 `run.request` + 租约；`045` 已加 `work_item_id` 列与索引，回填按 P0.5 执行 | P0.5 回填 |
| `task_request_holds` | `046` 已并入 `idempotency`（scope `task.reserve:<device_id>`，key `request_id`）。总线按 `command_id` 找预留，需在同一存储上加映射，不另立账 | 已完成，待加映射 |
| `task_unstarted_requests` | `046` 已并入 `idempotency` | 已完成 |
| `cave_workspace_bindings` | 保留。`work_item_locations` 是新增，不是替换 | P2 |
| `usage.workspace_id` | 加列、回填，**先于**任何读模型上线 | P0.5 |
| `caves.excerpt` | 保留。`materials` 是新增 | P2 |

### 2.1 `lntn_subcaves` 的结构事实

`server/migrations/tenant/039_gngn_workspaces.sql:23` 建表：

```sql
lntn_subcaves(cave_id PK, parent_cave_id, parent_workspace_id, workspace_id UNIQUE,
              device_id, user_id, parent_directory_id, child_name, child_root_hash,
              directory_id, created_at,
              CHECK (cave_id <> parent_cave_id AND workspace_id <> parent_workspace_id),
              UNIQUE(parent_workspace_id, child_name),
              UNIQUE(device_id, user_id, child_root_hash),
              UNIQUE(device_id, user_id, directory_id),
              FOREIGN KEY (parent_cave_id, parent_workspace_id) REFERENCES cave_workspace_bindings,
              FOREIGN KEY (cave_id, workspace_id)        REFERENCES cave_workspace_bindings,
              FOREIGN KEY (workspace_id, device_id, user_id)        REFERENCES workspaces,
              FOREIGN KEY (parent_workspace_id, device_id, user_id) REFERENCES workspaces)
```

调用方：`server/src/lntn/gngn.ts`（创建、查询、祖先校验）、`work-attribution.ts`（按子洞天归因用量）、`workspace-hierarchy.ts`（可见性）。

结论：一行表达的是「某个子洞天在这台设备上的哪个目录」，并强制它与父洞天、父工作区、成员都一致。把它塞进 `work_items.parent_id` 会把**位置**误写成**任务层级**，还会丢掉 `parent_directory_id` / `child_root_hash` 的校验能力。层级归 `caves` 自己，位置归 `workspace_locations`，两者都不进 `work_items`。

若将来要统一，方向是做 `caves.parent_cave_id` 的规范视图，而不是迁进工作项。这张表在 P1–P3 全期保留原样。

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
   - `mirror`：读旧表，同时读新表做**影子比对**，差异进 `work_item_mirror_diff` 表，不影响响应。监察会话的 `space_id` 过滤与 `space_id`、粗粒度 `status`、`last_active_at` 字段属于同一读模型验收面，不能因镜像差异记录而省略。
   - `v2`：读新表。
4. 写入一律走旧表；新表由触发器或应用层同事务双写（二选一，选应用层，理由见 §5）。
5. `bus_member_targets.member_task_id` 继续指向 `member_tasks`。契约允许它这么做，见 csi-bus v0.1 §13。
6. 验收门：`mirror` 模式下连续 7 天、覆盖全部状态转移的比对零差异，才允许租户级切 `v2`。

### P2 写入切换

1. 按租户灰度：`work_item_write_mode = legacy | v2`。
2. **同一租户库、同一事务**内写 `work_items` 与兼容行 `member_tasks`。两张表在同一条 SQLite 连接上，事务失败则两边都不生效，不存在"新写成功、旧写失败"的中间态。
3. P2 只开放**旧模型可表达的子集**：`executor_kind ∈ {member}`、单一位置、旧材料受众。`open` 派工、多受众材料、跨设备位置等只在新模型成立的能力，一律返回 `not_applicable` + `detail.reason = "migration_restricted"`，P3 才开放。这条是"旧表仍是完整权威"能够成立的**前提**，不是可选项。

   **范围限定：** 该兼容限制只约束**工作项迁移路径**（`/v1/work-items` 的写入）。总线投递、材料交付、会话与用量不受它影响，不因为 P2 而拒绝这些动作。
4. 事务内写入的副作用（通知、命令下发、审计）走 outbox：与业务行同事务入队，提交后再投递。投递失败重试，不回头看业务事务。
5. 旧写入入口（`POST /member-tasks/*`）转成 `work_items` 的适配层，不再直接写表。
6. 验收门：灰度租户 14 天无回退请求；`member_tasks` 兼容行与新表一致率 100%；outbox 无长期积压。

**崩溃场景（评审要求的具体过程）。** 新入口接收一次修改，事务提交前进程退出：

- 事务未提交 → 两表均未变；调用方用同一 `op_key` 重试，得到同一次结果，不会执行两次。
- 事务已提交、响应未发出 → 重试命中 `op_key` 记录，返回首次结果，不重写。
- 事务已提交、outbox 投递未完成 → 重启后 outbox 重放；副作用按 `command_id` 幂等。
- 用户看到的结果只有两种：成功（事务已提交）或 `uncertain`（无法判定是否提交）。**不出现"新表成功、旧表失败"这种第三种状态。**

**切回 legacy 后的数据依据。** 每次 v2 写入都在同一事务写了兼容行，因此 legacy 读到的就是最新状态；切回不需要回放 v2 专有字段，因为 P2 根本不产生这类字段（第 3 条）。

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

**别名规则（可逆，双向兼容）：**

1. `mt_<body>` 与 `wi_<body>` 指同一个实体，`<body>` 是同一 26 位 Crockford Base32。解析函数先去前缀再查 `work_items.id = 'wi_' + body`。
2. 所有接口**接受两种前缀**；响应一律输出规范前缀 `wi_`，并在 `legacy_id` 字段回带原值（若调用方给的是 `mt_`）。
3. 外键各维持各的前缀：新表（`work_items`、`work_item_locations`、`work_item_blocks`、`bus_*` 等）一律引用 `wi_`；旧表（`member_tasks`、`member_task_deliveries/receipts`、审计、消息引用）维持 `mt_`。**不建立跨前缀外键**，两边靠解析层归一化。
4. 详情链接、离线请求、签收记录里的旧 ID 不需要迁移：解析层统一归一化。
5. 拒绝跨实体伪装：`<body>` 不存在时报 `not_found`，**不**按前缀猜另一张表。
6. 该规则在 P1 起生效，P3 后继续保留；即使将来删旧表，`mt_` 别名仍能解析到 `wi_`。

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
