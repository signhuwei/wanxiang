# 租户与成员登记

## 组织和身份

单位登记包含中文名称、租户 ID 简记、地址、税号和账户。中文名称及简记在平台登记空间中唯一，均可用作登录租户。新租户简记为 1–32 个 ASCII 字符，以字母数字开头，其余可为字母数字、点、短横线或下划线。系统 `ten_…` ID 仍可作为登录租户。新登记名同时检查现有租户名称、简称及待审核申请。旧租户沿用已有登录方式，可直接补充单位档案。

成员登记包含姓名、用户 ID、邮箱、手机号和初始密码。岗位、年龄和性别为可选，年龄如填写必须为 0–150 的整数。姓名最多 32 个 Unicode 字符，用户 ID 与租户简记使用同样的 ASCII 规则。姓名和用户 ID 在租户内唯一。邮箱及手机号在本租户也须唯一，因为这四项都可用于密码登录。比较时采用 NFKC、忽略大小写并去除首尾空白。邮箱保留标准地址，手机号可填中国大陆 11 位手机号或带国家代码的 E.164 格式。账号里的联系方式可用于查找登录标识，当前密码登录不发送验证码。已有账号保留此前的密码及登录标识。

初始密码至少 12 个字符，最多 256 UTF-8 字节。密码只保存 Argon2id 摘要。公共状态接口只返回编号、状态及批准后的租户简记。单位档案及联系人只向获授权的管理端公开。

## 流程和接口

| 方法 | 路径 | 权限和行为 |
| --- | --- | --- |
| POST | `/v1/tenant-registrations` | 提交公开申请。请求 `{organization,owner}`，受速率限制，返回 202 及申请编号。 |
| GET | `/v1/tenant-registrations/:id/status` | 用申请编号读取处理状态。 |
| GET、POST | `/v1/platform/tenant-registrations` | Master 分页查看、搜索和按状态筛选申请，或代为提交申请。 |
| GET | `/v1/platform/tenant-registrations/:id` | Master 查看申请详情。 |
| POST | `/v1/platform/tenant-registrations/:id/decision` | Master 提交 `{decision,revision,note?}`，decision 可为 `approved` 或 `rejected`。通过时开通租户与户主。拒绝时释放名称占用。两种结果均清理待审密码摘要并记录审计。 |
| POST | `/v1/members/registrations` | 户主或管理员按合约席位开通成员。可提交 `role`、`group_id`，默认创建普通成员。只有户主可以开通管理员或组管。允许使用原有的成员角色管理功能调整角色。 |
| GET、PATCH | `/v1/tenant/registration-profile` | 户主和管理员可以读单位档案，带当前 `revision` 更新地址、税号及账户。 |
| POST | `/v1/auth/password-login` | 原请求仍为 `{tenant,username,password,kind?}`。新账号的 `username` 可为姓名、用户 ID、邮箱、手机号。Web、Desktop、CLI 共用服务端校验。 |

写入请求必须提供 `Idempotency-Key`。申请中的 `organization` 使用 `name, login_id, address?, tax_id?, bank_account?`。户主和成员使用 `name, login_id, email, phone, password, occupation?, age?, gender?`。

Master 审核通过后继续使用能力合约签发入口。已开通的户主可以登录，开通员工须先有生效合约及剩余席位。单独更新描述性单位档案不变更登录标识。原有验证码、邀请码、租户作用域和角色边界继续由各自的接口控制。
