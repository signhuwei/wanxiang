# 管理端验收

从 worktree 根目录执行。页面是无构建原生 ESM；Playwright 仅用于验收。

### P1 空间验收（W7）

`bun test ./server/web/tests` 默认收录 `e2e/space.test.ts`。SQLite 用例用联调迁移验证：同名目录不串、同一 `workspace_id` 不能同时绑定两个 `space_id`、目录移动和第二台设备加入后位置正确，以及显式改绑后历史命令仍归签发时的空间。

G1/H1 浏览器用例使用 Server `698d448` 中的正式 HTTP 接口和会话鉴权，并从真正的 `#/tenant/work?view=space&space_id=...` 页面验收：目录改绑只影响后续工作项，历史归属不变；同名空间隔离、跨设备聚合及无洞天目录中的多 Agent 状态和最近活动都与 `/v1` 响应一致。Server/Web 分支合并、`059` 迁移进入本分支后，脚本自动改用本地 Server 代码。

### P2 P4 移动审批、会话与材料受众

`bun test ./server/web/tests/e2e/mobile-control.test.ts` 使用真实 Server 会话在 402×874 检查 `#/sessions` 的 active Agent 会话列表：请求带 `space_id`、`status=active`、服务端分页参数，显示 Agent、时间、`last_active_at`、空间聚合和粗粒度状态，并验证触摸目标至少 44px、无横向溢出。该用例同时覆盖 `/v1/approvals?limit=25` 分页、批准决定及本人运行中会话停止；decision 和 stop 通过真实 `/v1` 写路由提交。

`bun test ./server/web/tests/e2e/material-audience.test.ts` 使用真实 Server 检查 private、cave_members、explicit 三种受众：越权返回 404，不新增 `material.read` 审计或修改材料；授权读取成功并写审计。

### 成员派工与签收

```sh
bun --no-env-file server/web/tests/member-work-check.js
bun --no-env-file server/web/tests/member-work-check.js --bundle --delegation
bun --no-env-file test server/test/member-tasks.test.ts server/test/task-delegations.test.ts
```

附件模式额外生成并通过网页上传两版真实 Git bundle，使用空仓库验证每次下载的提交和文件。Chrome 使用两个普通成员的租户密码登录本机临时 Server，从“我的工作”完成派工、接单、首稿、退回、修订及签收，并在丢失签收响应后重试。HTTP 回归额外覆盖事务中断、持久数据重启、并发重试及成员权限。[接口契约](../../../contracts/http-api.md#成员派工与签收)

`--delegation` 让执行人在任务页授权预算，查看测试设备返回的最终答复，将其填入交付草稿，然后完成签收。要同时验证 CLI、daemon、原生 Codex 和用量回流，在仓库根目录运行以下命令。将 `ONEX_POC_CODEX` 设为本机原厂 Codex 可执行文件的绝对路径。构建使用自定义 `CARGO_TARGET_DIR` 时，对应修改两个 Edge 二进制路径。

```sh
cargo build --locked --manifest-path edge/Cargo.toml -p onex-cli -p onexd
ONEX_POC_DAEMON="$PWD/edge/target/debug/onexd" ONEX_CLI="$PWD/edge/target/debug/onex" \
  bun --no-env-file tests/e2e/member-delegation.ts
```

原生验收使用临时租户、真实设备凭据和回环模型夹具。核对原生请求携带的任务材料、逐次预算预留、设备用量回流、停止后的结算以及任务最终答复。模型供应商的账单对账属于单独的上线验收。

### 多渠道路由首批（contracts/routing-p0.md）

```sh
bun --no-env-file server/web/tests/routing-check.js .local/routing-shots
```

启动临时 Server 与 SQLite，用非安全上下文源（`onex-routing.test` 映射回环）登录真实平台会话并新建 Provider。首批路由接口（渠道卡片、签约型号台账、候选、池预览/发布/版本）在 Server 落地前由 `tests/fixtures/routing/p0-ab.json` 驱动的浏览器拦截应答，其余 `/v1` 转发到真实 Server。覆盖：卡片只读与分页查询、未获准原因、预览请求与共享草稿逐字节一致、响应丢失后同键重试只得一个 v7、同优先级、409 保留草稿、`idempotency_mismatch` 后换键、`preview_stale` 后重新核对候选并显式采用新证据。

### 能力合约 v2

```sh
bun --no-env-file server/web/tests/policy-workspace-check.js
```

脚本启动临时 Server 与 SQLite，在真实 Chrome 中验证条目定义、模板、签发版本、充值凭证、月结返还钻取、Tools 发行、租户及分组配置和角色隔离。下文的 `workspace-check.js` 和旧的 `quota-check.js` 使用 v1 合约表单夹具。其中的合约场景由 v2 脚本覆盖。

Linux x64 的发行和撤权还可在普通用户账户下通过原生 Codex 调用复验。[Linux x64 MCP 验收步骤](../../../tests/e2e/linux-mcp/README.md)

### 通用页面

```sh
bun test ./server/web/tests
bun install --cwd server/web/tests
bun server/web/tests/serve.js 8123
```

在另一个终端从同一目录运行（使用本机 Chrome，无需全局安装软件）：

```sh
bun server/web/tests/browser-check.js .local/web-screenshots
```

脚本分别在 1280×720、1440×900 检查登录、台账、左缩钻取、编辑布局并保存 PNG，检查外层无溢出、表格行高 32–40 px、页码可见；同时验证邀请码、租户选择、按 actions 显示按钮、查询分页、钻取返回、同级切换和会话过期。

静态测试服务 `http://127.0.0.1:8123/?mock=1` 显式开启离线 mock，正常部署默认使用真实 API。`bun server/web/tests/workspace-check.js` 从临时 SQLite 数据库启动真实 Server，用 Playwright 验证写入，API 不使用 mock。真实接口需由同源 Server 同时托管页面和 `/v1`，使用 `?mock=0`（不向静态测试服务发送真实凭据）。两个模式不共用登录存储。

### 安装包发布与员工下载页

`bun server/web/tests/releases-check.js` 用真实 Server 跑一遍管理端的草稿、上传、发布、下架，以及员工 `/download` 入口（无登录 context 下载发布的版本，下架后变为空态）。
依赖 `/v1/platform/desktop-releases`、`/v1/desktop-releases`（见 `contracts/desktop-releases.md`），这两个路由落地前脚本会在创建草稿处失败。

脚本自己合成一个结构合规（28 字节头 + zlib 压缩 TOC）但内容最小的 XAR 作为上传夹具；设置 `ONEX_TEST_PKG_FIXTURE=/path/to/real.pkg` 可换成真实安装包（例如 RC3）跑同一条断言路径。
Server 绑定在 `127.0.0.2`（仍是本机回环）而不是 `127.0.0.1`，因为 Chrome 把 `127.0.0.1`/`localhost` 当作安全上下文——用 211 这类内网 `http://` 地址时 `crypto.randomUUID()` 会抛 `NotSupportedError`，绑在 `127.0.0.1` 会掩盖这个问题，验证不到 `idempotencyKey()`（见 `idempotency.js`）这个修复点。

`/download` 当前依赖 `server/src/server.ts` 的静态路由（本脚本之外，不在 `server/web` 范围内）；该路由落地前，本脚本用 `page.route` 把 `/download` 映射到磁盘上的 `download.html`，先验证页面本身。

### 工作空间监察

`bun --no-env-file server/web/tests/observe-workspaces-check.js` 使用本机 Chrome 打开默认监察入口，拦截工作空间和会话列表及 SSE。覆盖同名空间、跨 Agent、未关联历史、只读摘要、双层分页、共同筛选、正文增量和人员视图。下方真实 Server 检查覆盖 Edge 回流和读取审计。

夹具同时验证重归档的授权入口、版本冲突、丢失响应后的同键重试，以及操作期间的正文请求数。追加 `--people` 到下方的 `--observe-only` 命令，可经人员视图复用同一组真实回流与审计断言。

### 真实监察延迟

运行 `bun server/web/tests/workspace-check.js --observe-only`（可追加已有截图目录，或加 `--summary-only` 检查只有摘要权限的账号）。脚本在隔离租户中授权 admin 阅读其他成员正文，模拟一个 Edge 完成 WS 握手，并通过真实 `/v1/edge/ws` 发出一条唯一的 `assistant_message`。用同一单调时钟从发送前计时，到 Chrome 阅读区出现该正文并经过两次 `requestAnimationFrame`；超过 5000 ms 测试失败。随后检查 usage 增量、待结算提示、无重复正文和读取审计。`observe-real.png` 来自这个链路；离线脚本不提供模拟监察。这个单样本不能替代真机或负载验收。

- 模拟账号：`admin@onex.dev`（两个租户）、`demo@onex.dev`（一个租户）
- 固定验证码 `246810`；邀请码 `ONEX2026` 可将模拟账号加入「示例制造」，不能代替验证码。
- 模拟数据和令牌只在当前页面内存中有效，刷新后须重新登录。
