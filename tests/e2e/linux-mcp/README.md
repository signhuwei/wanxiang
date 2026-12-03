# Linux x64 受管 MCP 发行验收

在 Linux x64 的普通用户账户运行，使用 Bun 1.4.5、Python 3 和已安装的 Server 依赖。准备当前源码构建的 onexd 和原厂 Codex CLI 0.164.0 Linux x64 可执行文件。测试使用临时租户、随机端口和独立设备目录，退出时回收。测试只调用 MCP，不使用模型。

```sh
(cd server && bun install --frozen-lockfile)
ONEX_TEST_LINUX_ONEXD=/absolute/path/onexd \
ONEX_TEST_LINUX_CODEX=/absolute/path/codex \
  bun --no-env-file tests/e2e/linux-mcp/run.ts
```

脚本从真实发行 API 创建 Linux x64 MCP，上传、发布、按租户签发。onexd 用普通成员登记的设备令牌连到 Server，经 IPC launch 生成 Codex 配置。Codex App Server 在新线程中枚举并调用 `identify`，校验本次随机值、操作系统及架构。撤销包授权后，已有设备下载返回 404，再次 launch 的目录与新的原生线程都没有该工具。已运行的进程仍使用原启动快照。

2026-12-03 在隔离 Server 和 Ubuntu x86_64 实机上使用 Codex 0.164.0 完成以上流程。[实机结果](observed.json) 包含发布物、daemon 的 SHA-256、两次原生线程 ID 和撤权结果。

跨机复跑时，`ONEX_TEST_LINUX_DRIVER` 可指向本地可执行脚本。脚本接收一个参数（本地临时 Server 的 TCP 端口），将远端回环端口转发到该 Server，再在 Linux 执行 `python3 native.py 远端端口 onexd绝对路径 codex绝对路径`。标准输入输出由测试驱动交换临时设备凭据和测试结果。原厂 Codex 的两端副本须具有相同 SHA-256。
