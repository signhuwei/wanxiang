# OpenCode 1.19.6 宿主资格测试

这项测试直接启动 macOS arm64 原厂 OpenCode，使用一次性项目、模拟模型和本地 MCP。运行记录覆盖原生发现、执行、工具回执、指定会话续接及移除后的新会话。OneX 的受管启动、租户授权、用量结算、活动会话插话与多人投递需要另行联调。[运行回执](opencode-observed.json)

## 复跑

准备 Bun、ripgrep、系统 Python 3 及原厂 OpenCode 1.19.6。macOS arm64 的 npm 压缩包 SHA-512 为 `GZjEsOTlr/e8fUF+lsFtTJGNIyHfUZcN9+iN6uXAbsH6t1PJABZrWE+5Lu2raX7g/EUXXCCB9NJ9L0AyMcWkKA==`（Base64）。脚本还核对解出的程序 SHA-256。宿主枚举到技能后，原生工具加载技能和附件时会运行 ripgrep。只给系统命令的 PATH 会导致加载报错。本次使用 ripgrep 15.2.0。[官方平台发行元数据](https://registry.npmjs.org/opencode-darwin-arm64/1.19.6)

为复验原生插件，预取匹配的 SDK 到空目录。宿主启动时会等待插件依赖。测试将准备好的 SDK 复制到一次性配置目录，推理阶段直接使用本机回环地址。

```sh
sdk_dir=$(mktemp -d)
npm install --prefix "$sdk_dir" --ignore-scripts --no-audit --no-fund --save-exact @opencode-ai/plugin@1.19.6
ONEX_POC_OPENCODE=/absolute/path/to/opencode \
ONEX_POC_OPENCODE_PLUGIN_SDK="$sdk_dir" \
bun --no-env-file tests/e2e/member-work/portability/opencode.ts
```

## 一次运行证明什么

- 将洞天包内的 skill 目录及附件按原字节放入 `.agents/skills/onex-dongtian`。在实际模型请求中先读到技能目录，再由宿主的 `skill` 工具加载整段正文。[OpenCode 1.x Agent Skills](https://opencode.ai/v1/docs/skills/)
- 从共享 [mcp.json](mcp.json) 解释 stdio、程序及包根相对参数，将固定的 Python 解释器与脚本参数写入 OpenCode 的原生 `mcp.<name>.command`。模型通过宿主公布的 `onexport_identify` 调用 [同一 probe.py](../../linux-mcp/probe.py)，核对本机系统、架构和本次生成的 nonce。[OpenCode 1.x MCP](https://opencode.ai/v1/docs/mcp-servers/)
- 受控 [原生 JS 插件](opencode-hook.mjs) 对两次工具调用分别记录 `tool.execute.before` 和 `tool.execute.after`。插件只记录工具名和阶段。该插件使用 OpenCode 的宿主 ABI。[OpenCode 1.x 原生插件及事件](https://opencode.ai/v1/docs/plugins/)
- 通过 `opencode run --session <id>` 在同一会话恢复前一轮工具结果。移除 skill 和 MCP 配置后启动新会话，模型请求中两者均已消失。此处验证的是已结束一轮执行的本地会话续接。[OpenCode 1.x CLI](https://opencode.ai/v1/docs/cli/)
