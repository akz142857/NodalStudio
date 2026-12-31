# Database 工作台开发计划

基线 `81b026b9` · 分支 `review/database-mode` · [产品评估与复现证据](DATABASE_MODE_PRODUCT_REVIEW_2026-12-31.md)

## 目标与交付顺序

以“连接正确的库，查看真实数据，确认写入结果，带着证据返回评审”为主流程。先完成两个 P0 的独立实现和针对性回归，再分批交付 P1。每批保留现有只读保护、连接身份校验、查询取消、草稿与快捷键。以下为建议分工和验收要求，实际验证记录单列。

| 批次 | 范围和负责人 | 关键实现 | 必须验证的行为 |
| --- | --- | --- | --- |
| P0.1 | 提交未知 · Rust 与表格编辑 | 保留数据库原始结果类别，桌面层向前端传递结构化失败。区分已拒绝、回滚、可能部分写入及提交未知。未知结果冻结确认，保留草稿和只读核对入口。新前端兼容旧错误 | 注入提交回执丢失，连点、取消再开、切标签后同一确认只能调用一次。已知键只读核对，无法定位时人工复核。核实后重新预览。普通冲突仍可纠正 |
| P0.2 | 视图定义 · 工作台与设计 | 草稿和编辑历史随标签保存。区分已发布数据与未发布 SQL。基线或写入目标改变时拦截覆盖，隔离删除操作 | 编辑已有视图，往返数据、切页或切源再返回，正文与撤销仍在。重置需明确操作，刷新冲突与树菜单删除均验证 |
| P1.1 | 历史与实时 · App 与查询 | 历史结构时统一禁用查询执行、表预览及写入，保留草稿。工作区内明确提示，主动返回最新再执行 | 已有标签、命令与快捷键均不得发起实时读取。旧回包不冒充当前结果。返回最新不自动执行 SQL |
| P1.2 | 写入回查 · 桌面工作台 | 保护写入中的标签，按连接查看本机最近写入。展示时间、类型、状态和必要摘要。审计异常独立表达，避免暴露语句和行值 | 单关和批量关闭都不能中断写入。审计空态、失败、重试、切库旧响应、未知状态和本地展示边界均覆盖 |
| P1.3 | 恢复与联网 · App | 分开管理恢复本地结构、主动联机和历史浏览。关闭自动连接时等待显式操作，计数、后台刷新和已恢复表不得抢跑 | 恢复网络库后两个刷新周期无隐式网络读。联机失败保留结构可重试。切库时过期请求无效。SQLite 本地工作流继续可用 |
| P1.4 | 结果保留 · 工作台状态 | 清理关页持有的结果引用，避免绕过有界缓存。保留草稿、固定结果和最近关闭的恢复能力，结果被淘汰时明确提示 | 连续开查关 30 次，检查会话、缓存与最近关闭列表，覆盖批量关闭、重开、切源和清理。另做大结果原生堆测量 |
| P1.5 | 能力说明 · 产品与本地化 | 对齐设置、中文、英文、文档。按引擎说明 SQL、表编辑、结构变更、导出和 Web 限制 | 用能力表和界面测试核对 SQLite 受限 DDL、网络库审查流程、全局只读及版本权益 |
| P1.6 | 首查与搜索 · 导航 | 中心空状态直接添加连接、打开 SQLite。数据库模式命中表时默认预览，显式提供定位到模型及用于查询，标出同名表所属 schema | 折叠侧栏可进入连接流程。鼠标和回车一致，不覆盖脏页。模型、历史和仅本地状态不意外联机 |
| P1.7 | 视觉与交互 · 设计与查询 | 合并重复工具和数字、突出执行目标与锁态、提升生产标记可读性，保留确认时的环境核对及手动调高 | 110% 缩放，960 × 640 及 1440 × 920，中英文、浅深色。三行 SQL、侧栏展开时小窗至少 4 行完整数据，生产文字对比度至少 4.5∶1，关键操作可达 |

## 测试、交付和回退

- 开发阶段用定序响应和假时钟覆盖跨页、跨源、慢请求、重复确认。工作台组件测试同时检查用户可见状态和平台调用次数。Rust 单测校验错误分类和审计摘要。回归阶段执行受影响前端套件、类型检查、静态检查与构建，保存命令和结果。
- 在隔离的 PostgreSQL、MySQL 分别测试正常提交、冲突回滚和 COMMIT 回执丢失。用测试主键检查最终行数，核对日志和草稿，绝不对真实用户库做故障注入。浏览器模拟只证明前端行为，不能替代原生 WebView、真实连接与长会话内存验证。
- 兼容旧协议时禁止遇错自动重发。审计缺失不代表执行失败，关联标识不能代替业务幂等约束。保持本地审计格式兼容，不迁移用户业务库。结果、草稿和行值不进入新增遥测。
- 先内部试用。遇到一次未知结果重放、草稿静默丢失、历史数据误归因或非预期联机就暂停扩大试用。保留核对能力、收紧到只读，按批次撤回界面改动。客户端回退无法撤销已提交数据。
- 复评首次成功查数的时间、完成率、带摘要返回代码评审的比例与次周复用。用自愿参与的任务测试建立基线。跨库反例检查和团队付费验证另立实验，避免引入默认全表扫描或扩大数据传递范围。

## 本轮交付与验收记录

[打开 10 组界面对照](../evidence/database-mode-2026-12-31/implementation/index.html) · [提交核对](../evidence/database-mode-2026-12-31/implementation/unknown-1440.png) · [写入回查](../evidence/database-mode-2026-12-31/implementation/lookup-1440.png) · [视图草稿](../evidence/database-mode-2026-12-31/implementation/returned-1440.png) · [历史状态](../evidence/database-mode-2026-12-31/implementation/old-query-960.png)

| 优先级 | 实现落点 | 实际行为及边界 |
| --- | --- | --- |
| P0.1 | [命令及错误分类](../../apps/desktop/src-tauri/src/network_table_edit.rs) · [表格](../../apps/frontend/src/components/TableDataPreview.tsx) · [按键核对](../../apps/frontend/src/components/database/NetworkSaveReviewStatements.tsx) | 取消原确认，冻结并隐藏草稿覆盖层，清空已隐藏的选中行。可查看本次 SQL、按键只读查询、刷新后明确选择恢复或清空草稿。部分成功时用户需手工移除已写入项。旧宿主无法确认结果时也进入核对。这个机制不提供跨进程幂等保证。 |
| P0.2 | [编辑会话](../../apps/frontend/src/components/database/view-edit-session.ts) · [设计器](../../apps/frontend/src/components/database/ViewDesigner.tsx) · [对象树](../../apps/frontend/src/components/SchemaTree.tsx) | 已发布数据和本地修改有独立标识。草稿、选区和撤销栈随标签保留，定义冲突可只读比较。脏视图的删除在菜单和确认时均受保护。编辑历史保存在内存中，退出后不会重建。 |
| P1.1 | [工作区](../../apps/frontend/src/App.tsx) · [查询页](../../apps/frontend/src/components/query/QueryPage.tsx) | 显示结构采集时间，暂停已有标签与快捷键，允许继续编辑。尝试取消在途读取并丢弃过期响应，已发出的写入等待回执。旧结果标明执行时间，返回最新时不会自动运行 SQL。 |
| P1.2 | [工作台](../../apps/frontend/src/components/database/DatabaseWorkbench.tsx) · [最近写入](../../apps/frontend/src/components/database/WriteAuditDialog.tsx) | 后台写入阻止单关和批量关闭。按连接查看本机最近 500 条。SQL 和网络表格异常可按操作编号查找，不按时间猜测。记录缺失时仍需核实真实数据。日志列表不渲染原始 SQL、行值或原始错误。 |
| P1.3 | [启动恢复测试](../../apps/frontend/src/App.startup.test.tsx) · [设置](../../apps/frontend/src/components/SettingsPage.tsx) | 复用启动自动连接开关。关闭时恢复网络库本地结构，等待主动联机，联机失败可以重试。离线模式保留本地浏览。两轮定时器和 61.6 秒浏览器空闲检查均未触发估算或自动采集，主动操作后才发生采集与估算。 |
| P1.4 | [查询会话](../../apps/frontend/src/components/query/query-state.ts) · [结果缓存](../../apps/frontend/src/components/query/query-result-store.ts) | 会话保存结果引用。30 次开查关后，已关闭会话持有 0 份完整结果，缓存保留 20 份，最近关闭保留 20 页。批量结果部分回收时维持原编号。写入返回值被回收时引导只读核对。 |
| P1.5 | [能力矩阵](../../apps/frontend/src/platform/capabilities.ts) · [能力说明](../CAPABILITIES.md) | 同步桌面、网页、商店版和不同引擎的读写与导出边界，更新设置、中文、英文、README 和网站。 |
| P1.6 | [全局搜索](../../apps/frontend/src/components/GlobalSearch.tsx) · [入口集成测试](../../apps/frontend/src/App.database.test.tsx) | 侧栏折叠时可以从中央添加数据库或预选 SQLite。展示 schema 和表名。可联机的 Database 工作区里，点击或回车预览选中的表，可另选定位到模型或用于查询。 |
| P1.7 | [查询布局](../../apps/frontend/src/components/query/query-workspace.css) · [小窗](../evidence/database-mode-2026-12-31/implementation/result-zh-960.png) · [大窗](../evidence/database-mode-2026-12-31/implementation/result-zh-1440.png) | 三行 SQL、110% 缩放、侧栏展开。960 × 640 首屏完整数据行从 2 增至 5，1440 × 920 从 6 增至 10。中文深色和英文浅色测小窗，中文浅色和英文深色测大窗。查询时保留连接和执行目标上的 PROD，白字配 #B32632，约 6.48∶1。 |

### 第一阶段验证范围和复测办法

- 前端用 Node 24 在相同基线的隔离副本运行，交付前逐个对照文件。最终 Vitest 使用两个并发进程，61 个文件共 788 项全部通过，覆盖工作台、SQL、表格、连接、导航、Schema、能力、历史、导出和代码核验。针对全应用测试中按需加载的 Terminal 和 Code，将等待控件出现的上限设为 5 秒，保留原断言。测试平台没有原生 Canvas，图形布局另用 Chromium 检查。
- Rust 离线锁定依赖。桌面网络编辑单测 8 项、查询引擎单测 78 项通过，另有 5 项 Docker 隔离实库测试通过。只使用绑定回环地址的临时容器，未操作个人连接。PostgreSQL 17 用延迟约束触发器使提交比客户端截止时间晚，MySQL 8.4 用二进制日志组提交延迟，在观察到 COMMIT 后推进测试时钟。两者都验证了客户端返回结果未知且独立连接能看见已提交的记录。生产超时没有调整。
- 浏览器使用仓库 Commerce 合成结构和模拟平台。独立进行 40 次新建、运行并关闭 SQL 标签的实验，每次返回 100 行，每行含 9,216 个 ASCII 字符。每 5 轮主动触发垃圾回收并记录 JS 堆。第 20、30、40 轮分别为 50.9、50.4、52.3 MiB，三次缓存均为 18 份，估算 33,283,872 字节。缓存估算上限为每个数据源 32 MiB。编辑器、运行时及仍被使用的结果可额外占用内存。
- 通过 TypeScript 项目检查、变更文件 ESLint、全量前端 CSS Stylelint、网站脚本语法检查、Rust 变更格式检查及 Vite 生产构建。构建仍提示 IIFE 导出名、文档组件的 CSS 高亮伪元素和部分分包超过 500 kB。

从仓库根目录复跑前端相关用例和生产构建。测试选择项与本轮相同。

```sh
(
  set -e
  cd apps/frontend
  node_modules/.bin/vitest run --maxWorkers=2 \
    src/App.changes.test.tsx src/App.database.test.tsx src/App.discovery.test.tsx \
    src/App.startup.test.tsx src/App.navigation.test.tsx src/App.capabilities.test.tsx \
    src/components/SqlEditor src/components/SchemaSearch src/platform/schema-search \
    src/components/SchemaCanvas.test.tsx src/components/CapabilitiesMatrix.test.tsx \
    src/components/SettingsPage.test.tsx src/platform/tauri-platform.table-save.test.ts \
    src/components/NetworkTable src/components/SqliteTable src/components/network-table \
    src/platform/network-table src/i18n/ src/components/Connection src/components/GlobalSearch.test.tsx \
    src/components/HistoryPanel.test.tsx src/components/SchemaTree src/components/DatabaseSnapshotHeader.test.tsx \
    src/platform/tauri-platform.export.test.ts src/components/database/ src/components/query/ \
    src/components/TableDataPreview src/platform/capabilities.test.ts \
    src/components/code-graph/CodeDatabaseReview src/platform/database-server.test.ts
  node_modules/.bin/tsc -b --pretty false && node_modules/.bin/vite build
)
```

在仓库根目录运行以下 Rust 检查。最后一条仅用于已经按测试文件说明配置好的全新、可丢弃数据库。环境变量 NODAL_PG_WRITE_TEST_URL 和 NODAL_MYSQL_WRITE_TEST_URL 均应指向各自的 nodalstudio_test。MySQL 使用 127.0.0.1、开启二进制日志，并以 --binlog-group-commit-sync-delay=1000000 和 --sync-binlog=1 启动。

```sh
cargo test -p nodalstudio-desktop --offline --locked --lib network_table_edit::
cargo test -p query-engine --offline --locked --lib
cargo test -p query-engine --offline --locked --test network_writes --test mysql_commit_ack -- --ignored
```

### 原生桌面验收与发布范围

第二阶段使用 macOS Tauri 测试宿主、系统 WKWebView、生产前端资源和临时数据库。完成 SQLite 长会话，以及 PostgreSQL、MySQL 的桌面操作、独立数据库回查与本地审计对照。PostgreSQL 另有一次真实的延迟提交，验证结果未知时保留草稿、拦截重试及重新上锁后的只读核对。两个网络库都覆盖视图定义与已发布数据往返。见 [原生验收、反例、证明与性能复测](DATABASE_NATIVE_ACCEPTANCE.md)。

本轮没有发布安装包、修改用户业务库或增加产品埋点。签名安装包、商店构建、Windows WebView2、系统文件选择器和长期真实业务负载仍需单独验收。
