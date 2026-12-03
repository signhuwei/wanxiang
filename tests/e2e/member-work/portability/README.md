# 洞天技能在原生 Agent 中的验收

## Codex CLI 标准插件安装

从仓库根目录运行 `ONEX_POC_CODEX=/absolute/path/to/codex python3 tests/e2e/member-work/portability/codex-plugin.py`。脚本在独立用户目录中创建本地市场，用原生 CLI 安装标准插件 1.0.0，经 app-server 查技能名称和启用状态，卸载后重新查询。该用例覆盖独立插件消费，无需 OneX 租户或模型。[Codex 结果及官方 schema 校验](codex-plugin-observed.json)

## Claude Code 受管技能

在 Apple Silicon Mac 设置 `ONEX_POC_DAEMON` 和 `ONEX_POC_CLAUDE` 为各自可执行文件的绝对路径，运行 `bun --no-env-file tests/e2e/member-work/portability/claude-skill.ts`。测试为隔离成员签发 Tooth 1.0.1，使用 Claude 的原生斜杠命令，直接在回环上游确认技能正文。撤权后再次启动，核对插件已从启动参数移除、普通请求成功且无技能正文。[Claude 结果](claude-skill-observed.json)

## Kimi Code 受管技能

在 Apple Silicon Mac 上准备本次构建的 `onexd` 及 Kimi Code 2.3.0 的 `darwin-arm64` 原厂可执行文件。验收脚本对照厂商清单核验 SHA-256，然后在临时目录启动独立 Server、Edge、受管 Kimi 和回环模型服务。它在测试租户内分别发布两版洞天 Tooth，使用普通测试成员运行 Kimi。[厂商制品摘要](https://code.kimi.com/kimi-code/binaries/2.3.0/manifest.json) · [Kimi Code Agent Skills](https://moonshotai.github.io/kimi-code/en/customization/skills)

```sh
ONEX_POC_DAEMON=/absolute/path/to/onexd \
ONEX_POC_KIMI=/absolute/path/to/kimi-code-darwin-arm64 \
bun --no-env-file tests/e2e/member-work/portability/kimi.ts
```

1. 签发洞天 1.0.0。Kimi 正常发起一次推理，技能列表中没有洞天。
2. 仅签发 1.0.1。Edge 已接收新策略，并向下一次受管启动安装与发行制品逐字节一致的 `SKILL.md` 和 `templates.json`。首次推理呈现原厂发现的技能列表与工具 schema。回环模型请求调用该版本 Kimi 的内建 `Skill` 工具。第二次推理在上游观察到 Kimi 提供的完整洞天 skill 正文。
3. 撤回签发。Edge 确认新修订后，新受管会话的目录和技能列表均无该包，推理仍然成功。成员网页使用的 `GET /v1/caves` 同时撤去 `create` 动作。

这组证据覆盖 Kimi 2.3.0 的 macOS ARM64 skill 下发、发现和读取。模板文件核对到安装字节。Kimi 侧的委派、MCP 调用、原生插件安装以及其他平台仍需分别验收。[实测回执](observed.json)

## OpenCode、Hermes 与两款桌面宿主

OpenCode 和 Hermes 的试验从相同的 [MCP 声明](mcp.json) 和 [只读工具](../../linux-mcp/probe.py) 生成各自的临时宿主配置。再装入同一份洞天技能和独立观察插件，核对原厂工具返回、hook 和移除效果。OpenCode 使用回环模型，Hermes 直接调用宿主工具分发器。两条链均在 OneX 正式纳管之外。[OpenCode 脚本](opencode.ts) · [OpenCode 回执](opencode-observed.json) · [Hermes 脚本](hermes.py) · [Hermes 回执](hermes-observed.json)

WorkBuddy 本机安装与合格版本不符，DeepSeek Harness Desktop 当次缺少固定版安装包。具体版本、探测方法和未验证项列在[桌面回执](desktop-observed.json)。
