# P1 联调验收测试

按 csi-bus-v0 §17，验证 Server、Edge、Web 对同一次操作给出相同的目标、状态与副作用次数。

## 测试分组

| 组 | 场景数 | 形式 | 负责线 |
| --- | --- | --- | --- |
| A | 2 (幂等与重发) | 自动化 | Server + Edge |
| B | 3 (游标、墓碑、换代) | 自动化 + 逐帧日志 | Server + Edge |
| C | 3 (三个中断窗口) | 自动化（注入崩溃点） | Server + Edge |
| D | 2 (提交身份) | 自动化 | Edge + Server |
| E | 2 (审批与影响) | 端到端脚本 | Edge + Web |
| F | 2 (成员与材料) | 端到端脚本 | Server + Web |
| G | 1 (space 绑定) | 端到端脚本 | Server + Web |
| H | 1 (无洞天) | 端到端脚本 | Server + Web |

## 执行顺序

1. **W4.1 (当前)**: A/C/D 组自动化用例
2. **W4.2**: B 组（需保留逐帧日志供人工核验）
3. **W4.3**: E/F/G/H 组端到端脚本

## 测试环境

- Server: HTTP `/v1/*` + WS `bus_deliver`/`bus_ack`/`bus_receipt`
- Edge: 本地 `bus_inbox` + 伪 WS 客户端
- Web: fixture 模式（读 `/v1/*`，不发 HTTP POST）

## 文件结构

```
test/joint/
  README.md              # 本文件
  fixture.ts             # 联调测试夹具（Server + 伪 Edge）
  a-idempotency.test.ts  # A1/A2: 幂等与重发
  c-recovery.test.ts     # C1/C2/C3: 三个中断窗口
  d-submit.test.ts       # D1/D2: 提交身份
  b-cursor.test.ts       # B1/B2/B3: 游标、墓碑、换代（含逐帧日志）
  e-approval.e2e.ts      # E1/E2: 审批与影响
  f-member-material.e2e.ts # F1/F2: 成员与材料
  g-space.e2e.ts         # G1: space 绑定
  h-no-cave.e2e.ts       # H1: 无洞天
```
