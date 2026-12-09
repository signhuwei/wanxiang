# 版本基线与分支角色

2026-12-09 建立。本文件回答"从哪个提交开始工作"，取代任何以 rc 编号描述源码身份的说法。

## 1. 唯一基线

| 角色 | 提交 | 日期 | 说明 |
|---|---|---|---|
| **生产基线** | `4ec86ba`（`4ec86ba612b1`） | 2026-12-05 19:40 | 线上 Server 版本串即此提交；Desktop rc68 同源 |
| **0.2.x 开发线** | `232aa86` | 2026-12-08 11:36 | `feat/work-item-v2` 头；包含全部基线提交，领先 24 个提交 |

`4ec86ba` 同时是以下三个引用的指向：

- `origin/deploy/colima-release`
- `origin/build/onex-0.1.0-rc68`
- Desktop rc68 的构建源

**兼容目标一律是 `4ec86ba`；新功能在 `232aa86` 或其后续提交上开发。**

## 2. 规则

1. **源码身份只写提交号**，格式为 7 位短哈希。`rcNN` 只用于指代已发布的安装包，不得用来描述源码。
2. 设计文档、契约、任务卡引用代码时，在文首写明所依据的基线提交；基线变更时同步更新。
3. 任何声称属于 0.2.x 的分支，必须包含 `4ec86ba`。合并前用 `git merge-base --is-ancestor 4ec86ba <分支>` 校验。
4. 契约头部钉住基线提交；实现分支落后于契约基线时，先对齐再开工。
5. 不新建与开发线平行的实现分支。需要并行时用同一基线加独立工作树，不用第二条时间线。

## 3. 分支角色（2026-12-09 核对）

| 分支 | 相对基线 | 角色 |
|---|---|---|
| `deploy/colima-release` | = 基线 | 发布线，只接受已验证的合并 |
| `build/onex-0.1.0-rc61..rc68` | 递增 | 历史发布产物，只读 |
| `feat/work-item-v2` | +24 | **0.2.x 开发线**（工作项、材料、灵通草稿、移动端） |
| `dev/wiv-accept` | +3 | 平行线，已被开发线吸收大部分内容，待收编 |
| `feat/member-work` | 祖先 | 人对人派工已随基线发布，无剩余代码 |
| `main` | 祖先 | 落后于基线，不用于开工 |
| `feat/provider-model-intake` | 待核 | `origin/HEAD` 当前指向它，默认分支设置待确认 |

## 4. 待处置

### 4.1 `dev/wiv-accept`（推荐收编）

三个提交中，`7467cbc`（工作项改造提案）已在开发线；真正独有的只有两个端到端测试提交：

- `6f04528` test(e2e): add two-device L3-MINUS acceptance fixture skeleton
- `e8663c6` test(e2e): stop the L3 fixture reporting non-results as passes

建议：把这两个提交 cherry-pick 到开发线，验证后删除该分支。若两周内无人认领，直接归档。

### 4.2 本地发布分支落后

部分工作树中的本地 `deploy/colima-release` 停在 `b568120`（12-02），比远端落后。使用前先 `git fetch origin`，以远端为准。

### 4.3 默认分支

`origin/HEAD` 指向 `feat/provider-model-intake`，不是 `main` 也不是发布线。克隆者对"最新代码"的第一印象会因此偏移，需要明确默认分支或在 README 写明入口。

## 5. 设计稿中的过期引用

`OneX_0.2.x_整体设计_20261209-4.md` 有两处仍写 rc57 / `90e3cac`：

| 位置 | 现文 | 应改为 |
|---|---|---|
| 系列目标与版本依据 · 现状依据 | "用户此前指定的 rc57 源码快照为 `90e3cac`" | "现行生产基线为 `4ec86ba`（rc68）；rc57 的 `90e3cac` 为 12-02 快照，已过期" |
| §2.2 末段 | "不代表现有 rc57 或各宿主均已实现" | "不代表现有 `4ec86ba` 或各宿主均已实现" |

## 6. 复核命令

```sh
git fetch origin
git rev-parse --short origin/deploy/colima-release   # 应为 4ec86ba
git rev-parse --short origin/build/onex-0.1.0-rc68   # 应为 4ec86ba
git merge-base --is-ancestor 4ec86ba feat/work-item-v2 && echo ok
git log --oneline 4ec86ba..feat/work-item-v2 | wc -l # 24
```
