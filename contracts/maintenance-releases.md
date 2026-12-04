# 平台维护与发布

平台管理员在「维护与发布」查看 Server 当前 Git 提交、发布包及部署结果。Edge 安装包沿用 [Desktop 发布契约](desktop-releases.md)。员工继续从 `/download` 匿名下载当前发布，发布安装包不会自动重启或替换员工设备上的程序。

## Server 发布包

Server 制品最大 256 MiB。Ed25519 公钥由部署主机管理员配置，私钥留在受信任的打包环境。平台管理员凭据授权上传与部署。主机只接受与自身运行方式兼容的已签名制品。

清单 JSON 包含 `commit`（40 位小写十六进制）、`sha256`（64 位小写十六进制）、`size`（字节数）和 `signature`（无填充 Base64URL）。原生发布制品为 Git 提交中 `server/` 和 `deploy/` 加上锁定的生产依赖形成的 gzip tar 包，签名消息按以下格式编码。每行使用 UTF-8，以 LF 结尾。

```text
onex-server-release-v1
<commit>
<sha256>
<size>
```

容器制品为 `linux/arm64` Docker 镜像的 gzip tar 归档，经目标部署的 age 公钥加密后上传。清单增加 `format`、`platform` 和 `image_id`，其中大小与 SHA-256 按整个密文计算。Server 校验 Ed25519 签名、密文摘要和 age 文件头后保存为 `<commit>.tar.gz.age`。独立执行器复核后解密并加载镜像。

```text
onex-server-release-v2
<commit>
<sha256>
<size>
docker-archive-age-v1
linux/arm64
sha256:<image-id>
```

容器部署设置 `ONEX_RELEASE_FORMAT=docker-archive-age-v1`，维护状态返回 `release_format`。一个部署目标的每个提交对应一个固定制品。同一提交重试时上传同一份密文。历史发布仍可查询，当前执行器只上传和部署兼容格式的制品。

| API | 请求与结果 |
| --- | --- |
| `GET /v1/platform/maintenance` | 当前运行版本、执行器就绪状态、活动任务及可用操作 |
| `GET /v1/platform/server-releases` | `q`、`cursor`、`limit` 服务端分页 |
| `POST /v1/platform/server-releases` | 签名清单，首次登记 201，相同提交和摘要重试 200 |
| `GET /v1/platform/server-releases/{commit}` | 校验状态、大小、摘要、最近部署结果、可用操作 |
| `PUT /v1/platform/server-releases/{commit}/artifact` | 原始制品，服务器验证大小和 SHA-256，匹配后保存。Docker 加密镜像限 256 MiB，从开始接收请求体起计时，须在 60 分钟内传完。超时返回 HTTP 422 和 `upload_timed_out`，重试须从头上传同一份密文 |
| `POST /v1/platform/server-releases/{commit}/deploy` | `{expected_commit}` 与必需的 `Idempotency-Key`，返回 202 和任务 |
| `GET /v1/platform/server-rollouts/{id}` | 任务状态、发起人、起止时间、失败码和实际运行版本 |

任务依次进入 `queued`、`running` 和 `succeeded` 或 `failed`。一次只允许一个活动任务。相同操作人和幂等键返回原任务，同键异参返回 409。部署会核对正在运行的版本仍等于 `expected_commit`。同版本任务执行制品与运行状态校验。Server 重启期间轮询可能暂时失败，重连后可继续查询原任务 ID。

独立执行器复核签名和摘要后执行固定 OneX 发布流程。发布之前备份业务 SQLite 库。只有健康接口报告目标提交才算成功。启动失败时尝试切回上一版，保留业务数据与备份供核对。历史制品在签名和数据兼容性满足时可重新选择部署。容器执行器可在切换期间创建 `ONEX_RELEASE_MAINTENANCE_FILE`，此时 Server 仅响应健康检查和鉴权后的部署任务查询，其他 HTTP 请求及 WebSocket 握手返回 503。异地授权、系统组件策略和 Desktop 自动安装属于另外的维护场景。

## Agent 制品库

平台管理员在「能力管理 → Agent」按品类查看制品。同一品类下按版本、系统和架构登记发行。上传或拉取完成后，在版本详情点击「启用」。需要配套引擎或原生资格的发行，会显示相应的待办条件。
发行的 Agent、系统、架构、版本、大小和 SHA-256 固定。来源地址和启用状态可按修订更新。
制品按 SHA-256 保存于 Server 私有持久目录。停用会取消新下载资格并保留同摘要字节供历史发行核对。

| API | 请求与结果 |
| --- | --- |
| `GET /v1/platform/agent-families` | 按 Agent 品类分页，返回该品类全部发行数与已启用数。搜索可匹配 Agent、版本、系统和架构 |
| `GET/POST /v1/platform/agent-releases` | 按 `agent` 精确筛选版本并在服务端分页。新登记发行默认 `disabled` |
| `GET/PATCH /v1/platform/agent-releases/{id}` | 制品状态 `artifact_cached`、当前修订与可执行操作。修改来源或启用状态 |
| `GET /v1/platform/agent-releases/{id}/push-preview` | 平台管理员核对目标版本、符合条件的租户和成员数 |
| `POST /v1/platform/agent-releases/{id}/push` | 管理员确认推送后提交发行修订和幂等键；响应列出新获该版本的成员数与租户数 |
| `PUT /v1/platform/agent-releases/{id}/artifact` | 上传原始可执行文件或桌面安装包。每个请求体的接收时限为 60 分钟，单请求上限 256 MiB。使用 `application/gzip` 可上传单文件压缩制品，解压后 CLI 上限 512 MiB、桌面上限 768 MiB。桌面原始包可分段上传 |
| `POST /v1/platform/agent-releases/{id}/pull` | 从登记且匹配厂商白名单的 HTTPS 地址拉取完整原始制品，拉取时限 60 分钟，拒绝重定向。缓存已就绪时重试返回原摘要 |
| `GET /v1/agent-artifacts/{sha256}` | 平台管理员核取仍启用的受管制品或暂存的桌面安装包 |
| `GET /v1/edge/agent-artifacts/{id}` | 凭设备令牌取能力合约当前允许的制品 |
| `PUT /v1/platform/agent-releases/{id}/runtime?revision=…` | 管理员上传与指定发行配套的原厂 Code 引擎，接收时限 60 分钟。修订过期返回 409，摘要或大小不符返回 422 |
| `GET /v1/platform/agent-releases/{id}/runtime` | 管理员下载已缓存的配套引擎 |
| `GET /v1/edge/agent-artifacts/{id}/runtime` | 凭设备令牌下载成员当前合约允许的发行所需的引擎 |

两个设备端下载接口支持单个 `bytes` 范围，含开放结束位置和后缀范围。完整文件返回 200，满足的范围返回 206、`Content-Range` 和对应 `Content-Length`，不相交的有效范围返回 416 和 `Content-Range: bytes */<完整大小>`。格式错误或包含多个范围的请求按完整文件处理。返回的强 `ETag` 是加双引号的制品 SHA-256。`If-Range` 与该 ETag 不一致时返回完整文件。每次续传请求仍校验设备凭据、有效合约和发行资格。

启用后的新版本可通过既有的租户、分组和成员配置选择。若在同一租户分批试用，先在「分组 → 组配置」或「成员 → 个人配置」固定对照组的旧版本，再到「能力合约 → 平台合约」为目标租户签发新版。采用继承配置的成员随上级版本变化，已固定旧版本的成员保留旧版。试用组可在上级授权范围内选择新版。

需要广发时，在已启用的版本详情点击「推送更新」，核对范围并确认。在线 Edge 收到新的有效配置，离线设备在重连时取得。成员数表示新获得版本的人员数，安装由员工端执行。升级前已启用的发行保留原分发行为。

上传和拉取均在私有暂存文件中校验原始字节数及 SHA-256，验证通过后原子发布，并记录审计。
厂商地址受限时，平台管理员可上传手头的已批准制品。同一发行允许在启用前上传或拉取。
支持缓存协议的 Edge 使用它当前连接的 OneX Server 作为下载服务器，跟随同一协议、主机和端口。厂商源地址供 Server 入库。旧 Edge 的兼容规则见 [Edge ↔ Server 协议](edge-ws.md)。


WorkBuddy、DeepSeek Harness Desktop、Claude Desktop 和 Codex Desktop 的原厂安装包可登记、校验并缓存。平台与 Edge 共读 `server/src/desktop-qualifications.json`，按 Agent、版本、系统、架构、字节数和 SHA-256 匹配原生验收结果。匹配合格且已有完整缓存的发行可由管理员激活。其余发行返回 `qualification_required: true` 并允许管理员下载测试。macOS ARM64 的 WorkBuddy 5.3.8 已通过原厂模型菜单和双任务独立入账验收。macOS ARM64 的 DeepSeek Harness Desktop 0.2.1-rc.3 已通过原厂进程、会话冷恢复和本机回环上游计费测试。

WorkBuddy 的资格按系统、架构和原厂制品摘要登记。启用条件为 OneX 合约模型可在原厂窗口使用、两个独立任务的可见消息分别回流、经 OneX 路由的请求按会话结算。原厂内置模型及自动档可以保留。员工在 WorkBuddy 中选用 OneX 配置的模型即可使用 OneX 路由和计量。模型选择器的限制情况保留在验收回执中供管理员查阅。

桌面包分段上传沿用 PUT，传 `?part=<从 0 起的段号>&revision=<当前修订>`，段大小取发行返回的 `part_bytes`（32 MiB），最后一段取余数，桌面整包最多 768 MiB。待分段齐全返回 202；合并后完成整包大小、SHA-256 和容器标记校验返回 200。同段可重传。校验完成前，文件不能下载。


Claude Desktop 6.28899.6 发行还依赖固定的 Code 引擎 2.1.330。发行详情的 `runtime` 提供引擎原包的 `size`、`sha256` 和 `artifact_cached`。WebUI 根据 `upload_runtime` 展示上传表单。Server 校验原始 `.tar.zst` 字节数、SHA-256、权限及发行修订后提交缓存，写入平台审计。DMG 与引擎均就绪后可启用。设备端的每次下载均按当前成员有效合约、操作系统和架构重新核对发行权限，签发变更后立即生效。

## 云端制品交付

平台「运维管理 → 制品下载」按类型保存 `local` 或 `cloud`，并可按类型与 SHA-256 覆盖或恢复继承。公开的 OneX 手动安装包另可选择 `redirect`。交付模式初始为 `local`。已选云端交付且云端对象已校验入库时，云端网关可从 `sha256/<sha256>` 读取。未入库的制品可继续从已校验的本机副本下载。

平台管理员使用 `GET /v1/platform/artifact-delivery` 查默认设置，使用 `PUT /v1/platform/artifact-delivery/{kind}` 保存。`GET/PUT /v1/platform/artifact-delivery/{kind}/{sha256}` 读取或保存单个制品设置。`kind` 为 `agent`、`agent_runtime`、`tool`、`desktop` 或 `desktop_update`。写入携带 `{mode,revision}`，单个制品用 `mode: null` 恢复继承。

云端网关逐次请求 OneX 鉴权，保留受管客户端的原地址、响应状态和续传语义。公开手动安装包启用签名重定向时，网关可在 GET 请求返回 `307`。断点请求仍可由网关同源读取。部署与回退见[云端制品网关操作说明](../deploy/artifact-gateway/README.md)。
