# 洞天从零创建的 Linux 成员验收

从仓库根目录运行 `bun --no-env-file test server/test/caves-flow.test.ts` 会启动独立的回环 OneX Server 和两套设备身份。Agent 会话启动和消息使用合成的 Edge WS 输入，Tooth 发行、租户签发、密码登录、摘录校验、邀请、目录绑定、任务、签收、服务重启和撤包均调用实际接口。

另一路在 Apple Silicon Mac 的专用本地 Lima 虚拟机里运行 Linux 成员。测试创建独立的临时租户和三个普通成员。Linux 客户端注册自己的设备，从刚创建的本机目录计算规范路径摘要，向同一个 Server 发起 WS 回流。它由成员 HTTP 接受邀请并绑定实际目录、接单，读 `amounts.json`，计算并交付 `totals.txt` 的文本。服务重启后同一 Linux 进程继续查询任务。其余成员在 Mac 侧调用 HTTP。它使用两个内核，共享一台物理 Mac；该 Linux 客户端的 Agent 回流数据由脚本产生。正式收件/签收逻辑及拒绝对照见 [Server 测试](../../../../server/test/caves-flow.test.ts)。

本次记录来自 Apple Silicon、Lima 2.3.0、Alpine Linux 6.12.115-0-virt aarch64、普通 UID 501。原工作目录已删除，回执保留其摘要、设备/工作空间/任务 ID、交付文本摘要和 Linux 端发起的各项 HTTP 状态。[运行回执](observed.json)

## 复跑本地虚机

要求本机安装 Lima 与 Bun、Python 3、curl 和 SSH。下列命令创建新 VM；既有 Colima profile 保持独立。下载的基础镜像使用配置中的 SHA-512；Python wheel 仅在临时目录加载，客户端会验证固定 SHA-256。

```sh
cave_run=$(mktemp -d)
export LIMA_HOME="$cave_run/lima"
mkdir -p "$LIMA_HOME"
limactl start --tty=false --name=cave tests/e2e/member-work/cave-linux/guest.yaml
python3 -m pip download --only-binary=:all: --no-deps --dest "$cave_run" websocket-client==1.8.0
export ONEX_CAVE_LIMA_CONFIG="$LIMA_HOME/cave/ssh.config"
export ONEX_CAVE_WS_WHEEL="$cave_run/websocket_client-1.8.0-py3-none-any.whl"
export ONEX_CAVE_VM_RECEIPT="$cave_run/receipt.json"
bun --no-env-file test server/test/caves-flow.test.ts
limactl stop cave
limactl delete cave
```

Lima 只挂载客体临时卷。设备的 HTTP 与 WS 都走经过主机密钥校验的本机 SSH 反向转发，转发两端均监听回环。会员登录 token 通过测试进程 stdin 传递。输出回执路径必须尚未存在。运行结束后可保留回执，并清理本次创建的临时运行目录。

## Mac 真实双 Agent 与同一 Linux 成员的联合运行

保留同一个运行中的测试 VM，在启动命令后的清理步骤前运行下列命令。`ONEX_POC_CLAUDE` 和 `ONEX_POC_CODEX` 指向两个原厂可执行程序，`ONEX_POC_DAEMON` 指向本次核验的开发构建。此模式在同一租户、同一洞天内，从 Mac 的真实私有会话选择一句摘录，再由 Linux 成员用自己的实际工作目录接单、生成并交付文本，Mac 签收。旁观成员读取原会话正文返回 404。

```sh
ONEX_POC_DAEMON=/path/to/onexd \
ONEX_POC_CLAUDE=/path/to/claude \
ONEX_POC_CODEX=/path/to/native/codex \
ONEX_CAVE_VM_SSH="$LIMA_HOME/cave/ssh.config" \
ONEX_CAVE_WS_WHEEL="$cave_run/websocket_client-1.8.0-py3-none-any.whl" \
ONEX_CAVE_VM_RECEIPT="$cave_run/native-member-receipt.json" \
bun --no-env-file tests/e2e/workspace-return.ts --create-cave
```

[同次精简回执](observed.json)的 `native_mac_issuer_and_lima_executor` 对齐双方独立记录的洞天、任务、Linux 工作空间、交付版本和 SHA-256。Mac 的 Claude Code 2.1.116 和 Codex CLI 0.164.0 各留下一个原生 SID。Linux 侧的目录、HTTP 行为和交付文件来自虚机，Agent 会话事件由脚本生成。另一条 `isolated_server_regression_linux_member` 保存前述 Server 回归的独立运行结果。
