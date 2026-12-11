# minigz 上的 OneX 与 OneC 运行约定

| 配置项 | 运行约定 |
| --- | --- |
| 服务用户 | `jessica-onec`，主目录 `/Users/jessica-onec` |
| Colima profile | `onex`，配置目录 `/Users/jessica-onec/.colima/onex` |
| 数据盘 | `/Volumes/onex_data01` |
| `LIMA_HOME` | `/Volumes/onex_data01/colima/lima` |
| Docker context | `colima-onex`，socket 为 `/Users/jessica-onec/.colima/onex/docker.sock` |
| Docker Compose 项目 | `onex` |
| 自启动 | 系统级 `launchd` 任务 `com.onec.onex-colima`，以服务用户运行 |
| 网络穿透 | NPC 独立系统任务 `system/Npc`，定义位于 `/Library/LaunchDaemons/Npc.plist` |
| FileVault | 保留，按下文解锁并验收恢复 |

`minigz.sh` 固定使用服务用户下的 Colima 与 Docker 命令。它核对挂载点、已有 Lima 实例和数据盘文件，再执行操作。数据盘未挂载或在其他位置、Lima 实例缺失、Docker context 指向别处时，对应操作会明确报错。Colima 以 `--activate=false` 启动，保留机器当前的 Docker context 选择。

## 安装和加载启动项

在 minigz 进入本版本 `deploy/compose` 或已解包的首装包目录。以服务用户运行预检，通过后由管理员安装启动入口和 plist。

```sh
/bin/bash ./minigz.sh preflight
sudo /usr/bin/install -d -o root -g wheel -m 0755 /usr/local/libexec/onex-minigz
sudo /usr/bin/install -o root -g wheel -m 0755 ./minigz.sh /usr/local/libexec/onex-minigz/minigz.sh
sudo /usr/bin/install -o root -g wheel -m 0644 ./com.onec.onex-colima.plist /Library/LaunchDaemons/com.onec.onex-colima.plist
sudo /usr/bin/touch /var/log/onex-colima.log
sudo /usr/sbin/chown jessica-onec:staff /var/log/onex-colima.log
sudo /bin/chmod 0600 /var/log/onex-colima.log
/usr/bin/plutil -lint /Library/LaunchDaemons/com.onec.onex-colima.plist
sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/com.onec.onex-colima.plist
sudo /bin/launchctl print system/com.onec.onex-colima
```

加载前核对同一 `onex` profile 的既有启动任务，确保只有这一个任务负责 OneX。launchd 以服务用户身份打开预先创建的日志文件，安装后可用 `launchctl print` 核对最近一次任务的退出码。Colima 已经在运行时，加载任务会保留现有实例，任务会以状态码 0 退出。Colima 停止且预检通过时，任务会前台启动 Colima。数据盘暂时没挂载时，任务退出并按 30 秒间隔重试，日志在 `/var/log/onex-colima.log`。Docker 启动后按现有容器的 `restart: unless-stopped` 恢复服务。维护窗口中要主动停止 OneX，先卸载启动任务，再停仍在运行的 profile。重新加载用上面的 `bootstrap system`。

首次加载时，在 minigz 上以 `jessica-onec` 登录图形桌面。若 macOS 弹出 Colima 访问「可移动宗卷」的请求，允许访问后再核对退出码。若任务长时间停在 `limactl list`，检查该权限提示和系统隐私日志。[Apple 文件访问权限说明](https://support.apple.com/en-my/guide/security/secddd1d86a6/web)

```sh
sudo /bin/launchctl bootout system/com.onec.onex-colima
/bin/bash /usr/local/libexec/onex-minigz/minigz.sh stop
```

## OneC 的独立启动项

OneC 使用同一个服务用户、外置数据盘和 `LIMA_HOME`。它的 profile 是 `onec`，配置为 `/Users/jessica-onec/.colima/onec/colima.yaml`，Docker context 为 `colima-onec`，Lima 数据盘文件为 `/Volumes/onex_data01/colima/lima/_disks/colima-onec/datadisk`。系统任务 `com.onec.onec-colima` 单独加载、停止和记录日志。下面的安装命令将同版本的运行脚本装到 OneC 专用路径。

```sh
/bin/bash ./minigz.sh --profile onec preflight
sudo /usr/bin/install -d -o root -g wheel -m 0755 /usr/local/libexec/onex-minigz
sudo /usr/bin/install -o root -g wheel -m 0755 ./minigz.sh /usr/local/libexec/onex-minigz/minigz-onec.sh
sudo /usr/bin/install -o root -g wheel -m 0644 ./com.onec.onec-colima.plist /Library/LaunchDaemons/com.onec.onec-colima.plist
sudo /usr/bin/touch /var/log/onec-colima.log
sudo /usr/sbin/chown jessica-onec:staff /var/log/onec-colima.log
sudo /bin/chmod 0600 /var/log/onec-colima.log
/usr/bin/plutil -lint /Library/LaunchDaemons/com.onec.onec-colima.plist
sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/com.onec.onec-colima.plist
sudo /bin/launchctl print system/com.onec.onec-colima
/bin/bash /usr/local/libexec/onex-minigz/minigz-onec.sh --profile onec status
```

容灾验收时，分别检查两项 launchd 任务，以及 `colima-onex` 和 `colima-onec` 各自的容器状态。OneC 的代理容器为 `onex-proxy`，宿主机端口为 `6600`。

## 部署与日常运维

以下命令均由 `jessica-onec` 在 minigz 上执行。首装或需重新生成容器时，使用同版本的首装包和已登记的 Server 发布公钥。日常发版沿用已签名的 Server 发布流程。

```sh
onex_ops=/usr/local/libexec/onex-minigz/minigz.sh
/bin/bash "$onex_ops" bootstrap /path/to/bootstrap-commit /secure/server-release.pub
/bin/bash "$onex_ops" status
/bin/bash "$onex_ops" docker logs --tail 100 onex-server-1
/bin/bash "$onex_ops" docker exec onex-valkey-1 valkey-cli ping
```

用 `sudo /bin/launchctl print system/Npc` 检查 NPC。公网入口仍是 `x.onec-ai.com`，核对 NPS 到 minigz 的 OneX 端口 `18700` 的映射。

## FileVault 解锁与重启验收

1. **计划重启前**，安排有 FileVault 解锁资格的人到场，确认显示器和键盘可用。将个人恢复密钥交由组织授权人员保管。若要通过 SSH 解锁，先在维护窗口验证 Apple 芯片、macOS 26 或更新版本、Remote Login 以及锁屏阶段可用的直达管理网络。本机当前是 Apple 芯片，远程解锁通路仍需实测。[Apple FileVault 文档](https://support.apple.com/en-ph/guide/security/sec8447f5049/web)
2. **机器停在 FileVault 解锁界面时**，由值守人员本地解锁，或使用已验收的直达 SSH 通路解锁。把 NPC 公网隧道视为解锁后的服务。当前 OneX 数据盘为未加密的 APFS 卷，解锁系统后，用 `diskutil info /Volumes/onex_data01` 确认数据盘挂载在约定路径。将来若启用数据盘加密，由值守人员按该盘的凭证流程解锁。
3. **解锁后**，检查 OneX 的 launchd 状态与日志，然后运行 `minigz.sh status`，核对 Server、Valkey、RustFS、发布执行器。检查本机 `http://127.0.0.1:18700/v1/healthz`、公网 `https://x.onec-ai.com/v1/healthz` 和 NPC 状态。
4. 用一台真实 Edge 验证 WebSocket 重连并核对服务端配置应用记录。若公网健康接口正常但握手仍持续报 `ERR_REDIS_CONNECTION_CLOSED`，先从 Server 容器按其运行配置验证新建 Valkey 连接，再按生产变更流程仅重启 OneX Server，复查 Edge 配置回执。若启动因 Valkey AOF 报错，保留数据并按生产备份恢复流程处理。
