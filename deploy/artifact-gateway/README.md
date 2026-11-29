# OneX 云端制品下载网关

网关运行在 NPS 云机的 `127.0.0.1:18080`。从 NPS 接收 OneX 下载请求，经回环隧道向 Mac mini 上的 OneX 获取授权，再从云机本地的私有 RustFS 桶读文件。受管客户端下载地址沿用原 OneX 域名。RustFS 中的制品以 `sha256/<摘要>` 为对象键。

## 启动

在云机为 OneX 建立一个仅监听回环的 NPS TCP 转发，目标为 Mac mini 的 OneX HTTP 端口。把实际监听地址写到 `ONEX_ARTIFACT_MAC_ORIGIN`，供网关鉴权及本地回退。这个地址应直达 OneX，公网域名的路径分流会让回退形成循环。

把本目录的网关文件放到云机，复制 `gateway.env.example` 为 `gateway.env` 并填写实际地址及密钥文件路径。为网关准备独立的 RustFS 账号，权限仅允许读取制品桶中的 `sha256/*`。将与 Mac mini 上 OneX 一致的网关鉴权密钥放到指定文件。制品桶由入库流程写入。

```sh
docker compose --project-name onex-artifact --env-file gateway.env up -d rustfs
# 创建私有制品桶和只读账号后启动网关。
docker compose --project-name onex-artifact --env-file gateway.env up -d gateway
curl --fail http://127.0.0.1:18080/healthz
```

现有 RustFS 也可使用独立的制品桶及只读账号。相应调整网关容器的 S3 endpoint，诊断包等其他桶使用各自的凭据。

## 配置 NPS

TLS 在云机终止，NPS 按域名与请求路径分流。在 `nps.conf` 启用 `allow_local_proxy=true`，只为管理员开放本地转发。给现有 OneX 域名新增以下路径规则，目标都指向 `127.0.0.1:18080`，并启用「转发到本地」和 HTTP 兼容代理模式。

| 路径 | 用途 |
| --- | --- |
| `/v1/edge/agent-artifacts/` | 设备下载 Agent 原厂制品及配套运行时 |
| `/v1/edge/tool-artifacts/` | 设备下载受管工具 |
| `/v1/agent-artifacts/` | 管理端按摘要下载 Agent 制品 |
| `/v1/desktop-releases/` | 公开的 OneX 安装器与自动更新包 |

下载网关只接收 `GET` 和 `HEAD`。平台的发行编辑和上传走原 OneX 路由。平台 Agent 运行时的下载与上传共用 `/v1/platform/agent-releases/:id/runtime`，需要按方法分流后才能把该下载路径接入网关。

网关向 `POST /v1/internal/artifact-delivery/authorize` 提交 `{path,method}`，请求头 `X-OneX-Artifact-Gateway` 使用独立密钥。设备或管理会话的 `Authorization` 只送到 OneX。每次请求重新鉴权，包括断点续传。OneX 可按制品返回 `cloud`、`local` 或 `redirect`。本地回退由 OneX 明确授权。网关收到云端对象错误时返回 503。

公开浏览器安装器可选部署独立的 HTTPS S3 域名并设置 `ONEX_ARTIFACT_PUBLIC_S3_ENDPOINT`。OneX 返回 `redirect` 时，普通 GET 下载收到有效期五分钟的预签名链接。网关按公网域名签名，S3 代理需保留原始 Host、路径及查询字符串。自动更新和受管 Agent 下载由网关在 OneX 同源返回文件。

### x.onec-ai.com 的面板配置

1. 在「隧道 → TCP → 新增」选择 `Onex-macmini-01`，服务端监听 IP 为 `127.0.0.1`，服务端端口为 `18100`，目标为 `127.0.0.1:18700`。「由服务端连接目标」选「否」。在云机验证 `ss -ltn '( sport = :18100 )'` 只显示 `127.0.0.1:18100`，并运行 `curl -fsS http://127.0.0.1:18100/v1/healthz`。
2. 在「域名转发 → 新增」选择 `Onex-macmini-01`。域名填 `x.onec-ai.com`，模式选 `HTTPS`，目标类型选 `HTTP`，目标填 `127.0.0.1:18080`。「由服务端连接目标」选「是」，启用「兼容模式」。重定向地址留空，TLS 直通和原始 TLS 解密转发关掉。现有 `/` 规则继续处理应用回源并提供证书。NPS 按最长 URL 前缀匹配，类型路径保留上表的末尾 `/`。
3. 先用 URL 路由 `/v1/edge/agent-artifacts/<WorkBuddy-Mac-发行-ID>` 验证一个已登记到云端的包。用该包的 SHA-256 在 OneX「制品下载」设为「云端同域下载」，再用已授权的 macOS ARM64 客户端下载并中断恢复。试点通过后按上表增加各类型的公网规则，在已校验入库的类型启用云端下载。若前面有 CDN，受管制品路径绕过缓存并保留 `Authorization`、`Range` 和 `If-Range`。

公开静态文件另可使用 NPS 固定跳转。在域名转发中新增 `x.onec-ai.com` 的 `/public-artifacts/` 规则，「重定向地址」填 `https://dl.onec-ai.com${request_uri}`，适用于同路径已发布到云端域名的公开文件。OneX 的预签名模式基于实际发行和私有桶；S3 域名的入口应仅对外允许制品的 `GET` 或 `HEAD`。

### 为公开安装器启用预签名 307

1. 给 `dl.onec-ai.com` 配置指向云机的 DNS 和证书。在 NPS 新增这个域名的 HTTPS 规则，HTTP 目标填 `127.0.0.1:18081`，选择「由服务端连接目标」，保留原始 `Host`、路径和查询字符串。
2. 在云机 `127.0.0.1:18081` 提供一个只读反代。例如将以下 `server` 配置放进 Nginx 的 `http` 配置块中。[Nginx 方法限制](https://nginx.org/en/docs/http/ngx_http_core_module.html#limit_except) [Nginx 反代](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass)

```nginx
server {
    listen 127.0.0.1:18081;
    server_name dl.onec-ai.com;

    location ~ "^/onex-artifacts/sha256/[0-9a-f]{64}$" {
        limit_except GET { deny all; }
        access_log off;
        proxy_set_header Host $http_host;
        proxy_buffering off;
        proxy_pass http://127.0.0.1:19000;
    }

    location / { return 404; }
}
```

3. 在网关的 `gateway.env` 设置 `ONEX_ARTIFACT_PUBLIC_S3_ENDPOINT=https://dl.onec-ai.com`，重建 `gateway` 服务。在 OneX「制品下载」将指定安装包设为「云端重定向」。对该包的普通 `GET` 应返回 307，跟随 `Location` 后校验整包 SHA-256。带 `Range` 的请求继续使用原下载域名，同源返回 206。

## 迁移与校验

`inventory.ts` 从 Mac mini 发行数据库读出有效文件引用。可将脚本标准输入传给 Server 容器的 `bun --no-env-file -`，输出 JSON Lines 清单。它跳过数据库未引用的文件，并核对引用路径、大小及文件类型。

`ingest.ts SHA256 SIZE stage FILE` 在云机校验后导入私有桶，再从桶中读取整个对象核对大小与 SHA-256。`FILE` 可用 `-` 从标准输入流式接收。`migrate` 模式还向 OneX 登记已验证的对象，`register` 可在 OneX 新版本生效后重新从桶中验证并补登记。网关凭据限读，导入用操作员保管的写入凭据。导入过程中保留 Mac mini 原件。

以后发布新包时按同样流程入库和登记，OneX 会应用该类制品的默认值或指定摘要的覆盖值。开启云端模式后，仍在等待入库的包从 Mac mini 下载。

## 核对

切换路由前先从云机回环验证鉴权和对象下载。确认整包的字节数及 SHA-256 后，验证已有设备使用 SHA-256 ETag 续传，获得正确的 `206` 和 `Content-Range`，且撤销权限后不能开始下一次请求。回退时停用新增的 NPS 路径规则，按原发布机制恢复 Mac mini 的本地下载。

在工作区根目录运行 `bun test deploy/artifact-gateway/gateway.test.ts` 验证网关。安装 `server/web/tests` 的测试依赖后，运行 `bun --no-env-file server/web/tests/artifact-delivery-check.js`，在隔离 Server 和本机 Chrome 中验证管理 UI 的保存、覆盖与并发冲突提示。
