# OneX Desktop 安装包发布

面向部署所在的内测网络。管理员使用现有平台管理员角色。员工在登录前可查看和下载已发布的当前版本。安装包独立于下发到 Edge 的受管 CLI 发行目录。

## 平台与状态

- `darwin/arm64` 对应 macOS `.pkg`，`windows/x64` 对应 Windows `.exe` 安装器。客户端提供手动平台选择。版本采用 SemVer，可带预发行后缀。
- 同一平台和版本只有一条发布记录。新记录为 `draft`。安装包上传完成后仍为草稿，服务端返回字节数和 SHA-256 供确认。发布需要经过校验的文件。
- 每个平台只有一个 `published` 当前版本。发布新草稿时，原当前版本在同一事务内变为 `unlisted`。手动下架也进入 `unlisted`。下架后新请求不能通过旧链接下载，列表不回退到历史版本。
- `id`、`version`、`os`、`arch`、`status`、`revision`、`size`、`sha256`、`published_at` 为管理端记录字段。未上传时 `size`、`sha256` 为 `null`。`published_at` 初始为 `null`，发布以后保留该时间。每次变更增加 `revision`。

## Edge 同批发布

新发行必须登记完整 Git 提交 `commit`。同一版本的 macOS Desktop、Windows Desktop、Linux x64 Bash CLI 和 Windows x64 PowerShell CLI 以同一提交构建。两份 CLI 脚本随 Windows 草稿上传。发布 Windows 草稿时，服务端在同一事务中切换同提交同版本的两个 Desktop 草稿及 CLI 下载。旧的已发布版本继续提供原有下载。

- `PUT /v1/platform/desktop-releases/:id/cli-artifact?revision=N&target=linux-x64|windows-x64` 接收离线安装脚本，验证脚本标记的版本、提交和平台，更新草稿修订。
- `GET /cli-download` 提供单独的 CLI 下载与安装方式。`GET /v1/cli-releases` 返回当前两个脚本的版本、提交、大小、摘要和下载地址，脚本由 `GET /v1/cli-releases/:id/:target/download` 提供。
- CLI 随当前 Edge 批次生效。下架任一 Desktop 草稿对应的已发布版本时，整批下架。

## 管理端 API

列表的 `actions` 包含 `create_desktop_release`。管理端记录有 `read`，草稿另有 `upload_artifact`，当前版本另有 `unpublish`。正式批次通过发版工具提交，不在单条 Desktop 草稿上展示发布按钮。JSON 写操作沿用 `Idempotency-Key`。上传结果未知时，重新读取草稿的当前修订与摘要再继续。

路径前缀 `/v1/platform/desktop-releases`。使用现有 Bearer 会话和 API 错误结构。

| 方法和相对路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET | 可选 `q`、`limit`、`cursor` | `200 {items, total, next_cursor, actions}` |
| POST | JSON `{version, os, arch, commit}` | `201`，新草稿记录 |
| GET `/:id` | 按 ID 读取当前修订 | `200`，管理端记录 |
| PUT `/:id/artifact?revision=N` | `application/octet-stream`，安装包原始字节 | `200`，带大小和摘要的草稿记录 |
| POST `/:id/publish` | Windows 草稿，JSON `{revision, peer_revision}`，其中 `peer_revision` 为 macOS 草稿修订 | `200`，已发布记录 |
| POST `/:id/unpublish` | JSON `{revision}` | `200`，已下架记录 |

上传前验证平台管理员、草稿状态、版本修订和容量上限。S2 的单包上限为 256 MiB。服务端计算 SHA-256，检查实际字节长度和相应的 XAR 或 PE 安装器格式。无效或超限返回 `422` 或 `413`，旧修订、重复版本或非法状态返回 `409`。中断或失败上传不能改变已验证的草稿或生成可下载版本。安装包原件位于私有持久存储。草稿允许在发布前重传。记录发布与下架审计。

## 员工入口

- `GET /download` 独立网页，直接查询 `GET /v1/desktop-releases`。列表响应为 `{items}`，每项包含 `id`、`version`、`os`、`arch`、`size`、`sha256`、`published_at`、`download_url`。列表只包含当前已发布版本。
- `GET /v1/desktop-releases/:id/download` 按同源附件下载。返回固定格式文件名及正确的字节数。无有效发布返回 `404`。列表和文件响应使用 `Cache-Control: no-store`。
- 员工页面在 Windows 或 macOS 上推荐对应当前版本，并提供平台切换、版本和摘要。平台识别不明确时展示可用选项。页面直接下载，绕过浏览器脚本持有安装包全量字节。

## Desktop 自动更新

同一草稿可选配一个自动更新制品。平台管理员用 `PUT /v1/platform/desktop-releases/:id/update-artifact?revision=N` 上传原始字节，并在 `X-OneX-Update-Signature` 传入不带填充的 base64url Ed25519 签名。上传会提升草稿修订。发布或下架时，安装包和更新制品同时对外生效或撤回。未上传自动更新制品的发行只提供手动下载。

`GET /v1/desktop-updates/:os/:arch` 返回当前发行的 `{id,version,os,arch,kind,size,sha256,signature}`。`GET /v1/desktop-releases/:id/update-download` 提供对应二进制。清单签名的输入是依次拼接的 UTF-8 行 `onex-desktop-update-v1`、`id`、`version`、`os`、`arch`、`kind`、十进制 `size` 和小写十六进制 `sha256`，每行以 LF 结尾。客户端用构建时固定的公钥验证清单，按 SemVer 判断新版本，按签名字节数和 SHA-256 验证制品，并在交给系统安装前复核该发行仍然有效。

自动更新中断后，客户端保留与同源服务器及该签名制品绑定的字节前缀。重试时发送单范围请求。只有总大小和偏移都符合签名清单的 `206` 响应才能接续前缀。服务器返回完整文件或范围不匹配时，重新读取完整文件。安装前仍校验完整制品的大小和 SHA-256。

`darwin/arm64` 使用支持保留 daemon 的 PKG（`macos-pkg-keep-daemon`）。Desktop 在用户确认后将安装交给 macOS Installer，完成或取消后重新打开应用。自动更新和手动覆盖安装共用同一检测流程。打开新版 Desktop 后，应用比对包内已签名的 daemon 版本标记与实际运行版本。如果版本不同，它会在受管 Agent、下载和模型请求结束后，请对应 LaunchAgent 加载磁盘上的新版 daemon。缺少安全退出协议的旧 daemon 由用户确认空闲后手动切换。

`windows/x64` 使用签名的 `windows-edge-bundle` 制品（`.onex-update`）。前 8 字节是 ASCII `ONEXWUP1`，随后是三个小端无符号 64 位整数，分别表示 Desktop、CLI 和 daemon 的字节长度。32 字节头部之后按该顺序紧接三个完整的 x64 PE 可执行文件。Desktop 退出旧窗口后立即更新并重开，CLI 和 daemon 等受管 Agent、下载和模型请求结束后切换。两端更新窗口期间都继续使用同一个 daemon、设备身份、路由和 Agent 进程。Windows 员工下载入口仍分发 NSIS 安装器。
