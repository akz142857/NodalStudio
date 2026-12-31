# Nodal Studio 数据库模式评估与产品决策

2026-12-31 · 主干 `81b026b9` · 桌面版源码标识 1.10.0 · 评审建议，尚未实施

[打开五个场景的交互评审页](../evidence/database-mode-2026-12-31/index.html) · [查看评估方法与限制](#验证记录)

## 负责人决策

**保留 Database 为一级工作区。以日常查数留住开发者，以代码变更后的数据核验建立差异化。下一版优先解决两项可能损害用户信任的问题，再扩大写入功能。**

[上次五模式评审](../../FIVE_MODE_PRODUCT_REVIEW_2026-12-13.md#L208)将 Database 列为 A 级。建议维持这个投入优先级，发布决策单独看下表。此前的综合评分无法体现一次丢稿或重复提交带来的损失。

| 用户任务 | 当前判断 | 投入决定 |
|---|---|---|
| 快速找到表、查看记录、保存 SQL | 已能承担日常工作。连接隔离标签、筛选、取消、导出值得保留 | 精简首屏，统一搜索默认动作 |
| 修改线上数据或对象 | 已有只读保护、写入复核和冲突处理。异常退出和未知结果仍有缺口 | **把未知结果重发、视图丢稿列为发布阻断项** |
| 验收自己或 Agent 改过的代码 | 已有按代码来源定位、只读抽样、带摘要返回的路径 | 做成可发现、能复核的主流程 |
| 结构演进、关系建模 | Model 已提供历史快照和图谱 | 保持分工，统一历史与实时状态 |
| 全套 DBA 运维、通用 BI、更多数据库引擎 | 本轮没有足够的需求、付费或运维成本证据 | 暂缓扩张，先验证现有三种引擎的工作流 |

**首要用户**是要为代码结果负责的后端、全栈开发者和技术负责人。独立开发者的日常查数、修数是第二条使用路径。以下商业判断是待验证假设，仓库无法提供留存、付费意愿或市场份额。

## 产品与经营选择

以“给订单新增字段后，是否仍有空值”为示范任务。评审者从代码变更定位字段，在 Model 核对结构，进入 Database 查看目标库、样本范围和只读 SQL，确认执行，再带汇总返回原评审。Agent 给出的任意 SQL 继续只填入可编辑标签，由人决定是否执行。

- **已有能力。** [代码来源与返回路径](../../apps/frontend/src/components/code-graph/use-code-database-review.tsx#L121)、[只读核对界面](../../apps/frontend/src/components/code-graph/CodeDatabaseReview.tsx#L112)和[原生抽样实现](../../apps/desktop/src-tauri/src/code_verification.rs#L260)已经相连。抽取至多 100 行，统计样本行数和可选的字段空值数。SQL 无固定排序，样本也没有随机性保证。发现一个空值能给出反例，零个空值仅说明本次样本未发现问题。当前界面已有[范围说明](../../apps/frontend/src/i18n/messages/zh-CN.ts#L9072)。
- **先改善发现和解释。** [官网](../../website/app.js#L41)和 [README](../../README.md#L83)突出 SQL 标签、导出和 [Agent 打开查询](../../apps/frontend/src/App.tsx#L2211)。用上面这条端到端演示补足定位。在回到评审时保留环境、字段、核对时间、版本、抽样范围和失效原因。只带必要汇总，不向 Agent、云端或 Git 自动传递业务行。
- **下一项实验。** 只试一个可选的“查找首个空值”检查。预览查询范围和预计成本，显式运行，允许取消并设时间预算。命中即可停，超时显示“未完成”。即使只取一条反例，找不到时也可能扫描全表。默认保留抽样，先在受控测试库验证成本。
- **渠道与收入。** Community 重点降低首次查数成本。Mac App Store 版要把购买校验、云端能力与导出边界讲清，见[命令权益](../../apps/desktop/src-tauri/src/purchase.rs#L413)及 [PostgreSQL 导出](../../apps/desktop/src-tauri/src/database_export.rs#L324)。[云订阅方案](./CLOUD_SUBSCRIPTION_AND_WEB_APP_PLAN.md#L4)仍在验证。先让团队用手工脱敏的核对摘要进行跨人复核，观察是否反复使用，再决定是否投资共享与审批。基础只读保护和失败恢复应覆盖所有具备相应操作权限的版本。

## 影响发布的证据

P0 建议在下一次发布前解决。P1 纳入随后的可靠性和体验迭代。下文区分前端模拟复现、源码核查和实库结果。

### P0 · 提交结果未知时允许原样重发

**已复现前端行为。** 在模拟 PostgreSQL 的普通表新增一行，预览后确认。让保存接口返回引擎原有的提交结果未知错误。弹窗同时表示“保存失败”、出错自动回滚，并在英文错误里要求先刷新。红色“确认保存”仍可点击。第二次点击产生了与第一次完全相同的请求。[查看弹窗](../evidence/database-mode-2026-12-31/unknown-1440.png)

- [MySQL](../../crates/query-engine/src/table_mutations.rs#L1448) 和 [PostgreSQL](../../crates/query-engine/src/table_mutations.rs#L1605) 对 COMMIT 超时或部分非数据库错误均返回 `OutcomeUnknown`。[桌面命令](../../apps/desktop/src-tauri/src/network_table_edit.rs#L319)把错误转成字符串，[表格](../../apps/frontend/src/components/TableDataPreview.tsx#L760)保留预览并结束忙碌状态，[确认按钮](../../apps/frontend/src/components/database/NetworkTableEditDialog.tsx#L142)随即恢复。
- **风险边界。** 两次请求由用户两次点击产生。样例带固定主键，第二次提交可能遇到唯一约束。若首笔已提交、主键自动生成且业务缺少去重条件，重复新增才是可能后果。本次没有复现真实重复落库。
- **建议。** 优先让未知结果消耗掉本次确认资格。原草稿保留，主动作变为“核对提交结果”。可唯一定位时按键只读核对，无法定位时转人工确认。任何核对都不能自动重放。已回滚、明确拒绝、部分完成、结果未知和审计未记录须分别表达，尤其避免向用户承诺所有 MySQL DDL 均可回滚。
- **验收。** 模拟响应丢失、取消弹窗、切换标签、重新打开和连续点击，同一确认最多发出一次保存。核对后必须重新生成预览。再用隔离的 MySQL 和 PostgreSQL 验证提交成功但客户端未收到回执的情况。

### P0 · 查看数据会丢掉已有视图的定义草稿

**已复现。** 在解锁的模拟 PostgreSQL 中打开普通视图 `public.order_totals`，在定义开头添加 `/* draft_441 */`。点“查看数据”，再回到“定义”。没有放弃确认，正文、未保存圆点和保存能力同时恢复到修改前。[编辑后](../evidence/database-mode-2026-12-31/edited-1440.png) · [往返后](../evidence/database-mode-2026-12-31/returned-1440.png)

[设计器](../../apps/frontend/src/components/database/ViewDesigner.tsx#L350)把草稿放在组件内。“查看数据”[改变显示模式](../../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L903)后，[工作台](../../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L375)将它移出渲染集合。普通跨标签保留逻辑覆盖不到这条同页路径。

**建议。** 以数据源、对象和标签标识绑定草稿与编辑历史。短期可让有改动的设计器继续挂载，切换到“已发布数据”时隐藏编辑器。明确区分已发布定义与本地修改。把删除操作移到更多菜单，避免与保存并排。验收覆盖同页往返、撤销、切库返回和结构刷新冲突，基线变化时必须提示比较。

### P1 · 历史快照下的旧 SQL 标签仍可读取实时数据

**已复现。** 先在 Database 建普通 SQL 页，转到 Model 查看同源旧快照，再回 Database。新建 SQL 入口消失，原页用快捷键仍发出读请求，模拟返回 18 行。历史说明和“返回最新模型”只出现在 Model。[历史态](../evidence/database-mode-2026-12-31/old-1440.png) · [返回 SQL 页](../evidence/database-mode-2026-12-31/old-query-1440.png)

[历史状态](../../apps/frontend/src/App.tsx#L1680)限制了[新建入口](../../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L185)，已有标签却仍[渲染查询页](../../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L688)。[执行代码](../../apps/frontend/src/components/query/QueryPage.tsx#L678)用连接 ID 请求实时数据，并把当前查看的结构快照 ID 记入结果引用。[原生命令](../../apps/desktop/src-tauri/src/commands/query.rs#L178)读取的是连接上的现有数据库。此处证据限于读取。

**建议。** 在工作区共享历史状态条，说明“快照只保存结构”。历史态保留草稿，暂停新查询，按钮、快捷键和其他入口共用同一判断。切回最新结构，复核连接后再由用户运行。旧结果显示执行时间，过期回包不得成为当前验证依据。

## 下一轮应处理的体验与工程问题

| 优先级 | 观察与依据 | 产品改动与验收 |
|---|---|---|
| P1 · 找回写入结果 | **源码核查。** SQL 写入中[允许确认关页](../../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L1013)，[提示](../../apps/frontend/src/i18n/messages/zh-CN.ts#L1483)要求查看审计。卸载时[仅取消读任务](../../apps/frontend/src/components/query/QueryPage.tsx#L398)。存在[本地审计接口](../../apps/frontend/src/platform/tauri-platform.ts#L725)及[记录失败通知](../../apps/frontend/src/App.tsx#L2937)，没有找到界面调用该列表 | 先在写入中阻止关闭，允许切到其他标签。再补按连接过滤的“最近写入”，从提示直达单次操作。普通查询历史无法代替它，缺少审计也不能说明写入失败 |
| P1 · 打开工作区与联网 | **模拟复现。** 恢复上次连接，关闭启动自动连接，侧栏展开，非离线，无点击。在 31.6 秒内先收到一次行数估算调用，再收到一次后台抓取调用。[恢复逻辑](../../apps/frontend/src/App.tsx#L1384)、[估算](../../apps/frontend/src/components/use-table-row-counts.ts#L30)、[定时器](../../apps/frontend/src/App.tsx#L1227)各自决策 | 分开表示“本地结构”“正在连接”“已联机”。将仅恢复本地设为明确选项，解释自动刷新的触发条件。选本地后跨两轮定时器应零网络请求。本次没有观测真实网络流量 |
| P1 · 查询结果占用 | **组件实验。** 同源连续新建、执行并关闭 30 个 SQL 页。最终打开 0 页，最近关闭 20 页，结果缓存保留 20 份并淘汰 10 份，但通过 30 个会话仍能取回全部结果。[缓存预算](../../apps/frontend/src/components/query/query-result-store.ts#L36)、[会话引用](../../apps/frontend/src/components/query/query-state.ts#L26)、[结果写入](../../apps/frontend/src/components/query/QueryPage.tsx#L721)、[关页记录](../../apps/frontend/src/components/database/database-workbench-store.ts#L365) | 让结果缓存统一拥有行数据，会话保存引用和草稿。优先释放退出最近关闭列表且未固定的结果，重开后提示重新运行。每源 32 MiB 只约束该缓存的估算值。需用大结果和原生堆快照复测 |
| P1 · 说明一致性 | **源码和测试。** [能力表](../../apps/frontend/src/platform/capabilities.ts#L25)仍描述 SQLite SQL 全只读及网络库逐标签切读写。实际[网络库按语句处理](../../apps/frontend/src/components/query/QueryPage.write-review.test.tsx#L76)，解锁后的 SQLite 有[受限单条结构语句确认](../../apps/frontend/src/App.navigation.test.tsx#L644)、[原生校验](../../apps/desktop/src-tauri/src/sqlite_source.rs#L104)和[独立行保存](../../apps/frontend/src/components/SqliteTableWorkspace.tsx#L482) | 设置、中英文文案和[能力文档](../CAPABILITIES.md#L49)按引擎分列查询、行保存、结构语句、批处理和导出。明确 SQLite 的待处理视图可选，避免承诺三种引擎一律强制 SQL 预览 |
| P1 · 首次查数 | **模拟复现。** 无连接时[中央只有说明](../evidence/database-mode-2026-12-31/start-960.png)。左侧点表预览，顶部[搜索同表](../evidence/database-mode-2026-12-31/search-960.png)回车跳 Model，[已有测试](../../apps/frontend/src/App.navigation.test.tsx#L153)明确此行为 | 空状态复用“添加连接”“打开 SQLite”入口。Database 回车默认预览数据，明示“在模型中定位”，保留“用于查询”。同名表显示库和 schema，历史或未联机时先提示 |

### 视觉设计取舍

保留现有系统字体、单色图标、表格和可调分隔线。把首屏空间优先分给查询目标与结果，减少重复状态。以下数字来自本次前端模拟，所有设计目标均为建议。

| 场景 | 观察 | 建议验收 |
|---|---|---|
| [960 × 640](../evidence/database-mode-2026-12-31/sql-960.png)，默认缩放 110% | 三行 SQL，左栏展开，18 行结果。中文深色和英文浅色首屏均只有 **2 行**完整可见。中文首行从约 y=564 开始，每行约 36 px | 连接与工具按钮排成一行，合并结果数量和耗时。保留只读文字及执行目标，至少露出 4 行。评审页概念稿可容纳 5 行，尚待原生实测 |
| [1440 × 920](../evidence/database-mode-2026-12-31/sql-1440.png)，中文浅色 | 可见 **6 行**，PROD 同屏出现 4 次。查询标题旁为 9 px 灰字 `#6B6B6B` 叠红底 `#B32632`，按相对亮度计算约 **1.22∶1** | 聚焦执行目标，写入确认仍重复核对库名与环境。修正[工具栏文字颜色](../../apps/frontend/src/styles/query.css#L24)对[环境徽标](../../apps/frontend/src/components/connection-environment-badge.css#L37)的覆盖。同红底配白字约 6.48∶1，明暗主题目标均至少 4.5∶1 |

## 架构决策与交付顺序

**保留现有 React 工作台、Tauri 命令和 Rust 查询引擎。先把写入结果和当前连接的含义讲清，再考虑重构。**

1. **高频读取。** [表格预览](../../apps/frontend/src/components/TableDataPreview.tsx#L216)按数据源、目标、快照、排序、筛选和页码等缓存。能用稳定键时优先使用游标。经平台调用进入[原生命令](../../apps/desktop/src-tauri/src/commands/query.rs#L170)，后端从本地存储重取连接配置并向真实数据库读行。结构快照只描述对象。表格浏览[不计入普通 SQL 历史](../../apps/desktop/src-tauri/src/commands/query.rs#L715)。因此用户所见的结构时间、查询执行时间和结果范围必须分别标记。
2. **高影响写入。** 表格持有未提交草稿，Rust [预览时校验目标](../../apps/desktop/src-tauri/src/network_table_edit.rs#L209)，[保存时按源互斥并重验](../../apps/desktop/src-tauri/src/network_table_edit.rs#L245)，数据库事务决定真实结果。成功时前端清理草稿并使当前表预览缓存失效。审计是本地辅助证据，行编辑只记[结构化摘要](../../apps/desktop/src-tauri/src/network_table_edit.rs#L108)。现有错误统一写成 Failed，且[审计落盘可能失败](../../apps/desktop/src-tauri/src/write_guard.rs#L491)。仅凭日志无法认定数据库未提交。
3. **选择。** 仅修改提示的成本低，仍允许误重试。推荐在现有命令增加结构化结果、在标签会话保留待核实状态，并为操作建立贯穿确认、执行和回查的标识。标识只用于关联，无法替代数据库幂等约束。暂缓引入跨库事务协调服务，避免增加部署负担。
4. **兼容和回退。** 第一批可独立交付“未知结果禁重发”与“查看数据保留草稿”，无需改用户业务库。新旧 IPC 并行时仅在执行前协商能力，收到不明确响应后禁止回退重发。旧审计缺少结论时标为待核实。若增设本地补充记录，采用可选关联表并验证旧版打开、升级中断、重启及回退，避免把新枚举直接写进旧版必读字段。记录缺失时仍保留核对路径。
5. **灰度。** 先在一次性测试库模拟回执丢失、冲突、连接变化、审计写失败，再让内部用户试用。出现一次未知状态原样重发、草稿静默丢失或历史结果误归因就停止扩大试用。关闭受影响写入或切回只读，继续保留草稿和核对能力。客户端回退无法撤销已提交的业务数据。

### 投入与复评

| 顺序 | 主责 | 交付与决策依据 |
|---|---|---|
| 第一批 | 桌面端与前端 | 两个 P0 分开交付，测试同时验证按钮状态、实际调用次数和恢复后的草稿。先在模拟层过关，再跑双引擎故障用例 |
| 第二批 | 工作台与设计 | 统一快照、联机和写入回查状态，修正生产标记与能力说明。复测最小窗口、搜索路径和会话回收 |
| 第三批 | 产品与 Code 团队 | 用一条订单字段变更演示核对和返回评审。与当前流程对照，决定是否继续投入反例检查和团队复核 |

**经营指标先建基线。** 在获同意的可用性测试和本地汇总中，分别记录首次打开 Database 到首次成功读数的用时及完成率，记录从具备表引用的代码评审发起、完成核对并返回原评审的比例，以及次周再次完成该路径的用户比例。按引擎和版本拆分，避免把单纯打开标签记作成功。只记录计数、耗时与状态类别，不采集 SQL、库表名、行值或项目路径。

**继续投入的条件。** 先用同一组开发者交叉完成“找到订单表”和“核对新增字段”任务。若返回评审完成率和重复使用未改善，先排查入口发现与样本可信度。若参与者把“样本无空值”当成全量验收通过，立即改写回执，再评估推广。没有复核需求或复用证据前不承诺收费方案。

## 验证记录

- **版本与环境。** 基于 `81b026b9bd8d7efe6ed2b01a8adec18203dd80e0`，在主干快照的隔离副本中加载完整 React App。使用 Node 24.24.0、Vite、无头 Chromium 和 Playwright，依照[桌面窗口配置](../../apps/desktop/src-tauri/tauri.conf.json#L17)检查 1440 × 920 与 960 × 640。使用仓库 [Commerce 合成结构](../../apps/frontend/src/test/schema-report-fixture.ts#L16)，补充普通视图、旧快照、虚构连接和模拟平台响应。PROD 是测试标签。图中 26 毫秒为设定值，不代表性能。
- **前端。** Vitest 以 `--maxWorkers=3` 运行 49 个相关测试文件，604 项通过。范围覆盖 Database、Query、表格编辑、连接、启动、导航、能力矩阵、搜索、历史、Code 核验和导出。默认并发曾有一项终端启动测试未在等待期内找到按钮，单跑与限制并发重跑通过。早期临时副本缺少配置和许可文本，补齐后以干净副本重测。另用临时组件用例循环 30 次新建 SQL、模拟返回一行、确认关页，按会话 ID 比对返回的查询 ID，结果见上文。该实验不计入 604 项。
- **Rust。** Rust 1.95.0 下 `cargo test --offline --locked -p query-engine --lib` 通过 78 项，`cargo test --offline --locked -p query-engine --test sqlite_query` 通过 3 项。后者使用临时 SQLite 文件，覆盖读取、限额、取消和超时。
- **边界。** 没有连接真实 PostgreSQL、MySQL 或用户数据库。未实测 macOS 或 Windows 原生 WebView、商店购买、真实故障恢复、团队使用率和付费转化。本次评估覆盖产品规划与回归条件，完整发版仍需独立验收。

<details>
<summary>复跑前端验证范围</summary>

在已安装依赖的仓库中，从项目根目录执行以下命令。测试范围不含临时会话实验和浏览器模拟。

```sh
cd apps/frontend
pnpm exec vitest run --maxWorkers=3 \
  src/components/Connection src/components/GlobalSearch.test.tsx \
  src/components/HistoryPanel.test.tsx src/components/SchemaTree \
  src/components/DatabaseSnapshotHeader.test.tsx src/App.startup.test.tsx \
  src/platform/tauri-platform.export.test.ts src/App.capabilities.test.tsx \
  src/components/database/ src/components/query/ src/App.navigation.test.tsx \
  src/components/TableDataPreview src/platform/capabilities.test.ts \
  src/components/code-graph/CodeDatabaseReview src/platform/database-server.test.ts
```

</details>
