# OneX Docker 部署与发布

在受控构建机从 Git 提交构建 `linux/arm64` 镜像。Server 镜像包含 Bun、服务端、WebUI、SQL 迁移和依赖。Compose 负责 Server、Valkey、RustFS 和独立的发布执行器。Docker 命名卷保存业务数据和加密发布包。在 Mac mini 的 `colima-onex` 环境中，这些卷的虚拟磁盘位于 `/Volumes/onex_data01/colima/lima`。

`minigz` 上的启动、首装、恢复与日常运维使用 [minigz 运维手册](minigz.md) 中的固定入口。

## 1. 首装

构建机需要 `deploy/bun-version` 指定的 Bun、Docker Buildx、`gzip` 和 `age`。以下命令在已提交的 checkout 运行。保管现有 Ed25519 发布签名私钥，首次只向目标机提供对应公钥。

```sh
export ONEX_PUBLIC_ORIGIN=https://x.onec-ai.com
bun --no-env-file deploy/compose/pack.ts bootstrap /secure/output HEAD
```

将输出的 `bootstrap-<commit>/` 目录作为一个归档通过 SSH 传到目标机并解包。目录包含 `deployment.env`、Compose 描述、首装脚本、minigz 运维入口和 launchd 定义、四个本地镜像的归档和 SHA-256。在 `minigz` 上使用 `minigz.sh bootstrap`。其他环境可用下面的方式显式指定 Docker context。

```sh
cd /path/to/bootstrap-commit
bash bootstrap.sh --docker-context CONTEXT /secure/server-release.pub
```

脚本在目标机生成业务运行密钥和 `age` 身份，并输出该环境的 `age` 公钥。保存这个公钥用于后续打包。重复执行首装脚本使用已有服务容器和密钥。实验环境可以在调用前指定独立项目名与监听地址，例如 `ONEX_PROJECT_NAME=onex-drill ONEX_HOST_BIND=127.0.0.1 bash bootstrap.sh /secure/server-release.pub`。

需要在保留卷的情况下重建服务时，仍用 `bootstrap.sh`。它会核对维护卷记录的生效镜像 ID 并启动该镜像。若脚本报告发布中断，先用同一 Compose 项目启动 `valkey rustfs release-worker`，由执行器完成恢复，再运行首装脚本。

默认将容器 `18700` 映射至 macOS 宿主机 `18700`。生产入口通过 TLS 转发 HTTP 和 WebSocket 至这个端口。外部反代须实际验证到宿主机端口的连通性，并支持 Docker 加密制品的 256 MiB 上限和 60 分钟上传窗口。首次从 10 分钟窗口的版本升级时，当前运行的 Server 仍须在 10 分钟内收完整包。新 Server 切换成功后，后续上传才使用 60 分钟窗口。

| 卷 | 挂载 |
| --- | --- |
| `server-data` | Server 与发布执行器读写 `/data/server`。保存 SQLite、业务文件和安装制品。 |
| `maintenance` | 两者读写 `/data/server/maintenance`。保存发布队列、任务状态、密文、运行心跳和回退备份。 |
| `valkey-data`、`rustfs-data` | 分别挂给对应服务的 `/data`，读写。 |
| 密钥卷 | 服务运行时按需只读挂载，`age` 私钥只挂给发布执行器。 |

### 存储容量

Mac mini 的 `onex` Colima profile 使用 `onex_data01` 上的稀疏数据盘，已配置为 2 TiB。镜像层、容器日志及所有命名卷共享这个文件系统。扩容后同时核对 Colima 内的文件系统容量和 macOS 外置盘物理余量。虚拟盘名义容量与它在外置盘上的实际占用分别用 `ls -lh` 和 `du -h` 查看。

进一步扩容前，确认当前 profile 只运行可短暂停机的服务，且没有进行中的发布任务。停机后备份数据盘，使用同一 profile 增大数据盘，将 `ONEX_DATA_DISK_GIB` 设为目标 GiB。启动后核对镜像版本、命名卷和健康接口。

```sh
# 先按 minigz 运维手册从 launchd 卸载 OneX 启动任务。
/bin/bash /usr/local/libexec/onex-minigz/minigz.sh stop
# 此处备份停止后的数据盘。
/bin/bash /usr/local/libexec/onex-minigz/minigz.sh start --disk "$ONEX_DATA_DISK_GIB"
/bin/bash /usr/local/libexec/onex-minigz/minigz.sh ssh df -h /var/lib/docker
/bin/bash /usr/local/libexec/onex-minigz/minigz.sh status
# 验收后重新加载 OneX 启动任务。
```

统计查询在 `server-data` 卷的 `/data/server/statistics` 下生成独立的 DuckDB 临时目录。每个统计进程最多使用 8 GiB 临时磁盘，进程退出后由 Server 清理。

## 2. 后续发版

每个部署环境对同一 Git 提交使用一份固定密文。重新提交同一发布任务时复用原包。`age` 每次加密会生成不同的密文字节。

```sh
export ONEX_PUBLIC_ORIGIN=https://x.onec-ai.com
export ONEX_RELEASE_PRIVATE_KEY=/secure/server-release.key
export ONEX_RELEASE_RECIPIENT=age1...
export ONEX_RELEASE_LOGIN_TOKEN_FILE=/secure/platform-login.token
commit=$(git rev-parse HEAD)
bun --no-env-file deploy/compose/pack.ts upgrade /secure/output "$commit"
bundle="/secure/output/upgrade-$commit"
bun --no-env-file deploy/release.ts publish-server "$ONEX_PUBLIC_ORIGIN" \
  "$bundle/manifest.json" "$bundle/server.tar.gz.age"
```

现有发布 API 入库密文和签名清单。签名覆盖 Git SHA、镜像 ID、目标架构、制品格式以及密文大小和摘要。执行器独立运行，验证后加载镜像，暂时阻止业务流量，备份 SQLite 并重建 Server。它核对运行镜像和 `/v1/healthz` 的 Git SHA，失败时按任务状态回退镜像和数据库。

`publish-server` 可以通过 `ONEX_EXPECTED_COMMIT` 固定当前版本，并通过 `ONEX_RELEASE_REQUEST_ID` 固定幂等键。命令返回部署任务后，使用 `bun deploy/release.ts rollout "$ONEX_PUBLIC_ORIGIN" roll_ID` 查看结果。

### 成员任务升级与回退

从 Colima 基线 `418398e` 升级时，SQLite 的 `PRAGMA user_version` 如下。Server 打开每个库时检查该值。旧版遇到比自身迁移目录更高的版本会报 `Unsupported database version`。

| Server 提交 | 系统库 | 每个租户库 |
| --- | ---: | ---: |
| Colima 基线 `418398e` | 43 | 27 |
| 成员派工首版 `e178957` | 43 | 28 |
| 含附件、委派及 Linux MCP 的 `3137d52` | 44 | 30 |
| 含洞天创建与归属的成员工作分支（租户迁移 031、032） | 44 | 32 |

**发布切换期间**，Compose 执行器停下 Server，快照 `system.sqlite`、全部 `tenant-*.sqlite` 以及现存的 `-wal`、`-shm`。候选镜像启动或健康检查失败时，执行器恢复同一份快照和旧镜像，核对旧镜像 ID 与健康接口的提交。发布成功后执行器会删除本次临时快照。[执行器中的 snapshotDatabases、restoreDatabases 与 recover](release-worker.ts)

**需要在成功上线后仍能退回旧版时**，发布前记录旧镜像 ID 和健康接口的完整提交，在无在途发布、业务停写时保留一份独立恢复点。Colima 可按上文「存储容量」停掉 OneX profile，冷备其虚拟磁盘及配套配置到独立位置。整机恢复点涵盖业务数据库、制品、密钥卷、维护卷的生效镜像记录和 Docker 镜像。先在隔离环境用副本启动旧 Server，核对 `/v1/healthz` 的提交、系统库及各租户库版本，确认租户成员与账本可读。

**上线后需要退版时**，暂停业务入口与写入，留存当前状态，核对恢复点之后产生的任务、计费及租户变动，再经确认恢复同一时点的旧镜像与数据。恢复到备份时刻会丢失之后的写入，包括后来新建的租户。用旧版复核上述检查后再开放业务。双租户隔离演练中，`418398e` 打开 `3137d52` 升级过的系统库或租户库，分别报版本 44 或 30。恢复升级前的 SQLite 快照后，`418398e` 可启动并读回两个原租户。

## 3. Edge 和正式迁移

用同一个 `ONEX_PUBLIC_ORIGIN` 给 macOS 打包与 Windows 构建传入公网入口，两端会派生 `wss://x.onec-ai.com/v1/edge/ws`。现有签名 Edge 制品仍通过 Desktop 发布入口上传。旧版 macOS 自动更新会拒绝替换 `ONEX_SERVER`，设备身份也按公网 origin 匹配。域名切换前先用隔离设备验收，旧 origin 可临时透传到同一个 Server。

正式迁移前，先在空数据环境完成首装、API 上传、换版和回退演练。随后核对 211 实际运行版本及存储路径，用备份恢复系统和租户库、对象存储、Valkey 及对应运行密钥。检查旧 Desktop 下载记录中的绝对路径和下载摘要。历史 v1 Server 发布档案保存在原环境，迁移的发布台账可保留其历史记录。生产入口切换前停止旧环境写入。
