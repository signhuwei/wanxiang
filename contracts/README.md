# 契约 v0

2026-11-19 草案，S0 结束时冻结。只有总督能修改本目录；要改契约，经文件邮箱给总督（`governor`）发信说明理由。当前版本 v0.15（2026-11-21）。

| 文件 | 内容 |
| --- | --- |
| [edge-ws.md](edge-ws.md) | Edge 与 Server 之间的 WebSocket 协议 |
| [http-api.md](http-api.md) | Server HTTP API（管理端、Desktop 登录、Agent 调用共用） |
| [desktop-releases.md](desktop-releases.md) | S2 内测安装包发布与员工下载 |
| [data-model.md](data-model.md) | system 库和租户库的表 |
| [capability-policy-v2.md](capability-policy-v2.md) | 模式化能力条目、签发流程、充值凭证及设备应用确认 |
| [capability-contract.md](capability-contract.md) | 平台合约、租户配置、有效投影和下发 |
| [pricing-and-reconciliation.md](pricing-and-reconciliation.md) | 官方锚价、渠道采购、租户售价与对账 |
| [errors.md](errors.md) | 错误码 |
| [csi-bus-v0.md](csi-bus-v0.md) | 跨端投递：消息、命令、目标、逐段回执、补传、有效期（2026-12-09 草案 v0.1） |
| [onexd-api.md](onexd-api.md) | onexd 管理 API 与本地 MCP 服务（2026-12-09 草案 v0.1） |
| [work-item.md](work-item.md) | **仅引用 §2.2 工作项实体、§2.5 材料、§4 授权分级**；其余章节仍为草案，不具契约效力 |

2026-12-09 草案新增后两份文件。经两轮评审，`csi-bus` v0.2 与 `onexd-api` v0.1 **冻结为实现基线（2026-12-09）**；工作项只冻结 §2.2、§2.5、§4，迁移另见 `docs/plan/work-item-migration.md`。并入正式版本号由总督执行。

通用约定：

- ID 用带前缀的 ULID，例如 `ten_01J...`、`usr_`、`dev_`、`evt_`、`cmd_`、`tdl_`、`del_`、`apr_`。
- **例外：`ses_` 不是 ULID。** 会话编号是 UUIDv5（命名空间为设备 ID 的 UUIDv5，名字为 `<agent>:<原生会话 ID>`），与 [edge-ws.md](edge-ws.md)「OneX session_id」一致；序列化在 UUID 文本前加 `ses_` 前缀。它必须可从设备与原生标识重算，因此不用随机 ULID。
- 逻辑空间 `spc_` 与物理位置 `wsp_` 是两个 ID：`spc_` 跨设备稳定，`wsp_` 是设备 + 规范路径摘要。
- 时间用 RFC 3339 UTC 字符串；时长用毫秒整数。
- 橡皮是平台交易的计价代币，以“粒”为单位，数量可以是小数。当前 1 粒橡皮对应人民币 1 元。平台用橡皮为服务标价，便于交易和后续调价。界面录入与展示的余额、配额、用量和费用均以粒为单位，例如 0.5 粒橡皮。
- 账本和协议中的 `*_milli` 字段以整数记录毫橡皮，1 粒橡皮 = 1,000 毫橡皮。费率字段 `*_milli_per_mtok` 以毫橡皮/百万 token 为单位，例如每百万 token 0.5 粒橡皮对应字段值 500。
- 所有写操作接受 `Idempotency-Key` 请求头（HTTP）或 `op_id` 字段（WS），重复提交返回第一次的结果。
- 所有对象带 `revision` 整数，更新时传入期望值，不一致返回 `conflict`。
