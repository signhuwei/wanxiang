# 数据模型 v0

v0.15 的合约模板、平台合约、租户配置和有效投影见[能力合约数据](capability-contract.md#数据和权限)。

## system.sqlite

| 表 | 主要字段 |
| --- | --- |
| `platform_users` | id、email、phone、name、created_at |
| `tenants` | id、name、owner_user_id、status（`active`、`suspended`）、db_file、created_at |
| `identities` | user_id、kind（`email`、`phone`）、value；同一个人可在多个租户 |
| `memberships` | tenant_id、user_id、role（`owner`、`admin`、`group_admin`、`member`）、status |
| `login_codes` | target、code_hash、expires_at、attempts |
| `sessions` | token_hash、user_id、tenant_id、kind（`web`、`desktop`）、expires_at |
| `providers` | id、name、protocol（`anthropic`、`openai_chat`、`openai_responses`）、base_url、secret_ciphertext、status |
| `models` | id、provider_id、upstream_name、display_name、context_window、max_output_tokens（可空）、status |
| `rates` | model_id、input_milli_per_mtok、output_milli_per_mtok、cache_read_milli_per_mtok、cache_write_milli_per_mtok、effective_from |
| `agent_releases` | id、agent、version、os、arch、url、sha256、size、status |
| `manual_agent_releases` | 需经配发或推送的发行 ID。系统库 045 保留迁移前已启用发行的分发行为 |
| `platform_audit` | id、actor、action、target、detail_json、at |

## tenant-<id>.sqlite

| 表 | 主要字段 |
| --- | --- |
| `members` | user_id、role、group_id、status、quota_milli（null 为不限） |
| `task_delegations` | 委派、任务、Agent、获准预算、设备、启动会话、原生会话、创建及停止时间。每个工作项仅可有一条活动授权 |
| `task_request_holds` | 设备和请求唯一。记录逐请求委派、租约、型号、原生会话、预留金额和匹配的用量序号、实耗。用量写入和预留核销在同一事务 |
| `task_unstarted_requests` | 已绑定设备撤回未出站请求的凭据。按设备、请求号去重，防止延迟到达的预留再次占用预算 |
| `task_delegation_results` | 每次委派的最终答复、SHA-256 和返回时间。参与成员读取正文时写入审计 |
| `member_tasks` | 人工派工的发起人、接收人、标题、说明、状态、当前任务修订和交付版号 |
| `member_task_deliveries` | 以任务及版号为主键，记录该版交付的原文、SHA-256、时间和退回理由 |
| `member_task_bundles` | 以任务及交付版本为主键，保存可选 Git bundle 原始字节、SHA-256 和发起人首次取件时间 |
| `member_task_receipts` | 每任务一张收据，外键绑定具体交付版本，记录签收人和签收时间。签收和任务状态在同一事务提交 |
| `groups` | id、name、parent_id、quota_milli |
| `contract` | revision、seat_limit、allowed_agents_json、agent_release_pins_json、allowed_models_json、lease_minutes、lease_budget_milli、visibility_json、updated_by、updated_at |
| `agent_release_offers` | 租户库 033，成员 ID、推送的发行 ID、来源固定版本 ID。用于未列出精确发行集合的合约。按发行集合签发的合约继续使用原有签发与配置记录 |
| `ledger` | id、kind（`topup`、`reserve`、`settle`、`release`、`adjust`、`overage_pending`）、amount_milli、user_id、lease_id、request_ref、by、at、note |
| `leases` | id、device_id、user_id、budget_milli、used_milli（已从租户扣款）、expires_at、status |
| `lease_operations` | device_id、op_id、lease_id、used_milli（实报续租快照）、result_json |
| `devices` | id、user_id、name、os、arch、edge_version、public_key、token_hash、token_expires_at、last_seen_at、status |
| `invites` | code_hash、role、group_id、max_uses、used、expires_at、created_by |
| `workspaces` | id、device_id、user_id、display_name、canonical_root_hash。ID 由 Server 首次登记时生成 |
| `workspace_locations` | device_id、user_id、root_hash、workspace_id。同一租户、设备、成员下的目录摘要只指向一个空间 |
| `agent_sessions` | id、device_id、user_id、agent、agent_version、model、started_at、ended_at、event_count、cost_milli、workspace_id、workspace_source、workspace_legacy_hash |
| `session_events` | device_id、seq、session_id、kind、at、payload_json；主键 (device_id, seq) |
| `usage` | device_id、seq、request_id、session_id、model_id、input/output/cache_read/cache_write_tokens、cost_milli、status、at |
| `diag_jobs` | id、device_id、kind、status、object_key、requested_by、at |
| `audit` | id、actor、action、target、detail_json、at |

`ledger.kind=overage_pending` 只记录超过租约额度的正差额。该行用相同的 `lease_id` 和 `request_ref` 关联本次结算，可单独核对，不计入租户余额、已预留或本月消耗。单请求的真实金额仍保存在 `usage.cost_milli`。

## 工作空间与历史会话（租户迁移 027）

同一成员在同一设备上的多个 Agent 可以把独立会话归到同一工作空间。Edge 从可靠的工作目录发送目录摘要和可选末级名称，Server 分配 `wsp_` 开头的不透明 ID。归属独立于工具调用的当前目录、安装的能力包、消息正文和计费事实。

历史回填按原始启动或恢复事件的证据归档。旧版 Claude Code、Codex CLI 和 Kimi Code 的有效启动目录摘要可直接匹配。旧 DeepSeek Desktop、Claude Desktop 和 WorkBuddy 的摘要须有同一成员、同一设备的独立目录证据佐证。旧 Codex Desktop 给私有任务和所选项目写入过同一个启动摘要，单凭这个字段不能确定原生会话归属。证据缺失、互相冲突或只剩已清理正文的历史记录继续保留。数据库用空的 `workspace_id` 表示未确认归属，读取接口用 `unassigned` 表示该组。`workspace_source` 记录新 Edge 声明、旧 CLI 启动摘要、经佐证归属或本人手动归档。手动归档优先于后到的自动声明。

迁移及归档保留原会话 ID、事件序列、时间和用量。历史迁移在同一事务内提交版本号和归属。运行中补归属或人工改归属会更新会话版本，避免过期编辑覆盖新结果。

## 洞天、位置与工作来源（租户迁移 031、032）

成员洞天使用租户迁移 031 和 032。`caves` 保存创建者、当前模板、创建时间、显式选择的摘录和创建意图的唯一键。`cave_members` 保存邀请与接受，`cave_workspace_bindings` 按成员和设备关联既有 `workspaces`。核心空间与洞天各自保持原标识。

`member_tasks.cave_id` 可空。旧任务保留空归属，任务的交付和签收继续按其原 ID 关联。`task_delegations.workspace_id` 记录洞天委派实际绑定的核心空间。`cave_creation_rules` 保存成员显式启用的规则及修订，`cave_acceptance_origins` 以签收任务为唯一来源，记录自动创建的洞天和生效规则版本。回退到早期 Server 须恢复匹配版本的租户库备份。

## 权威与索引（v0.1）

租户内的事实以租户库为准。system 库中与租户有关的表只是路由索引，可以从各租户库重建：

| 索引表 | 字段 | 来源 |
| --- | --- | --- |
| `memberships` | tenant_id、user_id、role、status | 租户库 `members` |
| `invite_directory` | code_hash、tenant_id | 租户库 `invites` |
| `device_directory` | device_id、token_hash、tenant_id | 租户库 `devices` |

因此 `invites` 从 system 库移到租户库（字段不变）；`devices` 增加 `token_hash`、`token_expires_at`（滑动续期）。

接受邀请时，校验邀请、检查 `seat_limit`、增加使用次数、写 `members`，在租户库的一个事务里完成。提交成功后再幂等写 system 索引。索引缺失或不一致时以租户库为准修复：Server 启动时全量核对，查询未命中时按需回查。这样不需要跨库事务。

S0 和 S1 只运行一个 Server 写进程（SQLite 本身也要求单节点写）。水平扩展另行设计。

## 监察可见范围（v0.11）

依据访谈：户主（owner）决定给管理员和组管开放哪些可见范围，户主自己全部可见；所有正文查看都写审计。

`contract.visibility_json` 的结构：

```json
{
  "admin":       {"summary": true,  "content": false},
  "group_admin": {"summary": true,  "content": false}
}
```

- `summary`：人员台账、会话台账、token 和橡皮费用，不含对话正文。
- `content`：对话正文（`/observe/sessions/:id/events`）。
- owner 始终两者都可见，不受此字段影响。
- `group_admin` 只能看本组及子组的成员。
- 新租户的默认值：admin 和 group_admin 的 `summary` 为 true，`content` 为 false。理由是费用透明是付费的主要理由之一，而正文是最敏感的数据。
- 只有 owner 能修改 visibility，修改写审计。
- 每次读取正文写一条审计（读者、会话、时间）。SSE `/observe/stream` 只推摘要，不推正文。
- 成员本人可以看自己的会话正文。

余额 = `ledger` 中 topup + adjust − settle 的合计，再减去未结算租约的 reserve。Server 在单个事务里写 ledger 和 leases。

`session_events` 和 `usage` 用 (device_id, seq) 做主键，重复回流直接忽略，保证不重。

## 组和个人配额（v0.12，S2）

依据访谈“租户可以把额度分到组和个人，也可以选择不限制”。

- `members.quota_milli`、`groups.quota_milli` 都是**每个自然月**的橡皮上限。配额按粒设置，入库时换算为整数毫橡皮，例如 12.5 粒橡皮存为 `12500`。`null` 表示不限。月份按租户时区，S2 仍固定 Asia/Shanghai，与 `month_cost_milli` 同口径。
- 一个成员的有效上限同时受本人配额、所在组配额、所有祖先组配额约束，先到先停。组配额计的是该组及其全部子组成员的合计。
- 本月已用 = 本月 `settle` 金额加上**仍在 active 的租约**的 `budget_milli`（按租约的 `user_id` 归属）。也就是预留计入配额，与租户余额同理。`overage_pending` 不计入。
- 月份按 `ledger.at` 落在 Asia/Shanghai 的哪个自然月计；active 租约的预留不论何时签发都计入当月（v0.13）。
- 组的用量按**当前**成员归属汇总：成员换组后，其本月已结算和预留整体从旧组移到新组；停用或离开的成员仍按其当前 `group_id` 计（v0.13）。
- 配额调低后，可超出的量是相关成员所有设备 active 租约之和，不是单个租约（v0.13）。
- 签发能力合约 v2 的设备租约时，额度按毫橡皮取租户可用余额、生效的单设备租约上限及已配置的租户、个人和各级组剩余配额中的最小值。旧合约路径再取余额的 5%（最低 1 毫橡皮）。生效配额余量 ≤ 0 时返回 `cutoff{reason:"quota"}`。租户余额 ≤ 0 优先返回 `balance`。完整优先级见 `edge-ws.md`「断流原因优先级」。
- 续租走同样的规则。配额被调低后，已签发的租约照常用完，下一次续租按新值裁决。配额调高、充值或进入新月份后，Edge 经 `lease_request` 恢复（`edge-ws.md`「断流后的恢复」）。Server 不主动推送新租约。
- 配额只限制员工的模型用量，不改变租户扣款、`overage_pending` 或租约结清逻辑。

`/me.quota` 的 `limited_by` 取剩余最小的一级，平局时本人优先，其次离成员最近的组。它只反映配额，不反映租户余额。`/balance.month_used_milli` 与配额同样按 Asia/Shanghai 自然月计（v0.13）。

## 灵通消息归属（租户迁移 034）

`session_event_work` 按设备和事件序号记录已核验的 `work_id` 与绑定的项目根工作空间。洞天 ID 作为归纳键，原生会话、个人工作空间、用量与任务继续各自寻址。归属随事件一次写入，缺少证据的历史没有归属行。清理原始事件时外键级联删除归属。

租户迁移 039 引入 `gngn_workflows`、`lntn_subcave_intents` 和 `lntn_subcaves`，分别保存当前启用状态、待本地写入的子洞天身份，以及已成立的父子洞天和工作区关系。每个小洞天有独立 `cave_id`、在此设备上的规范工作区和目录对象身份。创建时父子目录位于同一设备；同一洞天可另外绑定其他设备的位置，跨端以洞天 ID 查消息。每条父子关系都要核实两端成员资格，逐级读取继续使用原生会话的权限和事件记录。

有明确工作目录证据的启动或恢复开启一段归属，按鉴权成员、设备和绑定生效时间核对标记根。后续有序回流事件逐批检查灵通签发并逐事件核对绑定。无标记的恢复、结束或采集缺口终止归属。缺少连续前序的普通事件先按原样保存为未归属，重试不改写。当期缺包、无权限或只有旧发行时仍保存个人会话。
