# P1 联调验收测试

按 csi-bus-v0 §17，验证 Server、Edge、Web 对同一次操作给出相同的目标、状态与副作用次数。

## 测试分组

| 组 | 场景数 | 形式 | 负责线 |
| --- | --- | --- | --- |
| A | 2 (幂等与重发) | 自动化 | Server + Edge |
| B | 3 (游标、墓碑、换代) | 自动化 + 逐帧日志 | Server + Edge |
| C | 3 (三个中断窗口) | 自动化（注入崩溃点） | Server + Edge |
| D | 2 (提交身份) | 自动化 | Edge + Server |
| E | 2 (审批与影响) | 端到端脚本 | Edge + Web |
| F | 2 (成员与材料) | 端到端脚本 | Server + Web |
| G | 1 (space 绑定) | 端到端脚本 | Server + Web |
| H | 1 (无洞天) | 端到端脚本 | Server + Web |

## 执行顺序

1. **W4.1 (当前)**: A/C/D 组自动化用例
2. **W4.2**: B 组（需保留逐帧日志供人工核验）
3. **W4.3**: E/F/G/H 组端到端脚本

## 测试环境

- Server: 真实迁移与业务函数；B 组连接 `createServer` 的 `/v1/edge/ws`，D 组调用真实 `POST /internal/result_submit`。
- Edge: B 组使用内存收件箱与 WS 测试客户端；C3 注入 Edge 查询响应。两者均不启动生产 Edge 或宿主。
- Web: E/F/G/H 的现有证据在 `dev/p1-web`，见末尾矩阵；浏览器 fixture 的请求由测试后端处理。

## 文件结构

```
test/joint/
  README.md              # 本文件
  fixture.ts             # 真实迁移与测试数据
  bus-ws-fixture.ts      # 真实 Server WS 与逐帧日志
  a-idempotency.test.ts  # A1/A2: 幂等与重发
  b-cursor.test.ts       # B1/B2/B3: 游标、墓碑、换代；另含 ACK 摘要专项
  c-recovery.test.ts     # C1/C2/C3: 三个中断窗口
  d-submit.test.ts       # D1/D2: 提交身份
  logs/                  # 已审阅的保留日志；latest/ 是本地重跑输出
```

## 日志保留与清理

- 普通运行只覆盖 `logs/latest/<场景>.jsonl`；`latest/` 忽略入库。单独运行某个场景只刷新该场景的日志，未运行场景可能仍留有旧输出；整套验收前可清空本地 `latest/`，测试会重建它。
- `logs/*.jsonl` 是人工核验后提交的 B1–B3 保留样本。只有需要更新验收证据时，才从通过的运行中逐个挑选、审阅、覆盖并提交；普通重跑不清理、不改写这些文件。不额外保留按运行时间复制的历史文件，旧版本可从 Git 查回。

## 本轮验收结果与环境限制

| 验收项 | 结果 |
| --- | --- |
| Server 合并树全量包测试 | **397 pass / 1 skip / 0 fail** |
| Server joint（Bun 1.4.5） | **14 pass / 0 fail** |
| Server `typecheck` | **PASS** |
| Web 合并树全量测试 | **107 pass** |
| Edge ↔ Server 原生联跑（ACK、C3） | **ENV-BLOCKED**。本机新编译的原生测试程序卡在 `_dyld_start`，尚未完成联跑。 |
| bootstrap 夹具（先前一次全量运行） | **ENV-BLOCKED**：3 个 `deploy/compose/bootstrap.test.ts` 用例各超时 5 秒；合并树复跑的 Server 包全量结果为 0 fail。 |

macOS 26.2 环境复现（用户已确认）：直接 `exec` 新建文件会挂起或失败。`clang` 编译的 hello-world 卡在 `_dyld_start`；将 `/bin/echo` 拷到 `/tmp` 或 `$HOME` 后直接执行，进程被信号 9 杀死；bootstrap 夹具新建的 Bash 脚本 `bin/docker` 直接执行也挂起，但运行 `bash bin/docker image load` 正常返回 0。此前三个 bootstrap 超时归类为宿主 exec 环境故障，不是回归；不改 bootstrap 代码或断言规避。

## §17 A–H 覆盖矩阵

合并前 Web 定向覆盖 `server/web/tests/e2e/{approval,member-material,space}.test.ts` 使用 Bun 1.4.5 实跑，合计 **5 PASS / 2 SKIP / 0 FAIL**；合并树 `dev/p1-web@5ab1b83` 全量为 **107 pass**。下表的 PASS 只代表列出的测试范围，不表示生产链路已验收。除 B 组外，本矩阵不依赖保留 JSONL。

| §17 | 覆盖它的测试／脚本／保留日志 | 当前结果 | 生产验收缺口与归属 |
| --- | --- | --- | --- |
| A1 | `a-idempotency.test.ts`：同键重发返回同一 `command_id`、只存一条命令 | PASS（命令层） | Web：H5 丢回包重试；Server + Edge：联证一次预留、一次宿主启动 |
| A2 | `a-idempotency.test.ts`：异内容同键拒绝、保留原 hash | PASS（命令层） | Server：该用例未验 HTTP `conflict/duplicate_content`；Edge：未验无第二次宿主启动 |
| B1 | `b-cursor.test.ts`；[保留日志](logs/b1-ack-lost-late-receipt.jsonl) | PASS（真实 Server WS + Edge fixture）：41/42 均 `edge_received/none`，ACK 后 `resolved=40`，原生回执后为 41，重复 ACK 不改变结果 | Edge：真实入箱、撤回与原生证据联跑；ACK 契约见下 |
| B2 | `b-cursor.test.ts`；[保留日志](logs/b2-undelivered-expiry-tombstone.jsonl) | PASS（真实 Server WS + Edge fixture）：41 下发墓碑且带 `target_delivery_id`，ACK 越过 41，41 保持 `skipped` 且无执行回执 | Edge：真实墓碑入箱及不执行；Web：未验不展示为已执行 |
| B3 | `b-cursor.test.ts`；[保留日志](logs/b3-same-op-key-across-generations.jsonl) | PASS（真实 Server WS + Edge fixture）：同键复用命令，换新投递 ID，旧代回执仅补旧代 | Edge：真实换代后宿主不重跑；fixture 去重不算宿主证据 |
| C1 | `c-recovery.test.ts`：沿原 `command_id` 补预留 | PASS（Server 恢复） | Edge：未联跑恢复后实际启动 |
| C2 | `c-recovery.test.ts`：复用预留；已失效返回 `lapsed/reservation_lapsed` | PASS（Server 恢复，含失效变体） | Edge：未联跑宿主启动次数及预留失效后不启动 |
| C3 | `c-recovery.test.ts`：真实恢复会话接收模拟的 `starting`／`running`／`not_found` | PASS（Server 恢复）：未重投、未生成业务回执，查无实例记为 `uncertain` | Edge：尚未用真实宿主实例查询联跑 |
| D1 | `d-submit.test.ts`：真实 `/internal/result_submit` 同键重放原回执、只建一个 `del_`；Edge `edge/onexd/tests/result_submit_server.rs` 也覆盖 HTTP 重试 | PASS（Server HTTP）；Edge `42788c1` 用例本轮未跑 | Edge：本轮未联跑实际丢响应后从持久状态重试 |
| D2 | `d-submit.test.ts` 和 Edge `edge/onexd/tests/result_submit_server.rs`：同键异内容、新键同版异内容、新键同版同内容、升版 | PASS（Server HTTP）；Edge `42788c1` 用例本轮未跑 | Edge：本轮未验证生产提交入口生成并使用提交身份 |
| E1 | Web `server/web/tests/e2e/approval.test.ts`：手机/桌面竞争同一 `apr_`，败方见 `already_decided` 和实际决定 | PASS（浏览器 fixture）；宿主重启不复用旧批准未覆盖 | Server：真实审批转发；Edge：真实竞态裁决、宿主重启与旧批准失效；Web：桌面 IPC 和真实后端联跑 |
| E2 | Web `server/web/tests/e2e/approval.test.ts`：fixture 变更影响版本，浏览器收到 `stale_impact` 并重新预览 | PASS（浏览器 fixture） | Server + Edge：真实会话集合变更触发 stale；Web：接真实预览/执行链路 |
| F1 | Web `server/web/tests/e2e/member-material.test.ts`：无 Edge 成员签收；P1 `work.assign` 关联由 fixture seed | PASS（成员流程 + SQLite fixture） | Server：真实派工及 `member_tasks` 关联，端到端核实无设备、流序号、模型用量；Web：用真实派工入口联跑 |
| F2 | Web `server/web/tests/e2e/member-material.test.ts`：一份 `del_` 的三种领取状态，SQLite 行 + fixture API 响应 | PASS（SQLite + 浏览器 fixture） | Server：实际领取 API 产生独立状态；Web：对真实 API 核验通过、离线、校验失败 |
| G1 | Web `server/web/tests/e2e/space.test.ts`：SQLite 模拟搬目录、同名隔离、第二设备绑定及历史归属 | PASS（SQLite）；SKIP（浏览器） | Server：真实位置变更与带鉴权的 space 读取；Edge：真实上报移动和第二设备；Web：启用跨设备历史展示用例 |
| H1 | Web `server/web/tests/e2e/space.test.ts`：普通目录、多 Agent 会话及状态的浏览器占位 | SKIP；无可运行 H1 覆盖 | Edge：无插件目录的真实发现与状态上报；Server：按 `space_id` 聚合会话；Web：补可运行的展示验收 |

**B 组 ACK 专项：PASS（真实 Server WS）。** `logs/latest/ack-frame-ids.jsonl` 可重生成：本帧 ACK 只用列在 `ids` 中的 Server 签发 `target_delivery_id`，按 `6bcdd9e` 对排序后的本帧 IDs 计算摘要。Server 拒绝用完整 inbox 算出的摘要，以及从 `cmd_` 推导的投递 ID。**Edge 原生联跑：ENV-BLOCKED。** 修正已合入（`dev/p1-edge@2d521fc`；merge `085bf0f`）。真实 Edge 对 Server WS 的 ACK 和 C3 联跑见上方环境限制。Edge 审批组件单测也不能替代 E1/E2 的生产端到端证据。
