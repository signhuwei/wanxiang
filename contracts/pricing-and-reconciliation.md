# 模型定价与对账

官方锚价记录厂商原始单价，渠道采购报价记录本平台从供应商购买的单价，商业方案记录租户签约售价。三层各自发布和保留版本。平台销售按已签售价结算，采购按实际命中渠道的冻结报价入账，充值批次按实付人民币核算成本。

## 官方锚价与采购报价

下表路径均以 `/v1/platform` 开头，由平台管理员操作。修订写入带 `Idempotency-Key` 和期望修订号。

| 方法和路径 | 契约 |
| --- | --- |
| `GET /models/:model_id/official-prices` | 返回历史记录、发布头 `head_revision`、当前模型身份修订和 `applicable`。`as_of` 指定查询时点。`GET /models/:model_id/official-prices/:revision` 回读准确历史版本。 |
| `POST /models/:model_id/official-prices` | 提交 `expected_revision,model_identity_revision,model_reference,source_url,pricing_url,currency,prices,valid_from,valid_until?`。来源与价目链接须为 HTTPS。发布版本绑定精确模型身份，原价由平台登记。 |
| `GET/PUT /providers/:provider_id/accounts/:account_id/procurement-default` | 采购渠道默认配置。写入 `expected_revision,currency,multiplier_ppm`。`currency:null` 继承锚价币种，未配置时四项倍率均为 `1000000` ppm，即 1 倍。 |
| `GET /providers/:provider_id/channel` | `accounts` 每项带 `procurement_default`，包含账户和渠道 ID、默认配置修订、采购币种与四维倍率。账户动作 `read_procurement_default` 可进入默认配置。 |
| `GET/PUT /deployments/:deployment_id/procurement-override` | 单部署覆盖。写入 `expected_revision,deployment_revision,overrides`。各维度可用 `{kind:"absolute",currency,rate_micro}`、`{kind:"ratio",ratio_ppm}` 或 `null` 继承。部署升版后须为新版登记覆盖。 |
| `GET /models/:model_id/channel-pricing` | 返回 `model_id`、`legacy`、`pool_revision`、`pool` 与 `actions`。可传 `pool_revision` 读取指定已发布模型池修订，省略时读取当前发布头。型号列表中的 `read_channel_pricing` 动作提供入口。 |
| `POST /deployments/:deployment_id/quotes/derive/preview` 和 `/publish` | 基于人工审核匹配的当前模型身份，以 `{model_id?,deployment_revision,expected_quote_revision,valid_from,valid_until?,reason}` 试算。唯一已审核匹配时可省略 `model_id`。发布附预览的 `preview_basis`，重验版本、价格和换算依据，有阻塞项或依据变化时需修正后重新预览。 |

各维度为 `input`、`output`、`cache_read`、`cache_write`。官方价格使用三位币种代码和每百万 Token 的原币微单位十进制字符串。`"0"` 表示官方明确免费，`null` 表示该维度缺价。当前适用价按模型身份和 `valid_from` 选择，UTC 有效区间左闭右开，后版截断前版适用区间，后版到期后前版不恢复。

采购推导逐维采用单部署绝对价、单部署倍率乘官方锚价、渠道默认倍率乘官方锚价的优先顺序。报价币种按渠道配置、适用锚价、首个绝对价的币种依次查找。遇到跨币种时，按报价 `valid_from` 的两条原币兑人民币汇率以有理数换算，并对每维最终原币微单位向上取整一次。同币种无需换算，人民币用 `1/1`。缺价或缺失、过期的必需汇率阻止推导发布。发布固化绝对单价、模型身份、锚价和规则修订、各维度采用的公式与有理数汇率。手填采购报价及历史回读继续使用[原报价接口](routing-pricing-and-staging.md#采购报价和汇率)。

`legacy` 使用型号直连配置的渠道与其默认账户。部署必须在该账户的当前默认端点上精确匹配原始型号，`deployment_match` 记录唯一匹配 `exact`、缺匹配 `missing` 或多重匹配 `ambiguous`。`pool` 来自指定修订实际发布的成员，逐项返回当前 `eligible`、原因 `reasons` 与路由 `priority`。每个渠道条目包含账户默认值 `account_default`、适用的部署覆盖 `deployment_override` 及四维 `purchase_rules`。每维给出规则来源和对应的倍率或固定原币单价，例如 `75100` ppm 表示按官方标价的 7.51% 计算采购价。`quote` 载明查询时点适用的已发布报价及其冻结依据。存在目标部署但缺适用报价时，`quote_reason` 给出原因。已发布倍率版本引用的历史采购报价和折算仍可通过其 `source_rate_key` 回读。

正式计量模型池仍从 `POST /models/:model_id/input-multiplier/preview` 试算，并经 `POST /models/:model_id/input-multiplier/revisions` 发布 `source_rate_key`，将当时的采购报价及折算引用固定到对应模型池修订。缺少既有输出与缓存售价时，以已生效官方价及汇率作为三项初始售价。商业方案要用于该模型池时，以同模型的 `source_rate_key` 关联已发布的池和渠道报价。采购建议输入倍率和租户签约价各有依据。正式计量入口还要求明确签发固定池与受管 Codex CLI、设备加入 `ONEX_ROUTE_POOL_DEVICES` 及其他[路由门禁](routing-one-chain.md#正式运行入口)。

## 销售价、展示档位与签约

`POST /v1/platform/commerce/model-prices/preview` 接收 `model_id`、`discount_ppm`、`input_price_mode`，可附 `anchor_revision`、`fx_revision`、`input_price_erasers` 和 `source_rate_key`。预览可自动选择当前适用锚价与汇率。`discount_ppm` 是售价占原价的比例，`800000` 表示八折。用锚价、原币兑人民币的有理数汇率和折扣计算四维单价，四舍五入至整数毫橡皮／百万 Token。人民币原价的 `fx_revision` 为 `null`。

预览返回参与比较的 `calculated_rates`、展示用整数 `input_tier_erasers`、拟签四维单价和精确锚价参数 `anchor_pricing`。`exact` 模式使用计算出的毫橡皮输入单价。`integer` 模式可从建议档位选定整粒，也可明确指定 `input_price_erasers`，锁定后的输入单价为整粒数乘 1,000，输出和缓存读写仍使用计算价。输入建议档位与原有按输出价格比较的商业展示档位分别计算。[商业计费协议](capability-commerce.md#条款版本和签发)

发布 `POST /v1/platform/commerce/plans` 时，`terms.model_prices` 的锚价行使用 `{model_id,source_rate_key?,anchor_pricing:{anchor_revision,fx_revision,discount_ppm,input_price_mode,input_price_erasers}}`。整数模式须明确给出锁定值，精确模式的锁定值为 `null`。Server 按固定锚价及汇率修订计算并保存最终四维费率和依据。发布结果包含最终费率与锚价参数，金额和版本由 Server 校验。签发方案时，销售费率再以租户签发修订和 `rate_version_id` 留存，投影与租约关联该次签发。之后更新锚价、报价、汇率或方案版本时，已签费率和历史结算维持原值。已有手工四维费率及原可签费率写法继续支持。兼容设备继续接收既有 `config.rates` 四维费率结构。

Master 预览、签发和回读具体合约签发修订时，`sales_rate_snapshots` 的每条销售费率均带 `anchor_pricing`。预览读取所选方案的锚价依据。历史签发从摘要匹配的冻结方案版本回读同一依据。手工费率或缺少可核验依据时为 `null`。租户签发详情继续返回已签四维费率和有效期。

## 渠道充值批次与供应商确认

渠道流水按 `funding_id` 归属资金，同一资金钱包可由多个账户共用。`POST /v1/platform/providers/:provider_id/channel-ledger/recharges` 记录到账的原币 `amount_micro`，可附实际支付人民币微元 `paid_cny_micro`。有实付款时以两者的比值保留精确批次成本，充值先抵原币欠额，剩余单位按批次 FIFO 分摊。支出部分消耗批次时按余额比例分配微元，整批用完时计余下成本。期初余额、无实付款的充值、余额观测新增金额和历史缺凭证部分按未知成本处理。

`GET /v1/platform/providers/:provider_id/channel-ledger/expenses/:entry_id/cost` 分别返回冻结报价折算 `quote_cny_micro`、包含已知批次金额与缺口的 `cost_basis`、分摊明细 `allocations` 和可用的路由引用 `route`。`POST .../expenses/:entry_id/reconcile` 使用 `Idempotency-Key` 提交 `{actual_amount_micro,actual_cny_micro?,reference,note}`，按供应商凭证确认实际扣减。确认保留原估算和初次分摊，登记实际金额及需要的库存调差。更新过的余额观测继续作为其后余额计算基准。相同确认可重放，资金钱包中的同一供应商凭证限用一次。现有台账继续接受已有文档中的充值、观测和手工费用写法。[渠道到租户的单链路联验](routing-one-chain.md)

## 租户账单与请求归属

平台读取 `GET /v1/platform/commerce/tenants/:tenant_id/statement`，有效租户的户主读取 `GET /v1/commerce/statement`。两接口分页，支持 `kind=usage|ledger`、可选上海自然日 `from` 和 `to`（均包含端点日期）和 `q` 搜索。`ledger` 读钱包流水，`usage` 列出 `lease_id`、`request_id`、用量、结清引用和可核实的冻结费率。平台可在用量行读取采购、报价和供应商确认的关联，租户户主只读自己的销售信息。

正式计量路由以同一请求中完成的实际部署尝试关联采购费用。费用凭证由租户、设备、请求和尝试定位，同时保存所用报价版本。销售端在原租约结清后才给请求标记 `settled` 并列 `charged_milli`。可核验费率时按冻结的四维费率及 Token 数合计，每请求向上取整至整数毫橡皮。旧路由用量须有完整记录且租约下各请求费用之和等于结清值，才归属为该请求扣款。尚在活动租约的用量标记 `pending`，缺凭据或无法核对的记录标记 `unverified`，两者 `charged_milli` 为空。历史账本维持原结清金额，缺失的费率、成本和采购链路按现有证据显示为空。

### 历史重算批次

Master 通过 `/v1/platform/commerce/tenants/:tenant_id/statement/repricing/preview` 预览，向 `/statement/repricing` 提交同一表单和 `Idempotency-Key` 发布。表单包含 `through`（含当时刻的 UTC 截止时间）、`reason` 和 `prices`。每条价格指定模型、渠道、官方锚价修订、销售汇率修订和销售系数。可注明缓存写入时长、官方计价说明和按输入总量触发的长上下文倍率。已知渠道采用对应规则，渠道缺失时逐维用可核验报价的最高售价。Claude 的未知缓存写入时长采用官方 1 小时档。估算依据、官方价目和缺失原因与请求结果一并保存。

批次冻结原实扣可核金额、原始四维 Token、重算费率、金额和差额。仅完整用量可重算，原实扣只从可归属账本取得。差额以重算减原实扣计算。Master 可分页回查批次及其请求快照，户主与 Master 网页用量可按 `repricing_status=recomputed|estimated|pending|none` 筛选。发布只登记核算依据和结果，余额、历史扣款、租约与实时签约费率继续按原账本和合约执行。
