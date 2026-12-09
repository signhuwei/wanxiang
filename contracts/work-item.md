# 工作项与三层归属（契约草案 v0）

2026-12-06 起草。基线 `4ec86ba`；0.2.x 开发线为 `232aa86`，见 `docs/plan/version-baseline.md`。

**纳入范围（2026-12-09）。** 本文只有 §2.2 工作项实体、§2.5 材料、§4 授权分级纳入正式契约清单。其余章节仍为设计草案，不具契约效力；引用时只引这三节，避免歧义。
`contracts/http-api.md` 中「成员派工与签收」「成员洞天」「灵通的成员派工草稿」三节的实体部分。
HTTP 路径保留，语义按本文收敛。

## 1. 为什么要分三层

现有实现把「物理位置」「一件工作」「多人协作」三层挤进了两个实体：`workspaces` 和 `caves`。
后果是：没有洞天的工作无法计量（`usage` 没有 `workspace_id`），有洞天的工作无法按发起人分账，
小洞天被迫用独立 `cave_id` 表达层级。三层各自都必须能单独成立：

```
物理层  workspace   = device_id + 规范路径摘要      永远存在，永远可单独计量
逻辑层  work_item   = owner + executor + 可选位置    永远存在，个人也多设备
协作层  cave        = 成员 + 模板 + 材料受众         可选，多人时才启用
```

判定规则：

- 没有启用灵通的目录，仍然是一个 `workspace`，仍然产生独立的用量、费用与审计。
- 洞天不创造新的计量单位；它是 `work_item` 的聚合视图和受众定义。
- 一个 `workspace` 可以属于多个 `cave`；因此**归属必须在写入时确定，不能事后推断**。

## 2. 实体

### 2.1 workspace（沿用，不改语义）

现状见 `server/migrations/tenant/027_workspaces.sql`，语义正确，保留：

```sql
workspaces(id, device_id, user_id, display_name, canonical_root_hash)
workspace_locations(device_id, user_id, root_hash, workspace_id)
```

约定：

- `id` 不透明，形如 `wsp_` + ULID。**路径不是身份**；路径只用于命中，重新绑定产生新的 `root_hash` 行。
- 同一成员的多台设备、同一台设备上的多个目录，都是不同的 `workspace`。
- `workspace` 的创建不依赖洞天、不依赖灵通签发。

### 2.2 work_item（新增，一等实体）

```sql
CREATE TABLE work_items (
  id            TEXT PRIMARY KEY,                 -- wi_ + ULID
  owner_id      TEXT NOT NULL REFERENCES members(user_id),   -- 发起人：付钱、回答、担责
  executor_kind TEXT NOT NULL CHECK (executor_kind IN ('member','member_agent','open')),
  executor_id   TEXT REFERENCES members(user_id),
  agent_role    TEXT,
  cave_id       TEXT REFERENCES caves(id),        -- 可选：取得洞天归属
  parent_id     TEXT REFERENCES work_items(id),   -- 小工作项
  workspace_id  TEXT REFERENCES workspaces(id),   -- 可选：取得执行位置
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                  ('draft','submitted','claimed','running','returned','accepted','blocked','cancelled')),
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  create_key_hash    TEXT,
  create_fingerprint TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE(owner_id, create_key_hash),
  -- 已提交及之后的状态必须带齐执行主体；草稿允许待补
  CHECK (status = 'draft' OR (
    (executor_kind = 'member'       AND executor_id IS NOT NULL AND agent_role IS NULL) OR
    (executor_kind = 'member_agent' AND executor_id IS NOT NULL AND agent_role IS NOT NULL) OR
    (executor_kind = 'open'         AND executor_id IS NULL     AND agent_role IS NULL)
  ))
) STRICT;

CREATE INDEX work_items_by_owner   ON work_items(owner_id, updated_at DESC, id DESC);
CREATE INDEX work_items_by_executor ON work_items(executor_id, updated_at DESC, id DESC);
CREATE INDEX work_items_by_cave    ON work_items(cave_id, updated_at DESC, id DESC);
CREATE INDEX work_items_by_parent  ON work_items(parent_id, id);
```

`executor_kind` 三选一，对应三种派工：

| 值 | 语义 | 谁可以被接单 | 必填 |
| --- | --- | --- | --- |
| `member` | 指定某人 | 该成员 | `executor_id` |
| `member_agent` | 指定某人的某个 Agent | 该成员在该角色上的会话 | `executor_id` + `agent_role` |
| `open` | 不指定，谁的空闲 Agent 都能接 | 洞天成员的任意获准 Agent | 均空 |

校验主体与时机：`submitted` 及之后由服务端的提交转移在同一事务内复核（见 §5 `POST /work-items/:id/submit`）；草稿阶段允许待补，`PATCH` 只校验本次写入的字段。数据库约束是最后一道兜底，违反时映射为 `invalid` + `detail.fields = ["executor_kind","executor_id","agent_role"]`。

> 本节只定义实体。与 `member_tasks`、`lntn_drafts`、`lntn_subcaves` 的替换关系**不具契约效力**，见 `docs/plan/work-item-migration.md`。

### 2.3 交付与回执（沿用语义，挂到 work_item）

```sql
work_item_deliveries(work_item_id, version, content, sha256, created_at, return_reason)
work_item_receipts(work_item_id, version, accepted_by, accepted_at)
```

版本化 + 摘要 + 幂等签收的做法来自原 `member_task_deliveries` / `member_task_receipts`，
**这一部分是对的，原样保留**。

### 2.4 位置绑定

```sql
work_item_locations(
  work_item_id, workspace_id, device_id, user_id, root_hash,
  claimed_at, released_at, evidence TEXT   -- 'managed_launch' | 'native_resume' | 'manual'
)
```

一个工作项可以在多台设备上被接续执行，**每台设备一条绑定**。这取代
`cave_workspace_bindings` 中「洞天↔位置」的关系：洞天不再直接绑位置，工作项才绑。

### 2.5 材料（宝地）

```sql
materials(id, cave_id, owner_id, kind, title, revision, sha256, created_at)
material_audiences(material_id, audience)   -- audience ∈ 'private' | 'cave_members' | 'explicit'
material_readers(material_id, user_id)      -- audience='explicit' 时生效
```

原实现把共享摘录塞进 `caves.excerpt` 单字段。材料必须是**带受众和修订的对象**，
否则「私人宝地」和「公共空间」无法在数据层区分，读审计也无处落。

### 2.6 计量归属（关键修正）

现状 `usage` 表没有任何归属列，只能靠 `session → workspace → cave_workspace_bindings` 反推，
而一个 workspace 可绑多个 cave，**归属天然歧义**。改为写入时确定：

```sql
ALTER TABLE usage ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);  -- 必填
ALTER TABLE usage ADD COLUMN work_item_id TEXT REFERENCES work_items(id);  -- 可空
ALTER TABLE usage ADD COLUMN cave_id      TEXT REFERENCES caves(id);       -- 可空
```

规则：

1. `workspace_id` 在设备上报用量时必填；无法确定时拒绝该笔用量，不写零。
2. `work_item_id` 由工作项的启动回执带入，同一会话内不变。
3. `cave_id` 由工作项的 `cave_id` 派生，**冗余存储**，用于单表聚合，不做跨表推断。

### 2.7 两本账：平台对账账与项目成本账

**两本账关注的不是同一件事，必须分开建模，不能合成一个视图。**

| | 平台账（大账） | 项目账（小账） |
| --- | --- | --- |
| 目的 | 平台对上游 Provider 对账、结算、防超发 | 企业内部成本管理、项目核算 |
| 归集维度 | `provider_id + account_id + deployment_id` 与币种 | `work_item` / `cave` / `workspace` / `owner` |
| 重复计算 | **绝不重复**。同一笔上游费用只记一次 | **允许重复**。同一 workspace 属于多个洞天时，每个项目视图各记一次 |
| 权威性 | 唯一权威。与上游账单逐笔勾稽 | 派生视图。允许口径重复，不允许与平台账冲突 |
| 粒度 | 请求级（一次上游调用一笔） | 可聚合、可重分配、可归属多个维度 |

实现约定：

1. **只存一份事实**：`usage.cost_milli` + `usage.provider_id/account_id/deployment_id` +
   `usage.workspace_id/work_item_id/cave_id`。两本账都是它的投影。
2. **平台账是唯一权威**，用 `(device_id, seq)` 做幂等，任何重放不改变金额。
   平台账的合计必须等于上游实际扣费；差额只允许出现在「待核对」桶里。
3. **项目账允许重复**，因此**不能用于对账**。它按 `work_item.owner_id` / `cave_id` /
   `workspace_id` 三种切片分别聚合，同一切片内不重复，跨切片可重叠。
4. 每个项目视图必须标注 `scope`，说明它属于哪个切片，避免被误当成平台账：
   `scope ∈ ('platform' | 'owner' | 'cave' | 'workspace')`。
5. 两个账本的数字不一致是**正常的**，但必须能解释：任意一笔项目账的费用，
   必须能在平台账里找到同 `(device_id, seq)` 的原始行。反查不到即为缺陷。

## 3. 状态机

```
draft ──submit──► submitted ──claim──► claimed ──start──► running ──► returned ──accept──► accepted
  │                  │                    │                  │            │
  └──cancel──► cancelled                 │                  └──block──► blocked ──resume──┘
                                         └──release──► submitted
```

约束：

- **`blocked` 是一等状态，不超时、不自动推进、不计费。** 发起人离线、设备离线、
  材料受众待确认、预算待批，全部进入 `blocked` 并说明原因码。这是「不消耗预算的等待」，
  不是异常路径。
- 所有转移携带 `revision`，乐观锁，过期返回 409，原样重试返回已保存结果。
- `claimed` 是原子签出（Paperclip 的做法）：同一 `work_item` 同时只能有一个 `claimed` 绑定。
  这条由唯一部分索引保证：

```sql
CREATE UNIQUE INDEX work_item_active_claim
  ON work_item_locations(work_item_id) WHERE released_at IS NULL;
```

## 4. 授权分级（Agent 可触发控制面）

POC 的现状是 Agent 对控制面**完全只读**：`cave_progress` 只查计数，`lntn_draft_inspect`
明写只读，所有写操作只能由人敲 `onex` CLI。这是「流程断裂」的直接来源。新模型：

`actor = (user_id, agent_session_id?, release_id?)`。Agent 始终以**宿主用户**身份行动，
`agent_session_id` 只用于审计和「本次会话获得过什么授权」。

| 等级 | 动作 | 谁能触发 | 需要人工确认 |
| --- | --- | --- | --- |
| L0 读 | 列工作项、读进度、读 `readiness`、读本人可见材料 | Agent | 否 |
| L1 本人范围写 | 建/改草稿、提交给本人或本人 Agent、在自己的 workspace 启动 | Agent（首次预授权后可常驻） | 首次 |
| L2 跨人写 | 派工给他人、改收件人、改受众、批预算、签收 | **Agent 只能起草** | **每次** |

L1 的预授权形态：成员在一次性授权里选定「本次会话可写的工作项范围」，
授权随会话结束或工作项状态转移而失效。**不引入常驻的服务级 Agent。**

## 5. API（在现有路径上收敛）

| 方法与路径 | 语义 | 等级 |
| --- | --- | --- |
| `GET /work-items` | 分页；`box=owned\|assigned\|shared`；可按 `cave_id`、`workspace_id` 筛选 | L0 |
| `POST /work-items` | 建草稿，`Idempotency-Key` 必填 | L1 |
| `GET /work-items/:id` | 返回 `revision`、`actions[]`、`status`、`blocked_reason?` | L0 |
| `PATCH /work-items/:id` | 带 `revision`，改标题/正文/收件人/位置 | L1（改收件人为 L2） |
| `POST /work-items/:id/submit` | 仅接受 `{revision}`，事务内复核双方资格 | L1/L2 |
| `POST /work-items/:id/claim` | 原子签出；冲突返回 409 与当前持有者 | L1 |
| `POST /work-items/:id/start` | 绑定会话与设备，返回启动命令或直接启动授权 | L1 |
| `POST /work-items/:id/deliver` | 提交交付，带 `sha256` | L1 |
| `POST /work-items/:id/accept` | 签收，幂等 | L2 |
| `POST /work-items/:id/block` | 进入等待，带原因码 | L1 |
| `GET /work-items/:id/readiness` | **见下** | L0 |

### 5.1 readiness：派工前的单次点名

POC 把「能不能开始」散在六处校验里（签发、版本、制品摘要、发布状态、宿主适配、目录根摘要）。
聚合成一个只读接口：

```json
GET /work-items/wi_01.../readiness
{
  "eligible": [{ "user_id": "usr_b", "agent_role": "codex", "device_id": "dev_1" }],
  "blocked":  [{ "user_id": "usr_c", "reason": "no_package" },
               { "user_id": "usr_d", "reason": "device_offline" }],
  "budget":   { "total_milli": 5000, "used_milli": 1200, "by_owner": { "usr_a": 1200 } },
  "materials":{ "count": 3, "audiences": ["cave_members"] },
  "location": { "workspace_id": "wsp_...", "device_id": "dev_1", "source": "managed_launch" }
}
```

`blocked[].reason` 的取值固定：`no_package` / `device_offline` / `no_workspace` /
`no_agent_release` / `material_pending` / `budget_pending`。

**这个接口同时是验收夹具**：任何派工测试的第一步必须是 `readiness` 无 `blocked`，
否则就是流程断裂。

## 6. 与旧实体的迁移映射（非契约，仅供参考）

> 本节不具契约效力。权威方案见 `docs/plan/work-item-migration.md`；冲突时以该计划为准。

| 旧 | 新 | 处理 |
| --- | --- | --- |
| `member_tasks` | `work_items` | 数据迁移，`status` 一一对应；`accepted` 保持 |
| `member_task_deliveries/receipts` | `work_item_deliveries/receipts` | 改名迁移，内容不变 |
| `task_delegations` | `work_item_locations` + 启动授权 | `budget_milli` 移入租约 `model_budgets` |
| `task_request_holds` | 删除 | 并入租约预留与幂等键 |
| `task_unstarted_requests` | 删除 | 同上；取消早于预留到达由幂等键吸收 |
| `lntn_drafts` | `work_items` 的 `draft` | 状态迁移，`task_id` 改为同一条记录 |
| `lntn_subcaves` | `work_items.parent_id` | 层级迁移 |
| `lntn_subcave_intents` | 删除 | 工作项 ID 天然贯穿，无需崩溃恢复表 |
| `caves.excerpt` | `materials` | 单摘录升级为带受众的材料对象 |
| `cave_workspace_bindings` | `work_item_locations` | 位置绑定从洞天下沉到工作项 |

迁移顺序（同一租户库事务内）：先加列、回填 `usage.workspace_id`、再搬数据、最后删旧表。
旧 Server 已保存的新字段可由迁移补读；回退用匹配版本备份。

## 7. 明确不做

- 不引入常驻的「管家 Agent」。需要主动推进的事由定时扫描 + 状态机完成。
- 不让 Tooth 包承载授权判断。包只声明**能力**（skill/MCP/hook/视图），
  授权由 Server 按 `(user, agent_session, work_item)` 判定。
- 不用 `cave_id` 表达层级。层级归 `parent_id`。
- 不在路径、Git 地址或标题上推断归属。归属只来自契约里声明的字段和已确认的证据。
