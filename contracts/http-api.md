# HTTP API v0

前缀 `/v1`。认证用 `Authorization: Bearer <token>`。管理端、Desktop 和外部 Agent 使用同一套 API；Web 页面不得调用页面专用接口。

列表接口统一：`?q=&cursor=&limit=`（limit 默认 50，最大 200），返回 `{"items": [...], "next_cursor": "..." | null, "total": n}`。

每个对象返回 `actions` 数组，列出当前调用者对它能执行的操作（例如 `["read","update","disable"]`）。页面按 `actions` 显示按钮，不自己推导权限。

所有公开对象带 `revision` 和 `actions`。

客户端按粒录入和展示橡皮数量。充值 0.5 粒橡皮时向接口提交 `amount_milli: 500`，查询得到 `cost_milli: 1` 时展示为 0.001 粒橡皮。金额和费率的字段单位见[通用约定](README.md)。

条目库、合约版本、租户配置和充值凭证使用[能力合约 v2](capability-policy-v2.md#2-http-协议)。

创建类操作没有对象可挂，放在 `/me` 的 `actions` 里，命名为 `create_<资源单数>`：`create_member`、`create_group`、`create_invite`、`update_contract`、`topup`（平台管理员）。列表响应也带 `actions`，内容与 `/me.actions` 中该资源相关的部分一致，空列表时同样返回。

## 登录与设备

租户申请、Master 审核和户主开通员工见[租户与成员登记](registration.md)。

验证码登录可配合邀请码加入租户。`target` 是邮箱或手机号。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/auth/code` | `{target}`，202。发送验证码（开发环境打印到 Server 日志） |
| POST | `/auth/login` | `{target, code, invite_code?, kind?}`，`kind` 为 `web`（默认）或 `desktop`。返回全局令牌 `{token, user, tenants[]}` |
| POST | `/auth/password-login` | `{tenant, username, password, kind?}`，`kind` 为 `web`（默认）或 `desktop`。返回立即可用的租户范围令牌 `{token, user, tenants[]}`，数组只含本次登录的租户。 |
| PATCH | `/auth/password` | `{current_password,new_password}`，当前租户账号或全局 Master 更换自己的登录密码，204。 |
| POST | `/auth/select-tenant` | `{tenant_id, kind?}`，`kind` 不传时继承当前令牌。返回新的租户范围令牌 |
| POST | `/auth/logout` | 204 |
| GET | `/me` | `{user, tenant, role, agents, is_platform_admin, actions}`；未选租户时 `tenant`、`role` 为 null |
| POST | `/devices` | `{name, os, arch, public_key}`，201，返回 `{device_id, device_token}` |
| POST | `/devices/:id/resume-challenge` | `{}`，200，返回 `{key_id, nonce, ciphertext}`。需要当前账号的 Desktop 租户会话，且设备和所属成员均有效。 |
| POST | `/devices/:id/resume` | `{proof}`，必须带 `Idempotency-Key`。使用同一个 Desktop 租户会话，200，返回 `{device_id, device_token}`。 |

`tenant` 可填单位代码、单位全称或系统租户 ID。租户及用户登录标识按 Unicode NFKC 归一并忽略大小写，密码按原样校验。按系统租户 ID 直接查找。使用单位代码或已登记别名查不到对应账号时，再按单位全称查找。登录须唯一匹配有效成员的用户名和密码。若匹配结果不确定，用户可用完整租户 ID 指定租户。凭据错误统一为 401，频率超限返回 429。租户密码或其签发的租户绑定令牌产生的会话，其 `/me` 含 `tenant_password_login: true`，只能在绑定租户内操作。平台管理员沿用个人令牌入口。

设备恢复使用和 Edge 密钥下发一致的 X25519、HKDF-SHA256 和 XChaCha20-Poly1305 信封。将 UTF-8 `onex-device-resume-v1` 用作附加认证数据，用当前设备私钥解开信封，然后将完整 UTF-8 明文作为 `proof` 发送。挑战两分钟内可用于当前会话，成功后重新签发设备令牌，保留设备 ID、已有会话和回传确认序号。设备令牌过期时仍可恢复有效设备。旧令牌和对应的 WebSocket 在成功后失效。请求超时可用相同幂等键重试同一请求以取回已签发的令牌。

### Master 网页密码登录

- `GET /auth/master-password` 用现有全局平台管理员 Web 会话查看本人的 `{username,revision,actions}`。首次设置前 `username` 为 `null`、`revision` 为 0。
- `PUT /auth/master-password` 需要同一授权与 `Idempotency-Key`，请求 `{username,password,revision}`。用户名按 NFKC 归一并忽略大小写，在 Master 账号中唯一。密码至少 12 字符、最多 256 UTF-8 字节，仅保存 Argon2id 摘要。设置写入 `auth.master_password.set` 审计并结束该账号其他由 Master 密码签发的 Web 会话，已有的个人令牌登录仍可使用。修订冲突或用户名重复返回 409。
- `POST /auth/master-password-login` 接收 `{username,password}`，成功返回 `{token,user,tenants}`，令牌为该平台管理员本人的全局 Web 会话。以现有平台管理员授权为准，管理员资格撤销后该凭据及其会话不再有效。凭据错误统一为 401，请求过快返回 429。

### 修改和重置密码

`/me` 在当前身份已设置密码时返回 `change_password`。修改本人密码需校验当前密码。成员详情在调用者有权限重置时返回 `reset_password`。户主可重置本租户其他有效成员的密码，管理员可重置本租户有效普通成员的密码。重置所用账号必须已有租户密码。新密码至少 12 个字符、最多 256 UTF-8 字节。

当前密码错误返回 422，字段为 `current_password`。密码更换后，由原密码签发的其他会话失效，自助修改时保留本次会话。验证码、个人登录令牌和其他租户的会话各自维持原有有效期。两个接口均支持通过 `Idempotency-Key` 重试。

### 网页个人登录令牌

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/auth/personal-tokens` | 已登录账号自己的令牌台账，使用通用分页，不返回令牌明文。受限租户会话只能查看绑定本租户的记录。 |
| POST | `/auth/personal-tokens` | 自己的网页会话创建 `{name}`，201，首次响应附 `token`。同一幂等请求重放仅返回记录。受限租户会话签发的令牌绑定本租户。 |
| POST | `/auth/personal-tokens/:id/revoke` | `{revision}`，撤销自己的令牌，204。受限租户会话只能撤销绑定本租户的记录。撤销同时使由该令牌签发的网页会话及租户绑定的后续令牌失效。 |
| POST | `/auth/token-login` | `{token}`，200，与验证码登录同形的 `{token,user,tenants}`。全局令牌换取全局网页会话，租户绑定令牌直接换取绑定租户的网页会话。 |

台账记录返回 `id`、`name`、`created_at`、`expires_at`、`last_used_at`、`revoked_at`、`revision` 和 `actions`。绑定租户的记录还返回 `tenant_id`。网页会话的列表动作含 `create_personal_token`，有效记录含 `revoke`。受限租户的 Desktop 会话不访问该台账。服务器只存登录令牌的哈希。同一账号最多同时有 10 个有效令牌，每个最长有效 7 天。租户绑定令牌只允许有效成员交换网页会话，权限由请求时的租户角色与服务资源授权决定。交换出的会话及其新签发的租户绑定令牌均不得超过原令牌的有效期。任何个人登录令牌都不能直接作为 API Bearer，交换出的会话不能切换为 Desktop 会话或注册设备。

## 写入与角色（v0.3）

- 新建用 `POST /<资源>`；更新用 `POST /<资源>/:id`（`PATCH` 同义），请求体带 `revision`。
- 平台管理员由 system 库的 `platform_admins` 表显式授权，不继承任何租户角色；用全局令牌调用 `/platform/*`。
- 租户 owner 可以改合约、任免 admin；admin 管普通成员和组，不能任免 admin 或 owner。
- 邀请码只在第一次创建时返回明文；同一 `Idempotency-Key` 重放时返回同一对象，带 `code_returned: false`。

S0 不提供邀请管理 API，用本地 seed 命令创建租户、成员和邀请码；`POST /invites` 在 S1 实现。

## 租户管理

平台合约签发、租户配置和旧写入入口的兼容规则见[能力合约 HTTP 接口](capability-contract.md#http)。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/members`，`/members/:id` | 成员台账与详情。仅户主可通过 `user_id` 添加已有 OneX 用户。成员返回 `disable` 动作时可更新 `status` 为 `disabled` 或 `active`。 |
| PATCH | `/members/:id/password` | `{new_password}`，重置允许管理的本租户成员密码，204。 |
| GET/POST | `/groups`，`/groups/:id` | 组 |
| POST | `/invites` | 仅户主使用 `{role, group_id, max_uses, expires_in_ms}` 生成成员邀请码（只返回一次）。 |
| GET/PUT | `/contract` | 当前租户合约 |
| GET | `/balance` | 余额、已预留、本月消耗 |
| GET | `/quota/usage` | 本月配额用量（v0.12）。`?scope=member&id=` 或 `?scope=group&id=`，返回 `{scope, id, quota_milli, used_milli, reserved_milli, remaining_milli}`：`used_milli` 只含本月 `settle`，`reserved_milli` 是仍 active 的租约预留，`remaining_milli = quota_milli − used_milli − reserved_milli`（可为负，表示已被超出，上界是相关成员所有设备 active 租约之和）；`quota_milli` 为 null 时 `remaining_milli` 也为 null。台账行和 `/me.quota` 的 `month_used_milli` = `used_milli + reserved_milli`。owner、admin 可查全部；group_admin 只能查本组及子组；member 只能查自己。无权查看的对象与不存在的对象一律返回 404，不区分 |
| GET | `/ledger` | 橡皮流水。 `overage_pending` 单列超租约待核对的差额，`amount_milli` 不计入余额、预留或本月消耗。 |
| POST | `/platform/ledger/topup` | 平台管理员为租户充值橡皮，全局令牌，`{tenant_id, amount_milli, note?}` |
| GET | `/devices`，`/devices/:id` | 设备台账 |
| POST | `/devices/:id/diag` | 租户 owner、admin 或平台管理员发起。`{kind}`，返回 `diag_id` |
| GET | `/diag/:id` | 查询状态。日志包可取回时返回 OneX 同源 `download_url` |
| PUT | `/diag/:id/upload` | 指定设备以有效设备令牌上送 `application/x-tar` 日志包 |
| GET | `/diag/:id/download` | 对发起诊断有权限的身份下载未过期日志包，通过 OneX API 鉴权。对象存储保持私有 |
| GET | `/audit` | 本租户审计台账。仅限持有本租户令牌的 owner。支持 `action` 精确筛选、`q` 在动作、操作者和目标上按字面搜索，以及通用分页。 |

审计按 `at` 倒序，再按 `id` 倒序。记录返回 `id`、`actor`、`action`、`target`、`at`、`revision: 1` 和 `actions: ["read"]`。列表和 `/me` 通过 `read_audit` 声明入口权限。读取台账不新增审计记录。详情字段、备注和对话内容不进入返回值或搜索范围。

## 成员派工与签收

新派工要求同一租户内的发起成员与接收成员均获签有效的 `lntn` 发行。任务只对发起人和接收人可见。网页入口为 `/#/tenant/work`。接收人离线时任务保存在租户库，下次登录即可查看。流程全程使用成员身份，模型和额度没有参与。

| 方法 | 路径 | 参数和结果 |
| --- | --- | --- |
| GET | `/member-tasks/recipients` | 按通用分页查可派工的其他成员。可选 `cave_id` 限制为本洞天已加入者。传 `purpose=dispatch` 时要求发起人获签灵通并按候选人返回 `receive_task` 动作。 |
| GET | `/member-tasks` | 通用分页。`box=inbox` 为收到的任务，`box=sent` 为发出的任务。可选 `cave_id` 只查本人在指定洞天的任务。列表通过 `create_member_task` 声明派工动作。 |
| POST | `/member-tasks` | `{assignee_id,title,description?,cave_id?}`。创建成功返回 201。标题最多 160 字符，说明最多 4096。提供洞天时，其模板须允许派工，双方须已入洞且获准使用洞天包。独立派工也在事务内复核双方的灵通资格。历史独立任务可继续按参与者权限查看、交付、签收。 |
| GET | `/member-tasks/:id` | 返回双方、标题、说明、状态、任务修订、交付版本、各版文本及摘要、退回理由和最终收据。其他成员或其他租户查询同一 ID 得到 404。 |
| POST | `/member-tasks/:id/claim` | 接收人提交 `{revision}` 接单，状态从 `assigned` 变为 `working`。 |
| POST | `/member-tasks/:id/deliver` | 接收人提交 `{revision,content}`，状态从 `working` 变为 `submitted`。每次交付固定一版正文和其 UTF-8 字节的 SHA-256。正文必填，最多 16384。可选 `bundle_base64` 随同该版写入一份 Git bundle。 |
| GET | `/member-tasks/:id/deliveries/:version/bundle` | 任务参与者下载固定版本附件，返回原始字节与 SHA-256 ETag。附件不存在或任务不可见时返回 404。 |
| POST | `/member-tasks/:id/return` | 发起人提交 `{revision,delivery_version,reason}` 退回当前待验版，状态变为 `working`，原文及退回理由保留。理由必填，最多 1024。 |
| POST | `/member-tasks/:id/accept` | 发起人提交 `{revision,delivery_version}` 签收当前待验版。同一租户数据库事务写入唯一签收收据和 `accepted` 状态。收据记录版本、内容摘要、签收人及时间。 |

任务修订随操作递增；交付版号从首次交付的 1 起递增。更新操作均返回 200 和详情，参与者没有对应身份权限时返回 403，状态、任务修订或交付版号冲突时返回 409。列表和详情按当前调用者返回 `actions`。一方成员停用后，当事人失去租户访问权，另一方可读历史；任务写入及旧写请求重放均须双方仍然有效。文本上限按 UTF-16 码元计，必填项须有非空白内容。字符须为有效 Unicode 且不能含 NUL。交付请求体上限 6 MiB，其余操作上限 128 KiB，超过上限返回 422。连接中断后可用同一 `Idempotency-Key` 和相同请求重试。重放后可再读取详情确认当前状态。

附件原始字节最多 4 MiB，以规范 Base64 编码。支持头部不超过 64 KiB 的 Git bundle v2、v3 自包含或增量包，增量包的接收方需自备先决提交。服务端校验文件头、引用行和 pack 尾部摘要，记录整文件 SHA-256，原始字节按租户、任务和交付版号不可变保存。客户端可用 `git bundle verify` 在目标仓库核对先决条件。带附件的交付详情包含 `bundle:{size,sha256,actions:["download"]}`，原文本交付保持原有响应。签收此版时，发起人须先取件，再在签收请求传入对下载字节计算的 `bundle_sha256`。缺少本版取件记录或摘要错误返回 409；成功收据同时返回正文和附件摘要。

### 有预算的 Codex 委派

执行人接单后可在“我的工作”内授权本次 Codex 任务，在自己已登录的 Edge 工作目录执行页面给出的命令。授权 ID 供寻址，绑定和实际模型请求沿用本机受管设备凭据。首次绑定固定设备和启动会话，首笔预留另固定核心回流中的原生会话。普通启动和人工交付继续沿用原入口。

| 方法与路径 | 调用者及语义 |
| --- | --- |
| GET `/member-tasks/:id/delegations` | 任务双方分页读取记录。返回任务 `revision`。列表动作 `delegate` 表示可授权，单项 `launch` 表示可显示启动命令，`stop` 表示可停止。 |
| POST `/member-tasks/:id/delegations` | 具有当期灵通签发的已接单执行成员提交 `{revision,agent:"codex",budget_milli}`。须有有效 Codex 授权，正整数预算按毫橡皮记录。同一任务同时最多一个有效授权。 |
| POST `/member-tasks/:id/delegations/:grant/stop` | 任一任务参与方提交 `{revision}` 停止后续付费请求。两种成员写操作支持幂等键，并推进任务修订。 |
| POST `/edge/task-delegations/:id/bind` | 设备 Bearer 提交 `{session_id,agent:"codex",root_hash?}`。洞天任务要求受管启动目录摘要匹配执行成员在本设备为该洞天绑定的工作空间，成功回执带 `workspace_id` 和 `cave:{id,template,template_version,rules,excerpt}`。Edge 将模板规约和成员显式发布的材料分别交给 Agent。Server 对摘录读取记审计，原始会话、私有目录不会进入回执。独立任务兼容旧 Edge。 |
| POST `/edge/task-delegations/:id/reserve` | 设备逐请求提交 `{session_id,native_session_id,request_id,reservation_nonce,model_id,lease_id,reserved_milli}`。事务内重新核对任务、双方成员、Agent、模型、设备、租约、会话和可用预算。成功响应含 `request_id`。同设备重复请求号返回 409。 |
| POST `/edge/task-delegations/:id/cancel-unstarted` | 预留回执不明且尚未发出上游请求时，绑定设备提交 `{session_id,request_id,reservation_nonce}` 撤回。Server 释放对应预留，记住该请求号，拒绝延迟到达的预留。已见用量的请求返回 409。|

已绑定的设备通过 `POST /edge/task-delegations/:id/result` 提交 `{session_id,content}` 返回最终答复。成功后终止新请求，返回正文的 SHA-256，同一答复可幂等重试。先停止或撤权则拒绝新结果。任务双方从 `GET /member-tasks/:id/delegations/:grant/result` 显式读取正文，每次读取写审计。执行成员可将答复填入交付草稿，核对后沿用任务的版本交付和签收。

每个授权分别显示预算、已用、待核销和超出预算的实耗。租约仍是租户收费依据。Server 只有收到设备、请求、原生会话、型号和租约均匹配的完整用量时，才在同一笔用量事务中用实际费用替换任务预留。断线、未知用量或进程退出保留待核销金额。停止、成员停用、绑定设备停用或任务交付都终止新请求；已放行的请求仍按实耗记账。每次再次授权需要执行成员明确给出新的预算。

### 任务资料的保留

Server 当前持续保存任务标题及说明、各版交付正文及退回理由、Git bundle 原始字节、委派最终答复和签收收据。签收后，任务双方仍可按原有权限查看历史版本和取件。任务资料的保留期限、起算时间，以及正文到期后应保留哪些收据和摘要，待产品确定。

租户配置的 `session.retention_days` 从 Agent 会话结束时起算，到期清理服务端的会话事件和分享记录。委派材料或答复若也出现在回流的会话里，该份副本随会话清理，任务记录仍按上一段保留。带 `Idempotency-Key` 的派工写操作还会缓存当时的任务详情，其中可含交付正文和退回理由。该响应按幂等键的有效期重放，过期记录在同库后续写入幂等记录时清理。

## 成员洞天

成员网页在「我的工作」读取 `/caves` 的服务端动作。平台先发布第一方 Tooth v1 的 `skill` 发行，再在成员有效合约的 `access.tools` 签发该发行。人工网页操作可以没有 Agent、模型和执行设备。Server 核对已签发的发行 ID、受信名称和版本、精确制品摘要、发布状态和制品可用性。Agent 的安装另按目标、设备和授权筛选。

灵通发行 `lntn@1.0.0`，目标为 Claude Code、Codex CLI 和 Kimi Code CLI。用 `bun server/src/lntn/tooth.ts --release-metadata` 生成登记元数据，以 `bun server/src/lntn/tooth.ts` 生成上传制品。沿用 Tooth 原有的上传、发布、合约签发及撤权入口。灵通携带派工前核实的技能、洞天模板和既有的只读进度工具描述。旧发行可继续读取获准洞天；灵通新增能力要求单独签发受信的 `lntn` 发行。切换发行沿用洞天 ID、成员、工作空间绑定及原生会话。

`onex-dongtian@1.0.0` 的目标为 Claude Code、Codex CLI。`1.0.1` 增加 Kimi Code CLI 的技能装配，两版使用同一制品。旧租户可继续沿用已签的 1.0.0。要启用新目标，发布 1.0.1 并在合约中选择新发行，同名两版不能同时签给同一适用宿主。运行 `bun server/src/dongtian/tooth.ts --release-metadata` 获得用于登记新发行的 JSON，运行 `bun server/src/dongtian/tooth.ts > /tmp/onex-dongtian.json` 构建上传的原始字节。技能与模板取自同一个 [Agent Plugins 1.0 标准包](../server/src/dongtian/plugin/plugin.json)。成员网页与 Server 命令处理器随产品版本交付。任务委派的可执行宿主仍见本契约的委派接口。

| 方法及路径 | 语义 |
| --- | --- |
| GET `/caves` | 分页列出本人已创建、已加入、受邀的洞天。可创建时给出 `create`。未获包时为空列表和空动作。其他洞天与规则入口须有包授权。 |
| POST `/caves` | `{title,template,occurred_at?,source?,invitee_ids?}`，必须带 `Idempotency-Key`。模板取 `discussion`、`personal`、`review`。名称上限 200 字符，首次至多邀请 32 位其他有效成员。Server 在同一租户事务生成洞天 ID、创建者身份、初始邀请和审计，返回 201。无需绑定目录。 |
| GET `/caves/:id` | 待加入者只见邀请概要。已加入者可见共享摘录、成员、模板规则和自己的执行位置。原会话引用和自动创建的来源任务仅创建者可见。无关系成员查询返回 404。读共享摘录逐次审计。 |
| POST `/caves/:id/invitations`、`/caves/:id/accept-invite` | 创建者以 `{user_id}` 邀请，受邀者接受后才能读取共享材料。已有摘录的洞天扩大受众时复核来源成员的有效身份及分享授权。重复接受、重复邀请不会叠加成员身份。 |
| GET `/caves/workspaces`、POST `/caves/:id/workspaces` | 分页选择本人有效设备的核心工作空间，提交 `{workspace_id}` 建立位置关联。一个洞天可关联不同设备，同一工作空间可用于多个洞天。关联保留原会话权限。 |
| POST `/caves/:id/template` | 创建者提交 `{template,revision}` 并按返回的修订继续操作。沿用洞天 ID、成员、材料和已有任务。评审模板开放新的双人任务，讨论及个人模板可继续查阅或完成已有任务。 |
| GET、POST `/cave-creation-rule` | 本人可读或以 `{enabled,revision}` 设置“签收独立任务时创建私人评审洞天”。默认关闭。签收事务核对当期包授权，生效时记录规则修订、来源任务和新洞天。原任务保持其参与者范围。 |

1.1.0 在原有规则基础上增加 `cave-progress.json`，声明只读工具 `cave_progress`。用 `bun server/src/dongtian/tooth.ts --with-progress --release-metadata` 生成发行登记信息，用 `bun server/src/dongtian/tooth.ts --with-progress` 生成制品。管理员在合约中选择这次发行后，Edge 会为通过实测的宿主版本装配 stdio 工具。已有 1.0.x 签发继续使用原有内容。

灵通 `lntn@1.1.0` 增加只读工具 `lntn_draft_inspect`。平台以 `bun server/src/lntn/tooth.ts --with-draft-inspect --release-metadata` 生成登记信息，运行 `bun server/src/lntn/tooth.ts --with-draft-inspect` 输出对应制品。需要这一能力的成员须签发该版本。1.0.0 的生成命令、制品摘要和工具清单继续生效。

`lntn@1.2.0` 沿用上述只读工具，新增共工启动范围与小洞天的技能说明。使用 `bun server/src/lntn/tooth.ts --with-workflows` 输出制品，追加 `--release-metadata` 输出登记信息。升级的 CLI、Edge 和 Server 向持有有效灵通签发的成员提供下列目录操作。

### 共工启动与小洞天

设备通过 Bearer 及与令牌一致的 `X-OneX-Device-Id` 调用 `POST /v1/edge/lntn/gngn/prepare` 和 `POST /v1/edge/lntn/gngn/start`。两者复核当前签发、已加入的父洞天、该成员和本设备绑定的规范根目录。设备提交 `parent_cave_id,parent_root_hash,parent_directory_id`，分别来自最近的有效标记、规范路径与实际目录对象。

| 范围 | 请求 | 生效条件 |
| --- | --- | --- |
| 整个已有洞天 | `scope="cave"` | 创建者在目标设备选择整洞天启动。`start` 启用共工并按需切换到多人评审模板；模板变化时递增洞天修订，已是评审模板时保留修订。 |
| 其中一项工作 | `scope="task",child_name,child_root_hash` | `prepare` 为该父位置和直接子目录预留稳定的 `cave_id`。Edge 本地创建该子目录及绑定后，`start` 追加 `cave_id,directory_id`，在一个事务内建立独立子洞天、工作区、父子关系、初始创建者成员身份及共工启用记录。 |

成功启动返回 `enabled,cave_id,parent_cave_id,workspace_id`，单项启动另返回 `parent_workspace_id`。网络重试复用相同位置与洞天 ID；位置或目录身份冲突返回 409。小洞天可以继续作为父洞天。创建者将已启用洞天的模板改回个人或讨论时，关闭其共工流程，保留该洞天和工作区层级。

持有灵通签发的已加入成员在 `GET /caves/:id` 可见 `gngn.enabled`、有权查看的 `parent_cave` 及可用动作。按 `read_subcaves` 调用 `GET /caves/:id/subcaves`，分页查询本人同时加入的下级洞天。`GET /observe/work/:id/events` 按所选洞天直接读取；每个事件沿用自己的 `work_id`、原会话阅读权限与审计。

受管会话使用 `POST /v1/edge/lntn/draft-inspect`。Agent 提供 `{cave_id,draft_id}`，onexd 验证本次启动专用的能力凭据，代为附上设备 Bearer、`session_id` 和 `release_id`。Server 核对当前签发的精确 1.1.0 发行、活动会话的设备和所有者、获准宿主、洞天成员及执行位置。随后按所有者、洞天、草稿 ID、作者授权的原生会话 ID 读取一个当前版本，逐次审计，返回草稿详情和 `actions:["read"]`。未授权给该会话的草稿返回 404，撤回有效发行返回 403。创建、编辑、提交和列举草稿通过本人 Web 或 CLI 入口完成。

受管会话的 `POST /v1/edge/cave-progress` 使用设备凭据，输入为 `{release_id,session_id,cave_id}`。Server 逐次核对活动设备、会话所有者、宿主、当期签发的进度组件（`lntn@1.0.0`、`lntn@1.1.0` 或 `onex-dongtian@1.1.0`），以及该成员已加入的洞天与执行位置的绑定。灵通使用已确认的最新启动或恢复事件，可继承该事件已核验的项目根绑定；没有继承标记时按本次实际上报的目录精确匹配。后续恢复、结束、采集缺口和等待回流补齐都会影响位置判断。旧发行继续按会话的核心工作空间精确匹配。成功返回 `{cave_id,revision,task_counts}`。修订为洞天配置修订，任务数量按当前成员参与的任务状态实时统计。凭据无效返回 401，撤权返回 403，会话未就绪、未加入或当前位置无绑定返回 404。响应没有会话正文、任务标题和路径。

成员显式分享摘录时，`source` 为 `{session_id,seq,excerpt}`。Server 核对本人会话、当期 `session.share`、原始消息已确认且未过期、摘录是其中连续原文，最长 2048 字符。系统注入和工具结果不能充当来源。共享的是独立保存的摘录，其读取逐次审计。留存期与原会话独立。

创建回执区分客户端发生时间 `occurred_at` 和服务端首次确认时间 `created_at`。同成员同键同意图在重开数据库后仍返回原 ID 和当前可见详情，异意图返回 409。创建、中断重试和改模板均不会扩大对历史会话或其他成员文件的读取权限。停用发行或撤回签发后，洞天入口下线，洞天内写入与新执行按当期授权拒绝。既有核心工作空间、会话和独立任务继续沿用原权限。

## 会话停止

`POST /edge/sessions/:id/stop` 接受租户 Web Bearer 或设备 Bearer。调用者只能请求停止本人的会话，设备凭据还限于本设备。`PUT /edge/sessions/:id/status` 保留 `{status:"ended"}` 作为兼容输入，与 POST 走同一受理路径。

首次受理写入 `stop_requested_at`，并返回 `status: "stop_requested"` 和 `ended_at: null`。重复受理不会再次写入审计或推进修订。有效期内重放 `Idempotency-Key` 返回原受理快照，查询当前状态请用 `/observe/sessions`。

已请求停止的会话收到所属设备的有效 `session_end` 退出回执后才写入 `ended_at`。正常退出与非零退出分别记录为 `completed` 和 `failed`。桌面宿主仅确认进程退出时保留 `desktop_process_exited` 原因。`daemon_restart` 表示监视器丢失，将会话标记为 `disconnect_pending_verification`。Server 用现有的 `(device_id, seq)` 去重，并按生命周期序号防止旧回执结束已恢复的会话。停止接口返回的是 Server 持久化回执，当前接口没有按会话 ID 下发宿主停止指令。

## 监察

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/observe/people` | 人员台账：`session_count`、`cost_milli`（全部时间）、`month_cost_milli`（本月，Asia/Shanghai）、`last_active_at`、`last_agent`（最近会话的 Agent，无会话时为 null）、`quota_milli`、`month_used_milli`（个人配额口径，同 `/members`） |
| GET | `/observe/workspaces` | 按可见会话聚合工作空间，返回通用分页。按 `last_active_at` 倒序、`id` 升序排列。 |
| GET | `/observe/sessions` | 会话台账，按 `started_at` 倒序、`id` 升序。新增 `workspace_id`、`stop_requested_at`、`end_reason`、`end_outcome`。保留主会话轮次 `turn_count`（排除子 Agent 和系统注入）、`event_count`、`cost_milli`、`pending_usage_count` 等摘要字段和原有动作。 |
| GET | `/observe/sessions/:id/workspace-options` | 本人会话的可选目标空间。通用分页，按名称、ID 升序，`q` 搜索显示名称或 ID。 |
| PUT | `/observe/sessions/:id/workspace` | 本人明确重归档。请求头 `Idempotency-Key`，JSON 请求体 `{workspace_id,revision}`。 |
| GET | `/observe/sessions/:id/events` | `?after_seq=`，对话事件；每次读取写审计。只有会话对象的 `actions` 含 `read_content` 时才能调用；`read` 只表示能看摘要 |
| GET | `/observe/stream` | SSE，推送新会话和新事件的摘要 |

### 工作空间与会话筛选

两个列表先应用当前租户和现有会话摘要权限，再同时应用所有筛选。空间行的 `session_count` 和 `last_active_at` 只统计匹配的可见会话。最近活动取会话的最后事件时间，缺失时取开始时间。零条匹配会话的空间省略。工作空间列表的 `total` 为组数，会话列表的 `total` 为会话数。

工作空间台账可带 `parent_workspace_id=root` 查看顶层，或用具体 `wsp_…` 查看下一层。层级查询先筛选可见会话，再沿当前成员有权查看的父子关系归组；有可见后代的上级可以显示零个直属会话。`session_count` 始终为直属数，层级行的 `last_active_at` 含可见后代活动，`child_count` 计可见的直接子工作区，`read_child_workspaces` 表示可展开。没有可见关系时，使用原有工作区视图。省略该参数的调用者继续获取平表。

| 可选参数 | 语义 |
| --- | --- |
| `user_id`、`device_id`、`agent` | 精确匹配。Agent 取服务端托管 Agent 枚举。 |
| `started_from`、`started_to` | 按会话开始时间查询，含下界、不含上界。接受 UTC 时间，如 `2026-12-03T00:00:00Z`，小数秒最多三位。 |
| `status` | `active` 选取未请求停止、未断连待核且无终态的会话；`stop_requested` 是已持久化停止请求、等待宿主回执；`disconnect_pending_verification` 是监视器重启但尚无宿主终态证据；`ended` 选取已写入终态时间的会话。终态 `end_outcome` 为 `completed`（正常退出）或 `failed`（运行失败），未知退出原因保留为 `ended`。 |
| `workspace_id` | 指定 `wsp_` 加 32 位小写十六进制的空间 ID，或使用 `unassigned` 查看未关联会话。省略时包括全部可见会话。 |
| `q` | 在会话 ID、Agent、模型的拼接文本中进行大小写不敏感的字面搜索，沿用原会话搜索口径。 |

空间行返回 `{id,display_name,device_id,session_count,last_active_at,actions:["read"]}`。没有名称的空间显示为“工作空间 ”加 ID 后八位。未关联的可见会话合为一行，`id="unassigned"`、`display_name="未关联工作空间"`、`device_id=null`。UI 钻取时保留当前筛选，加上所选行的 `workspace_id` 重新分页查询会话。详情继续按原会话 ID 读取。

### 本人重归档

1. 会话的 `actions` 包含 `reassign_workspace` 时显示入口。调用 `workspace-options` 分页读取本人同设备、区别于当前空间的已有目标，包括空空间。每项返回 `id`、`display_name`、`device_id` 和 `actions:["read"]`。
2. 选择目标后，PUT 请求使用目标 ID 和当前会话的 `revision`，为本次操作生成幂等键。成功返回 200 和 `{id,workspace_id,revision}`。变更写入 `session.workspace.reassign` 审计，记录操作者、会话、时间、前后空间及版本，并将归属来源记为 `manual`，后续回流尊重该归属。原有事件、时间、用量、分享和正文权限均沿用。版本匹配且目标已是当前空间时，返回当前版本。
3. 响应丢失时用相同键和请求体重试。24 小时内重放原成功结果。版本冲突或同键异参返回 409，版本冲突时重新读取会话，由用户确认后用新键提交。缺少幂等键、非法 ID 或版本返回 422。他人会话、未知目标、其他成员或其他设备的目标均返回 404。
4. 实际变更提交后，现有 `/observe/stream` 按原摘要可见范围推送 `{type:"workspace",user_id,session_id,previous_workspace_id,workspace_id}`。未关联来源为 `unassigned`。UI 用既有筛选刷新受影响的空间和会话分页，保留会话 ID 继续读取详情。回流的 `session`、`event`、`usage` 和 `cursor` 通知沿用现有结构，重连时重读当前页。

## 平台

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/platform/tenants` | 租户，列表与创建支持可选 `short_name` |
| GET/POST/PATCH | `/platform/tenants/:id` | 租户详情、更新，`short_name: null` 清除简称，省略保留；简称允许重复 |
| GET/POST | `/platform/providers`，`/platform/models`，`/platform/rates` | Provider、模型、倍率。`/platform/models?provider_id=`、`/platform/rates?model_id=` 在服务端过滤，`total` 和 `cursor` 都按过滤后的结果计算 |
| GET | `/platform/agent-families` | Agent 品类台账，按品类分页 |
| GET/POST | `/platform/agent-releases` | Agent 发行目录，支持按 `agent` 精确筛选 |
| GET / POST | `/platform/agent-releases/:id/push-preview`（GET）、`/platform/agent-releases/:id/push`（POST） | 预览及确认向已有授权成员提供该版本，见[制品库契约](maintenance-releases.md#agent-制品库) |

## 运维

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 健康，含版本和提交 |
| GET | `/openapi.json` | 机器可读接口描述，供 Agent 调用 |

## 配额在台账中的展示（v0.12）

- `/members` 与 `/groups` 的每行加 `month_used_milli`（本月已结算 + 仍 active 的租约预留，口径同 `data-model.md` 配额一节）。不新增页面专用接口。
- `/me` 加 `quota`：`{quota_milli, month_used_milli, remaining_milli, limited_by}`，`limited_by` 为 `member`、`group:<id>` 或 null（不限），供 Desktop 与管理端提示。`limited_by` 是组时，三个数是该组的合计，普通成员也能看到；这是提示所需，允许（v0.13）。普通成员仍不能经 `/quota/usage` 查组。

## 能力合约的 Agent 制品

- `GET /v1/contract` 增加 `agent_releases`。每项含固定发行 ID、Agent、版本、系统、架构、SHA-256、大小及 `available`。
- `GET /v1/contract/agent-releases?q=&cursor=&limit=` 向租户 owner/admin 分页返回启用且已缓存的可选发行。
- 户主在 `PUT /v1/contract/configuration` 的 `configuration.agent_release_ids` 中可按 Agent、系统、架构各固定一项，发行须属于已启用的 Agent。清除固定项后跟随平台目录。尚未签发的租户可经旧 `PUT /v1/contract` 为原有范围增加固定限制，现有固定项在对应 Agent 仍开启时须保留。
- 保存合约时冻结原始发行身份并写审计。没有固定版本的目标跟随平台已启用的缓存发行。固定发行不可用时该目标暂停供给。固定发行的平台要求支持 Server 制品缓存的 Edge。
- `GET /v1/contract/effective?os=&arch=` 向已选择租户的成员返回合约修订、指定平台实际可用的受管发行及当前生效的模型和倍率。Agent 状态为 `available`、`unavailable` 或 `qualification_required`。模型及倍率与 Edge 下发使用同一解析，响应省略上游 URL、代理和密钥。
- 设备下载及平台管理接口见 [维护与发布](maintenance-releases.md)。

## 监察统计与 Parquet

- `GET /v1/observe/statistics?from=YYYY-MM-DD&to=YYYY-MM-DD&agent=&user_id=`。按北京时间自然日（两端含当日），缺省为最近 30 天，支持近 90 天以内不超过 30 日的区间。`user_id` 可选，指定不存在或不在当前可见范围的成员返回 404。返回 `totals`、`daily`、`agents`、`models`、`as_of` 和 `actions`。既有统计包括新增会话、事件、用户轮次、请求、输入输出与缓存 Token、毫橡皮及待结算请求。孤立用量归到 `unknown`。活跃人数按查询范围内去重，不能相加合计。
- `models` 按模型统计通过同一日期、Agent 和成员过滤的用量。每行含模型 ID、显示名、活跃人数、请求条数、输入、输出、缓存读、缓存写、用量记录费用及待核验条数。没有可用 ID 的记录按留存型号归集。`repriced_requests` 和 `recomputed_milli` 汇总请求的最新历史重算结果，没有重算金额时 `recomputed_milli` 为 `null`。原用量记录费用对应请求记录，实际扣款沿用账本口径。
- `GET /v1/observe/statistics/parquet` 使用相同过滤条件，返回按日期及 Agent 汇总的 Parquet。成功导出写入租户审计 `observe.statistics.export`。
- 统计与会话摘要使用相同的当前可见范围。JSON 在 `user_id` 字段回显已通过授权的成员筛选值，未筛选时为 `null`。统计和导出只提供汇总字段，正文、原始用量单据和其他身份信息由各自接口按权限提供。私有快照按租户隔离，从 SQLite 生成。配置 RustFS 时，每 15 分钟将活跃租户的最新快照同步至私有存储。DuckDB 执行 Parquet 查询，在线事件及计费仍写 SQLite。

## Desktop 用户反馈

- `GET /v1/edge/issues?q=&cursor=&limit=` 使用活动设备令牌，按设备所属租户和用户返回本人记录。已有反馈初始状态为 `open`，列表包含 `status,revision,updated_at`，按提交时间分页。
- `POST /v1/edge/issues` 使用活动设备令牌，JSON `{text,images:[{mime,data}],logs}`；最多 3 张 base64 图片，MIME 为 PNG/JPEG/WebP，每张不超过 1 MiB；日志最多 28 条、总大小不超过 100 KiB。提交文本不超过 20,000 字符。每用户每小时最多 20 条。
- `GET /v1/platform/issues?q=&status=&cursor=&limit=`、`GET /v1/platform/issues/:id` 与 `GET /v1/platform/issues/:id/images/:index` 仅平台管理员会话可访问。图片响应经鉴权，设置 no-sniff。
- 两端的 `GET …/issues/:id?before_revision=` 返回反馈详情与最近 20 条活动。活动按修订倒序排列，字段为 `revision,role,text,status,created_at`，`role` 为 `platform` 或 `member`。用返回的 `next_before_revision` 加载更早记录。Desktop 使用活动设备令牌，只能查看本租户本人提交的反馈。
- `POST …/issues/:id/activities` 需要 `Idempotency-Key` 与 `{revision,text?,status?}`。回复为最多 1,200 字符的纯文本。平台管理员可回复、调整状态或同时执行两项操作。状态为 `open`（待处理）、`in_progress`（处理中）、`resolved`（已解决）、`closed`（已关闭），可重新打开。提交者可补充回复。修订冲突返回 409，客户端保留草稿并读回最新详情。成功操作原子追加活动并更新当前修订，历史记录保持可读。
- 图片在平台管理界面呈现；日志只存诊断白名单字段，并由 master 展开查看。

### 按洞天读取已归属的原生事件

`GET /v1/observe/work/:id/events` 使用成员 Bearer，要求当前灵通签发和已加入的洞天。支持通用分页和按事件种类搜索，返回事件的 `work_id`、设备、序号、原会话、类型、时间与原始 payload。结果按发生时间、设备和原序号排序。原会话正文权限、已有分享、保留期限与已确认的回流游标共同限定列表和总数。每次读取记入 `observe.work.events.read` 审计。未加入返回 404，缺少灵通授权返回 403。有洞天归属的私人消息只有其原有读者可见。

### 灵通的成员派工草稿

成员网页使用 `/v1/lntn/drafts`。本人 Edge CLI 使用设备 Bearer 访问 `/v1/edge/lntn/drafts` 下的相同操作，归属从凭据解析。两个入口共享草稿 ID 与修订。每次请求都复核当期灵通签发。受管 Agent 通过单独的定向只读 MCP 请求核对草稿。所有详情响应都在同一事务记录 `lntn.draft.read` 审计。

| 操作 | 输入与返回 |
| --- | --- |
| GET 集合 | 通用分页，可用 `q` 搜标题、`cave_id` 筛选洞天。仅列本人的草稿和已提交记录，条目省略说明正文。可新建时集合动作含 `create`，限定洞天时按当前成员资格及洞天模板判断。成员任务列表的 `list_member_task_drafts` 动作控制入口。 |
| POST 集合 | 提交 `assignee_id,title,description?,cave_id?,inspect_session_id?`。收件人使用稳定成员 ID，标题和说明沿用任务的 160、4096 UTF-16 码元上限。返回 201。可携带 `Idempotency-Key`；同一用户可跨 Web 和 CLI 以同键同意图重试并取回当前草稿，不同意图返回 409。 |
| GET `/:id` | 返回 `id,revision,assignee_id,title,description,cave_id,inspect_session_id,status,task_id,actions`。ID 为 `draft_` 加 ULID。其他成员（包括收件人）查询返回 404。 |
| PATCH `/:id` | 提供 `revision` 和要修改的草稿字段。省略字段沿用原值，`cave_id:null` 清除归属；更改收件人、内容或洞天会清除旧的会话查看授权，明确提供 `inspect_session_id` 可重新授权。过期修改返回 409，对前一修订原样重试可获得已保存结果。 |
| POST `/:id/submit` | 仅接受 `{revision}`，目标或正文的变化须先修改草稿。Server 在写事务内重新核对双方资格、洞天权限及模板，创建成员任务并记录唯一的 `task_id`，将状态从 `draft` 更新为 `submitted` 并推进修订。重放被提交的修订返回同一任务。 |

`inspect_session_id` 是作者明确选定的、位于当前洞天执行位置的本人活动会话。省略时仅作者可查看。草稿创建、读取、修改和会话检查均不会向收件人派工。提交只交付本次已保存的标题和说明，在任务详情中按成员身份访问。

### 我的 Edge 目录快照

从目标设备运行 `onex lntn directories publish <目录>`，把本次选定根的末段名称和直接子目录名称发布给该设备的 OneX 成员本人。每个设备只保存最近一次发布；在设备运行 `onex lntn directories clear` 即可清空。浏览页面不会写入本机文件、建立洞天绑定或启动 Agent。

| 方法 | 路径 | 权限和结果 |
| --- | --- | --- |
| POST | `/v1/edge/lntn/directories` | 设备 Bearer 与 `X-OneX-Device-Id` 须匹配，成员具有当期灵通签发。请求含 `root_name`、最多 256 项的 `names` 和毫秒采集时刻 `captured_at_ms`。服务器返回 201 和 `snapshot_id`、`captured_at`、`expires_at`、`count`。 |
| DELETE | `/v1/edge/lntn/directories` | 当前设备可清空自己的快照。撤销采用相同的设备身份核对，撤回包签发后仍可清除。 |
| GET | `/v1/lntn/directories` | 成员登录，当前具有灵通签发，按 `cursor`、`limit` 分页列出本人有效设备。每项有 `device_id`、`name`、`os`、`online`、采集与过期时间，有效快照还提供 `root_name`、`snapshot_id` 及 `browse` 动作。 |
| GET | `/v1/lntn/directories/:device_id?snapshot_id=...` | 逐次核验设备仍属于读者、签发和策略修订有效。按同一快照与分页游标返回 `items:[{name,relative_path}]`，同时返回设备状态及采集、过期时间。其他成员设备为 404，快照发生覆盖、清空、过期或签发修订变化为 409，读者失去灵通授权为 403。 |

快照最多有效 15 分钟。离线但仍有效的设备可提供上次的快照，在线状态与采集时间分开显示。目录名不包含路径分隔符；CLI 只列普通可显示名称，忽略文件、隐藏目录和链接。它在 Unix 上逐级打开目录句柄且拒绝符号链接，在 Windows 上只接受本机盘路径并排除重解析点。跨端浏览接口不接受路径或遍历指令。选择更深一层须在该设备重新显式发布根。存储在下一次发布或主动清空时覆盖，到期后的访问由服务器拒绝。读取结果只用于选择候选位置，实际执行仍须在目标 Edge 重新核实目录及洞天归属。

#### 指定自己的执行 Agent

新版 Edge 发布目录时可增加 `root_hashes` 和 `codex_release`。`root_hashes` 按本次已列出的叶名称索引，每项包含规范目录摘要 `root_hash`、文件系统对象身份摘要 `directory_id`，以及可选的最近标记 `cave_id`。两种摘要均以 64 个小写十六进制字符表示。只报告可验证的目录。可用的受管 Codex 通过 `{id,version,sha256}` 声明其发行身份。

成员读取设备详情时可附 `cave_id`。Server 核对本人活动设备、洞天成员资格、当前策略、有效快照、可用制品及精确宿主的预算委派能力，顶层返回 `agent_release` 或 `null`。每个目录带 `workspace_id`、`binding` 和 `actions`；有身份记录的目录还带两种摘要。`bound` 表示本地标记与服务端工作空间均归于所选洞天，`needs_binding` 要求成员明确选择加入，`unavailable` 缺少执行条件。仅 `select` 动作允许选择。目标 Edge 预备和绑定时另行核验实际目录身份、标记和受管发行。旧 Edge 发布的名称仍可用于普通浏览。

### 派给本人指定 Edge 的 Codex

使用成员 Bearer 访问 `/v1/lntn/self-requests`。服务端从登录身份确定所有者，逐次核对灵通签发。成员工作列表的 `list_self_requests` 动作打开入口。只有本人可读取自己的请求和结果。

| 操作 | 语义 |
| --- | --- |
| GET 集合、GET `/:id` | 集合按 `q,cave_id,cursor,limit` 分页返回摘要。详情提供正文、当前修订、预算、已用与待核销金额、目标、审阅时的洞天规约及摘录、`delegation_id` 和服务端动作。返回正文记录审计。 |
| POST 集合 | 保存草稿。字段为 `title,description,cave_id,device_id,snapshot_id,relative_path,agent,release_id,root_hash,directory_id,budget_milli,bind_if_missing`。本版支持有精确制品执行资格的 Codex。用户选择当前有效快照中的目录，服务端核对用户选中的目录与发行身份并保存审阅版本。同一 `Idempotency-Key` 和同一输入返回同一请求。 |
| PATCH `/:id` | 可在草稿中提交 `revision` 和修改字段，再次解析目标并生成新的审阅版本；请求目标、预算或材料发生变化后按新修订确认。 |
| POST `/:id/confirm` | 仅接受 `{revision}`。核对目标权限、快照、洞天材料和当前签发，原子生成一个 `sdg_` 授权。目录尚需接入时，`bind_if_missing` 须由用户明确同意。重试已确认修订返回同一授权。 |
| POST `/:id/stop`、GET `/:id/result` | 停止时提交曾看到的已确认修订。确认后每份请求只对应一项不可变授权，目标端并发绑定不会使已发出的停止失效。已停止或已完成的同一授权返回其当前回执，不重复停止。草稿修订或未来修订返回 409。已回传结果由本人显式读取，返回 `content,sha256,created_at`，每次记录审计。 |

在目标 Edge 选定的目录运行 `onex run codex --delegation <sdg_id>`。该端经设备认证向 `/v1/edge/task-delegations/:id/prepare` 提交 `session_id,attempt_id,agent,root_hash,directory_id,release_id`，收到 `cave_id,bind_if_missing`。此时尚未发布工作空间绑定。目标端就地核实目录身份，按已批准的意图确保标记后，用同一次启动身份和 `cave_id` 请求 `/bind`。Server 在事务内重查材料、制品与目录，再建立已批准的工作空间绑定并返回本版任务材料。未绑定时可以在该设备重新预检；新的预检取代此前未绑定的尝试。绑定后只有相同尝试和会话能重取绑定回执，其他尝试返回冲突。设备已改变、原位置被替换、快照在首次绑定前失效或洞天材料发生变化时，需重新核对。

`confirmed` 表示已授权，`bound` 表示目标已绑定，`running` 表示已有有效模型请求预留。最终答复成功回传后为 `completed`。付费请求与人工成员委派共用模型权限、租约、预算预留、撤回和实耗结算；任务材料仅包含当前请求标题、说明、已审阅规约及洞天摘录。已绑定任务的后续付费请求及结果回传复核设备、当前签发、会话、工作空间绑定和洞天材料。目录快照过期不会中断已经绑定的同一次执行。
