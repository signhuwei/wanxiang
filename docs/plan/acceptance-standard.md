# 验收标准：门槛、场景与反模式

2026-12-06 起草。本文件定义每个阶段的**出口硬门槛**。任何阶段不满足本文件的门槛，
不得宣布完成。它针对的是一轮真实教训：功能代码齐全但从未在真双机上跑过、
测试资产严重偏向单测、技能文档把流程写成合规清单导致 Agent 空转。

## 1. 门槛分级

每一级都必须能复跑，且复跑命令写在文档里。

| 级 | 名称 | 环境 | 能证明什么 | 不能证明什么 |
| --- | --- | --- | --- | --- |
| **L0** | 单元 | 无外部依赖 | 判定逻辑、状态机、序列化 | 任何跨进程行为 |
| **L1** | 进程内集成 | 假上游、临时库 | 事务、幂等、并发冲突 | 真实宿主、真实设备 |
| **L2** | 单机多身份 | 同一台机、多个 `ONEX_HOME`、独立设备身份 | 多设备身份的协议正确性 | 真实网络、真实跨机延迟、真实目录可见性 |
| **L3** | 物理双机 | 两台真实机器、两个账号 | 跨端全流程 | 规模与性能 |
| **L4** | 场景演练 | 真实用户 + 真实 Agent + 真实上游 | 可用性与体验 | 极端故障 |

**规则：任何涉及「多 Edge / 多成员 / 跨设备」的交付，出口门槛至少 L3。**
L2 只能作为开发期自检，不能作为验收依据。

现有实现的缺口：`docs/plan/lntn-foundation.md:60` 的跨端验收只做到 L2
（「在一台 Apple Silicon Mac 上注册两个独立 Edge 身份」），而它自己在 :19 / :62
承认两台真机的部分待做。这是所有跨端问题的测试级根因。

### 1.1 L3-MINUS 夹具（当前可用）

`tests/e2e/l3-two-device.ts` 用同一台机的两个独立 `ONEX_HOME`、两个不同成员账号
（A、B）、两个真实 `onexd` 进程和两个独立 outbox 起步。它报告为 **L3-MINUS**，
不是 L3：文件权限、跨机网络与真实多用户目录可见性都没有被证明（见 §4 反模式）。

```sh
ONEX_POC_DAEMON=<onexd> ONEX_POC_CLI=<onex> ONEX_POC_CODEX=<codex> \
  bun --no-env-file tests/e2e/l3-two-device.ts
```

可选变量：`ONEX_POC_DAEMON_OLD`（S4.5 旧/新 Edge 共存）、`ONEX_L3_ROOT`（更短的
临时根目录）。报告同时写到 stdout 和 `<root>/report.json`。

**退出码默认严格**：`0` 只在「没有 `fail`，且没有任何 scenario 或 assertion 处于
`blocked`/`skipped`」时出现；这就是验收通过的含义。只要 S1–S5 中有任何一项是
`blocked` 或 `skipped`，退出码为 `1`，并先打印一行
`STRICT: blocked or skipped, so this run is not a pass: <id>=<status>, ...`，报告里也带
`unproven` 列表。这样 CI 不会因为一批全是 blocked 的 run 变绿。

仅本地开发时可以显式放开：`ONEX_L3_ALLOW_BLOCKED=1`（或等价的
`ONEX_L3_STRICT=0`）把 strict 关掉，此时 `0` 只表示「没有 `fail`」。这个开关不得
用于验收或 CI。

当前提交上 S1–S5 的预期结果是 blocked/skipped（`work_items`、`readiness`、
`usage.workspace_id` 与三级层级尚未落地），因此这次 fixture 的预期退出码是 **1**，
不是 0。这是如实反映，不是夹具故障。

### 1.2 L3 物理双机夹具

`tests/e2e/l3-three-machine.ts` 是本机 Server + 两台物理 Edge（Linux x86_64 与
macOS arm64）的 L3 夹具：它自建租户、两个成员会话、provider 路由、按平台下发的
codex release 与签名的租户策略，然后通过 SSH 在两台机器上建立反向隧道、启动
`onexd`、注册设备、登录，各跑两次原生 Codex 调用，最后校验用量按设备落库、
`(device_id, seq)` 唯一、账本不超额。远端只需要 `python3` 与 `git`。

```sh
ONEX_L3_EDGE_A_SSH=<host> ONEX_L3_EDGE_A_OS=linux ONEX_L3_EDGE_A_ARCH=x64 \
ONEX_L3_EDGE_A_HOME=<edge home> ONEX_L3_EDGE_A_CWD=<dir> ONEX_L3_EDGE_A_DAEMON=<onexd> \
ONEX_L3_EDGE_B_SSH=<host> ONEX_L3_EDGE_B_OS=darwin ONEX_L3_EDGE_B_ARCH=arm64 \
ONEX_L3_EDGE_B_HOME=<edge home> ONEX_L3_EDGE_B_CWD=<dir> ONEX_L3_EDGE_B_DAEMON=<onexd> \
ONEX_L3_CODEX_SHA_LINUX=<sha> ONEX_L3_CODEX_SIZE_LINUX=<bytes> \
ONEX_L3_CODEX_SHA_DARWIN=<sha> ONEX_L3_CODEX_SIZE_DARWIN=<bytes> \
  bun --no-env-file tests/e2e/l3-three-machine.ts
```

可选变量：`ONEX_L3_TURNS`（每台原生调用次数，默认 2）、
`ONEX_L3_SETTLE_MS`（等待租约续期后对账，0 表示只断言不超额）、
`ONEX_L3_ROOT`（临时根目录，默认 `/tmp/ox3`）。每轮都会重启 daemon：新进程没有
令牌，登录不会与上一轮残留的账号冲突，每轮也拿到独立的设备身份。报告写到 stdout
与 `<root>/report.json`，退出码同 §1.1 的严格语义。

首次通过（2026-12-07）：jsjk（linux/x64）与 minidz（darwin/arm64）各自注册设备、
登录并跑两次原生 Codex，各落 2 条用量，4 条 `(device_id, seq)` 互不重复，退出码 0。

注意：daemon 与客户端必须在 `umask 022` 下启动。`onexd` 的 `same_regular_file`
（`edge/onexd/src/native_capture.rs:20`）拒绝 group/world 可写的 rollout 文件，
而 Ubuntu 默认 `umask 0002` 会产出 `664`，导致原生会话绑定 403。夹具的远端助手
`tests/e2e/l3-three-machine/edge.py` 已显式设置 `umask 022`；产品侧的最终修复
（放宽检查或在拉起 codex 前设 `umask 077`）仍待决定。

两个夹具侧教训，复跑时不要退回：远端 `edge.py` 拉起 codex 时必须把 stdin 接到
`/dev/null`（codex `exec` 先读 stdin，继承的 SSH 管道永不结束，请求根本发不出）；
`probe` 必须绕过系统代理（macOS 上 urllib 会读取系统代理，对 127.0.0.1 也走代理，
得到 502，误报成隧道故障）。`edge.py` 另有 `tcp <host> <port>`，用来单独证明
18900 那只反向隧道，不和 18800 的健康检查混在一起。


## 2. 五类必测场景

每一类都要在 L3 上跑。缺少任何一类，阶段不算通过。

### S1 派工全流程（个人 → 本人 Agent）

1. 成员 A 在设备 D1 建工作项，指定自己的 Codex。
2. `readiness` 无 `blocked`。
3. A 在 D1 启动，会话绑定成功。
4. 用量带 `workspace_id` / `work_item_id`，费用归 A。
5. 交付→签收，幂等重试返回同一结果。

断言：全过程**不需要**手敲 `directories publish`；不需要在网页与终端之间来回切换超过两次。

### S2 跨人跨机派工

1. A 在 D1 建工作项指派给 B。
2. B 在 D2 收到，`readiness` 显示 B 的资格与位置。
3. B 接单、启动、交付。
4. A 在 D1 签收。
5. 双方各自看不到对方的私有目录与未共享原文（404，不是 403 泄露存在性）。

断言：D1 与 D2 是**两台物理机器**，不是同一台机的两个身份。
断网重连后投递只发生一次，费用只结算一次。

### S3 多成员洞天与小洞天

1. A、B、C 三人加入同一洞天，各自绑定不同设备的不同目录。
2. A 在洞天内为「设计评审」开小工作项，C 在其中细分「验收」。
3. 三级层级在监察页可逐级进入。
4. 洞天的 token 开销统计按**发起人**和按**消耗方**两个口径都正确。
5. 私人宝地内容不被 B、C 读到；公共材料按受众可读且读审计落库。

断言：一个 `workspace` 绑两个洞天时，同一笔用量不会重复计入任一洞天。

### S4 执行面故障与降级

1. 渠道余额耗尽 → 该渠道退出投影，下一次请求不再选中（无 60 s 轮询延迟）。
2. 换池窗口 → 无 5xx，新请求直接领新租约。
3. 上游返回扣费前拒绝（402/403/429 + `executed:false && charged:false`）→ 换下一条渠道。
4. 上游返回含糊错误 → 保留待核对，**不重试**。
5. 滚动升级：旧 Edge 与新 Edge 同时在线，都能工作。

断言：任何一项失败都不需要人看 Edge 日志才能判断。

### S5 Agent 触发控制面

1. Agent 在 L1 授权下建草稿 → 提交给本人 → 启动，全程无 CLI。
2. Agent 尝试派工给他人 → 只能起草，停在待确认。
3. 会话结束后 L1 授权失效，再写返回 403。
4. 两个 Agent 并发改同一工作项 → 后者 409，前者保留。

断言：技能文档不超过一页；同一任务的 token 消耗与「人敲 CLI」基线相比不增加。

## 3. 性能门槛

| 项 | 门槛 | 测法 |
| --- | --- | --- |
| 监察默认页首屏（100 人 / 30 天） | p95 < 1 s | 现有 `tests/e2e/statistics/load.ts` 扩展 |
| 新消息经回流到页面可见 | p95 < 150 ms | 现有 workspace 夹具，样本量提到 100 次 |
| 用量写入吞吐 | 单租户 ≥ 200 条/s，批量提交 ≤ 50 ms | 压测脚本 |
| `readiness` | p95 < 80 ms | 直接打接口 |
| Edge 单请求额外开销（相对直连） | < 3 ms p95 | 假上游对比 |

要求：性能门槛必须由**固定数据集的脚本**产出，不接受「本机试了一下很快」。

## 4. 反模式清单（出现即判不合格）

| 反模式 | 为什么 | 替代 |
| --- | --- | --- |
| 用同一台机的两个身份当「跨设备」验收 | 目录可见性、网络延迟、权限隔离全部不成立 | L3 物理双机 |
| 用假上游当最终验收 | 掩盖宿主真实行为（如 WorkBuddy 5.11.3 启动后重写 `models.json`） | 假上游用于 L1/L2；L4 用真实上游与真实宿主 |
| 技能文档写流程清单 | Agent 把合规检查当任务本身，输出冗余汇报 | 写动词表，一页以内 |
| 用「测试通过数」代替「场景通过」 | 通过数涨了但流程仍断 | 每阶段必须列出 S1–S5 各自结果 |
| 把待做写成「后续验收」 | `lntn-foundation.md` 里 3 处自认待做，从未补上 | 待做项必须在同一里程碑内关闭或明确降级 |
| 单测覆盖门控授权 | 授权缺陷只在跨进程/跨身份时暴露 | 每类权限必须有 L2 以上用例 |
| 忽略 409/404 的信息泄露差异 | 用 403 暴露资源存在性 | 越权统一 404 |
| 迁移只在合成样本上验 | 旧数据形态多 | 待迁移库的副本演练，前后比对计数 |

## 5. 每阶段的出口判据

阶段宣布完成需同时满足：

1. 该阶段所有交付项有对应测试，且**测试命令写进文档**。
2. 该阶段触及的门槛级别（L0–L4）全部跑过，结果贴出。
3. 反模式清单逐条自查，无命中。
4. 上一阶段的场景未回归（S1–S5 中没有因本阶段而失败）。
5. 性能门槛重跑，无退化超过 20%。

## 6. 独立验收

沿用 `HANDOFF.md` 里已经证明有效的做法：**验收者与写者不同**。
监督员在这套机制里查出过开发者自测没覆盖到的计费与权限缺陷，这是它最价值的部分。

- 每个阶段安排一名不写该阶段代码的验收者。
- 验收者只读代码与结果，独立复跑命令，不接受写者的结论。
- 验收报告放 `docs/handoff/reviews/`，格式沿用现有 `review-s1-*.md`。
