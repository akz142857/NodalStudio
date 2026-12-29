# Nodal Studio 深度代码评审

**2026-12-29 · main · v1.9.14 · `088bc055d7cb8b82d2c167b57bd31e100d93ae14`**

本次共记录 **18 项问题，7 项 P1、11 项 P2**。其中 9 项用隔离夹具复现了关键行为，9 项来自静态调用链。相对本地更新前的 `main`，新增 9 项，已有 9 项。现有自动化套件通过，仍有用例没有覆盖的跨步骤错误。

**建议优先处理 R01、R02、R03。** 前两项会影响用户最终确认的数据库目标或并发校验条件，第三项已经在临时文件系统上复现了误删。若只安排本轮新增问题的修复，先处理 R03、R05 和 R07。

| 影响 | 本轮新增 | 既有问题 |
| --- | --- | --- |
| P1 · 数据损失、错误写入、误报提交结果或中断已有连接 | R03 复制清理误删、R05 重置中断、R07 同组隧道断开 | R01 草稿换目标、R02 乐观锁原值漂移、R04 显式提交误报回滚、R06 草稿丢失 |
| P2 · 条件较窄的竞态、错误分析结果、同步或交互异常 | R09 工作树选错、R10 共享索引混入本地改动、R11 调用方向、R12 跨页全选、R13 隐藏文件、R14 隧道状态倒退 | R08 Windows 并发保存、R15 个人布局、R16 远端删除失效、R17 语义冲突循环、R18 备份大小限制 |

## 评审基线与证据

- 原分支为 `feat/macos-terminal-focus-protocol`，远端跟踪分支已删除。用户未指定目标，按远端 HEAD 选择 `main`。抓取后仅快进，`HEAD`、`origin/main` 与 `v1.9.14` 一致。切换前及同步后均无暂存、未暂存或未跟踪的项目文件。
- 以当前项目为对象，按高影响路径抽查。用 `v1.9.10`（`21ebd5bc`）到 `v1.9.14` 的 36 个提交、113 个变更文件判断问题归属。**新增**指在这段区间引入，并不等同于最后一个版本单独引入。
- 主评审与 3 个子 Agent 分工检查文件与编辑、数据库读写、索引与 Agent、云同步与备份，另复核终端和 Ops。核对了 [项目约定](../CLAUDE.md)、[Docs 说明](releases/v1.9.12-release-notes.md)、[跨层索引说明](releases/v1.9.13-release-notes.md) 和 [文件打开说明](releases/v1.9.14-release-notes.md)。
- **复现**标注实际运行到的边界。组件测试拦截平台请求，Rust 夹具使用临时目录或内存 SQLite。**静态**列出必要时序或平台条件，未观察到实际生产损失。行号均指本次评审版本。

## P1 · 优先修复

### R01　更换连接主机后，旧草稿可进入新主机的写入预览

**既有 · 组件复现 · PostgreSQL / MySQL**

在可写连接 A 的 `public.orders` 暂存新增行 `for-A`。编辑同一连接，保留显示名、数据库名和表结构，改到主机 B 并验证刷新，再点预览。两个版本的组件测试都观察到 `host=b.invalid` 与 `note=for-A` 出现在同一请求中。用户仍需确认保存，测试没有执行真实写入。

- **原因**　编辑连接保留来源 ID，工作台的 React key 只有来源、模式和表名。草稿未保存初次编辑时的连接指纹，直到预览才读取 B 的主机和更新时间。后端匹配的是 B 的有效指纹。确认框展示连接名、表和方言，两个同名目标难以辨认。
- **证据**　[`ConnectionPanel.tsx:385–400`](../apps/frontend/src/components/ConnectionPanel.tsx#L385-L400)、[`src-tauri/src/lib.rs:1554–1571`](../apps/desktop/src-tauri/src/lib.rs#L1554-L1571)、[`database/DatabaseWorkbench.tsx:314–335`](../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L314-L335)、[`database/DatabaseWorkbench.tsx:823–840`](../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L823-L840)、[`TableDataPreview.tsx:664–700`](../apps/frontend/src/components/TableDataPreview.tsx#L664-L700)、[`network_table_edit.rs:209–216`](../apps/desktop/src-tauri/src/network_table_edit.rs#L209-L216)、[`network_table_edit.rs:250–253`](../apps/desktop/src-tauri/src/network_table_edit.rs#L250-L253)、[`database/NetworkTableEditDialog.tsx:65–77`](../apps/frontend/src/components/database/NetworkTableEditDialog.tsx#L65-L77)。
- **修复与回归**　第一次暂存时冻结连接指纹，配置改变后保留草稿但阻止跨目标预览，明确让用户决定如何处理。确认框展示主机、端口和数据库。用同 ID、不同主机覆盖新增、修改、撤销丢弃和迟到请求，断言旧内容不会进入 B 的预览与保存。

### R02　加载完整行改写已编辑列的乐观锁原值

**既有 · 组件复现 · PostgreSQL / MySQL**

同一行的 `note` 被截断，`status=v1` 完整可见。先把状态改为 `local`，其他客户端将数据库状态改成 `v2`，再为长文点击“加载完整值”。实际预览收到 `value=local, originalValue=v2`。原值应保持 `v1`。若随后确认且状态仍为 `v2`，更新条件可命中，覆盖外部修改。

- **原因**　完整行回包覆盖草稿的整份 `fullCells`。转换器优先读取它，后端把传入值写入乐观锁谓词。普通刷新保持原值的测试未覆盖“先改另一列，再加载完整行”。
- **证据**　[`TableDataPreview.tsx:624–655`](../apps/frontend/src/components/TableDataPreview.tsx#L624-L655)、[`TableDataPreview.tsx:795–814`](../apps/frontend/src/components/TableDataPreview.tsx#L795-L814)、[`database/network-table-draft.ts:366–375`](../apps/frontend/src/components/database/network-table-draft.ts#L366-L375)、[`query-engine/src/table_mutations.rs:586–599`](../crates/query-engine/src/table_mutations.rs#L586-L599)、[`TableDataPreview.edit.test.tsx:421–521`](../apps/frontend/src/components/TableDataPreview.edit.test.tsx#L421-L521)。
- **修复与回归**　仅补齐首次读取时已截断的单元格，冻结已完整的原值。如整行版本已改变，提示冲突。测试断言预览仍传 `v1`，两种数据库的并发更新均命中零行并回滚整批，草稿保留。

### R03　Docs 复制目录失败，会删除其他写入者刚创建的文件

**新增 · macOS 临时目录复现 · v1.9.12**

在临时目录准备 500 个普通文件及一个复制器不支持的符号链接。执行“制作副本”，第二个写入者在新目录出现后创建并读回 `other-writer.md`。复制返回 `invalid`，源目录仍在，独立文件及副本目录均已消失。失败清理本应只撤销本次复制创建的内容。

- **原因**　递归写入直接使用最终目录名。子项失败向上传播后，外层以目录名调用 `remove_dir_all`，没有区分文件归属，也没有经过废纸篓。
- **证据**　[`docs/session.ts:688–700`](../apps/frontend/src/components/docs/session.ts#L688-L700)、[`docs/mod.rs:629–637`](../apps/desktop/src-tauri/src/docs/mod.rs#L629-L637)、[`docs/files.rs:198–228`](../apps/desktop/src-tauri/src/docs/files.rs#L198-L228)、[`docs/files.rs:250–256`](../apps/desktop/src-tauri/src/docs/files.rs#L250-L256)、[`docs/files.rs:281–313`](../apps/desktop/src-tauri/src/docs/files.rs#L281-L313)。
- **修复与回归**　先在同一文件系统的私有暂存目录复制，完成后无覆盖地发布，清理前核验暂存目录身份。用同步屏障安排并行创建文件和同名目录替换两种时序，断言外部内容和源目录均存留，失败时无半成品暴露。

### R04　显式 COMMIT 等待应答时取消，可能把已提交事务显示为已回滚

**既有 · 静态 · PostgreSQL 受控写 SQL**

在一个批次手写 `BEGIN → INSERT → COMMIT`。若服务端已提交、客户端尚未读完最后一条语句的应答，此时用户取消或批次超时，客户端可能显示已回滚。用户按此提示重试可能重复写入。此情形应提示提交结果未知、先核验数据。

- **原因**　显式事务不走自动包装分支。`explicit_tx_active` 和“已有提交”标志在读完语句后才更新。外层取消后忽略取消请求的结果，仍据旧标志附加回滚成功信息。超时审计可能记为 `RolledBack`，主动取消审计为 `Cancelled`，两者的用户提示都可能带错误的回滚结论。
- **证据**　[`query-engine/src/sql_risk.rs:427–438`](../crates/query-engine/src/sql_risk.rs#L427-L438)、[`query-engine/src/write_sql.rs:659–671`](../crates/query-engine/src/write_sql.rs#L659-L671)、[`query-engine/src/write_sql.rs:710–722`](../crates/query-engine/src/write_sql.rs#L710-L722)、[`query-engine/src/write_sql.rs:765–775`](../crates/query-engine/src/write_sql.rs#L765-L775)、[`query-engine/src/write_sql.rs:824–841`](../crates/query-engine/src/write_sql.rs#L824-L841)、[`commands/query.rs:602–619`](../apps/desktop/src-tauri/src/commands/query.rs#L602-L619)。
- **修复与回归**　显式提交也引入“提交中”状态，参考 [`query-engine/src/write_sql.rs:789–805`](../crates/query-engine/src/write_sql.rs#L789-L805) 的 `OutcomeUnknown`。模拟服务器提交后延迟应答，覆盖取消、超时和断连，界面与审计均不可断言已回滚。另测确实回滚的路径。

### R05　恢复出厂设置时，MCP 凭据删除失败会中断后续复位

**新增 · 静态 · 曾配置外部 MCP 的桌面端**

确认恢复出厂设置后，本地库已提交删除。若系统凭据库此时删除某个 MCP 令牌失败或超时，命令提前返回错误。后续本地适配和语义缓存清理、全局只读锁重置及前端刷新可能跳过。再次重置时，原配置 ID 已随主库清空，无法按原列表重试。

- **原因**　凭据清理会遍历全部 ID 并返回首个错误，调用者在不可逆提交之后使用 `await?`。已有测试验证了遍历继续，未验证后续复位步骤执行。
- **证据**　[`commands/storage.rs:410–461`](../apps/desktop/src-tauri/src/commands/storage.rs#L410-L461)、[`commands/agent_orchestrator_mcp.rs:1480–1485`](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L1480-L1485)、[`snapshot-store/src/lib.rs:1399–1419`](../crates/snapshot-store/src/lib.rs#L1399-L1419)、[`commands/external_mcp.rs:1117–1131`](../apps/desktop/src-tauri/src/commands/external_mcp.rs#L1117-L1131)、[`commands/external_mcp.rs:5022–5058`](../apps/desktop/src-tauri/src/commands/external_mcp.rs#L5022-L5058)、[`SettingsPage.tsx:1322`](../apps/frontend/src/components/SettingsPage.tsx#L1322)、[`App.tsx:4158–4189`](../apps/frontend/src/App.tsx#L4158-L4189)。
- **修复与回归**　提交后无条件执行所有独立复位步骤，汇总失败项并明确告知已删除和待清理内容。单独保留可重试的配置 ID，不保存令牌。注入一项令牌删除失败，断言缓存清空、只读锁恢复、UI 刷新且二次清理可成功。

### R06　切换数据源或查看历史后，未保存的表格草稿消失

**既有 · 网络表组件复现，SQLite 静态核对**

给 A 的表暂存一行，确认标签显示未保存。分别执行 A → B → A、最新快照 → 历史 → 最新。两种场景返回后均观察到 `dirty=false` 且待写入计数消失，未出现丢弃确认。普通标签切换有保留机制，跨来源和历史预览会卸载组件。

- **原因**　工作台只渲染当前来源的标签。历史模式过滤掉实时编辑器，行草稿随组件销毁。持久的标签状态只有脏标记，重新挂载后被空编辑器覆盖。SQLite 批次也由组件本地持有。
- **证据**　[`App.tsx:757–758`](../apps/frontend/src/App.tsx#L757-L758)、[`App.tsx:1688–1716`](../apps/frontend/src/App.tsx#L1688-L1716)、[`database/DatabaseWorkbench.tsx:147–149`](../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L147-L149)、[`database/DatabaseWorkbench.tsx:337–354`](../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L337-L354)、[`database/DatabaseWorkbench.tsx:796–841`](../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L796-L841)、[`TableDataPreview.tsx:187–191`](../apps/frontend/src/components/TableDataPreview.tsx#L187-L191)、[`SqliteTableWorkspace.tsx:125–139`](../apps/frontend/src/components/SqliteTableWorkspace.tsx#L125-L139)。
- **修复与回归**　将草稿按连接指纹、表和编辑代次在内存中隔离，或在会卸载编辑器的操作前提供可取消的确认。避免将行值写入本地持久化。覆盖历史、比较、切源及普通标签切换，断言返回后值和原始版本不变，且不会跨目标复用。

### R07　停止单条 SSH 转发会切断同批启动的其他长连接

**新增 · 静态 · v1.9.11**

在 SSH 侧栏同批选中 A、B 两条规则并启动，让 B 承载持续会话，再从监听端口窗口停 A。两条规则共用一个 SSH 子进程，停止 A 会取消整个运行实例并结束子进程，随后才为 B 重连。即使重连成功，B 的已有 TCP 流也无法保留，与[单条停止的发布承诺](releases/v1.9.11-release-notes.md)冲突。独立启动的其他进程不受这个机制影响。

- **证据**　[`terminal/ops/OpsSshSidebar.tsx:679–683`](../apps/frontend/src/components/terminal/ops/OpsSshSidebar.tsx#L679-L683)、[`ops/tunnel.rs:487–498`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L487-L498)、[`ops/tunnel.rs:757–768`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L757-L768)、[`ops/tunnel.rs:295–325`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L295-L325)、[`ops/tunnel.rs:949–952`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L949-L952)、[`ops/tunnel.rs:1070–1079`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1070-L1079)。
- **修复与回归**　让每条可单独停止的规则独立持有进程，或用能移除单条转发的管理接口。扩展 [`ops/tunnel.rs:1415–1459`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1415-L1459)，用同批规则和持续数据流断言 A 停止后 B 的原连接不中断、会话 ID 不变、无需重新认证。

## P2 · 并发、分析与交互

### R08　Windows 保存时，最后一次校验与文件替换之间仍有覆盖窗口

**既有 · 静态 · Windows 未实测**

Code 或 Docs 打开文件版本 v1。写入者 A 通过保存前的版本和权限校验后，B 写入 v2 并关闭文件，随后 A 执行替换。Windows 所用分支忽略预期版本与写入版本，直接重命名。若替换成功，A 会报告保存成功，B 的内容没有保留副本。需要精确命中该时间窗口。

- **证据**　[`code_view/edit.rs:40–57`](../apps/desktop/src-tauri/src/code_view/edit.rs#L40-L57)、[`docs/files.rs:91–101`](../apps/desktop/src-tauri/src/docs/files.rs#L91-L101)、[`text_file.rs:217–226`](../apps/desktop/src-tauri/src/text_file.rs#L217-L226)、[`text_file.rs:149–158`](../apps/desktop/src-tauri/src/text_file.rs#L149-L158)。对照 [`text_file.rs:130–146`](../apps/desktop/src-tauri/src/text_file.rs#L130-L146)，Linux 和 macOS 会校验交换出的旧文件。
- **修复与回归**　Windows 使用可保留旧版本的替换方式并核验内容，冲突时回滚或保留恢复副本。在最后一次校验后暂停 A，等待 B 写完再继续，断言 A 不报告无冲突成功且 B 的内容可恢复。

### R09　切换 Git 工作树后，跨层影响仍可能分析原项目目录

**新增 · 静态 · 已登记的本地项目**

A 和 B 是同仓库的两个工作树，A 干净，只有 B 新增了引用 `orders` 的未提交文件。从已登记的 A 切换到 B，在本地变更页展开或刷新跨层影响。B 生成了新会话 ID，却沿用 A 的保存项目 ID。面板优先把保存 ID 传给影响分析和覆盖统计，后端先查项目目录表，命中后直接返回 A 的根目录。结果可能漏报 B 的变更。

- **证据**　[`code_view/review.rs:3092–3115`](../apps/desktop/src-tauri/src/code_view/review.rs#L3092-L3115)、[`code_view/review.rs:1043–1044`](../apps/desktop/src-tauri/src/code_view/review.rs#L1043-L1044)、[`code_view/review.rs:1201–1204`](../apps/desktop/src-tauri/src/code_view/review.rs#L1201-L1204)、[`code-view/CodeReviewWorkspace.tsx:4777–4782`](../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx#L4777-L4782)、[`code-graph/CodeReviewCrossLayerImpact.tsx:74–86`](../apps/frontend/src/components/code-graph/CodeReviewCrossLayerImpact.tsx#L74-L86)、[`commands/code_graph.rs:101–116`](../apps/desktop/src-tauri/src/commands/code_graph.rs#L101-L116)、[`code_view/review.rs:257–299`](../apps/desktop/src-tauri/src/code_view/review.rs#L257-L299)。
- **修复与回归**　评审界面传当前 `project.id`，将会话 ID 纳入请求和缓存键，保留外部 MCP 对已授权项目的绑定。通过真实目录解析层做 A → B → A 切换，断言两类请求的目录、脏文件数和影响表均跟随当前工作树。

### R10　导入 SCIP 或补建表引用时，工作区改动可能进入共享基础索引

**新增 · 静态 · Git 仓库与数据库快照绑定**

使用干净提交生成的 SCIP 索引，在导入前额外创建引用 `orders` 的未跟踪 SQL 文件。带数据源和快照导入，再移走该文件并查询同一张表。预期干净工作树不含临时路径。实际导入会从磁盘扫描并持久化引用，干净工作树返回空的变更覆盖层，基础引用仍可被查询。同一提交的另一工作树也可能看到该路径。

- **原因**　Git 基础图共享仓库和提交身份。普通索引从提交对象读取，SCIP 的补充扫描却读工作目录。切换数据库快照后的即时扫描也把工作目录结果写入不含工作树身份的内存缓存。此问题独立于 R09，传对目录后仍可发生。
- **证据**　[`code-graph/CodeBlastRadiusSection.tsx:239–253`](../apps/frontend/src/components/code-graph/CodeBlastRadiusSection.tsx#L239-L253)、[`local_code_graph.rs:587–607`](../apps/desktop/src-tauri/src/local_code_graph.rs#L587-L607)、[`local_code_graph.rs:632–650`](../apps/desktop/src-tauri/src/local_code_graph.rs#L632-L650)、[`local_code_graph.rs:863–896`](../apps/desktop/src-tauri/src/local_code_graph.rs#L863-L896)、[`local_code_graph.rs:972–995`](../apps/desktop/src-tauri/src/local_code_graph.rs#L972-L995)、[`local_code_graph/overlay.rs:205–210`](../apps/desktop/src-tauri/src/local_code_graph/overlay.rs#L205-L210)、[`local_code_graph/overlay.rs:648–684`](../apps/desktop/src-tauri/src/local_code_graph/overlay.rs#L648-L684)、[`local_code_graph/query.rs:290–303`](../apps/desktop/src-tauri/src/local_code_graph/query.rs#L290-L303)。
- **修复与回归**　复用 [`local_code_graph/overlay.rs:575–581`](../apps/desktop/src-tauri/src/local_code_graph/overlay.rs#L575-L581) 的提交树读取逻辑，工作区变化只进入各自覆盖层。验证带源导入、撤销临时文件、切换数据库快照、进程重启和同提交双工作树，断言基础索引不含临时路径。

### R11　跨层影响将下游被调用函数统计成上游调用者

**新增 · 组件复现**

构造调用链 `A → B → C`，仅修改 B。给评审组件输入两条带方向的调用边、深度为 0 的 B 和深度为 1 的 A、C。界面显示 `Upstream callers (2)`，同时列出 A 和 C。正确结果只有 A。下游 C 仍可贡献受影响的表。

- **证据**　后端同时展开正向和反向调用，见 [`local_code_graph/query.rs:1069–1088`](../apps/desktop/src-tauri/src/local_code_graph/query.rs#L1069-L1088)、[`local_code_graph/query.rs:1115–1128`](../apps/desktop/src-tauri/src/local_code_graph/query.rs#L1115-L1128)。前端按节点种类、路径和深度筛选，见 [`code-graph/CodeReviewCrossLayerImpact.tsx:112–120`](../apps/frontend/src/components/code-graph/CodeReviewCrossLayerImpact.tsx#L112-L120)、[`code-graph/CodeReviewCrossLayerImpact.tsx:205–213`](../apps/frontend/src/components/code-graph/CodeReviewCrossLayerImpact.tsx#L205-L213)。[`code-graph/CodeBlastRadiusSection.test.tsx:759–819`](../apps/frontend/src/components/code-graph/CodeBlastRadiusSection.test.tsx#L759-L819) 只排除深度 0。
- **修复与回归**　沿调用边从起点反向遍历或显式标记方向。断言上游数为 1、列表仅 A、C 访问的表仍展示，另测循环调用去重。

### R12　Docs 全选和区间选择受当前 128 行分页限制

**新增 · 全选组件复现，跨页 Shift 静态核对**

目录有 150 个同级文件。模拟原生接口返回总数 150、首批 128 行，从首行执行 Cmd/Ctrl+A，实际 `selectAll.paths.length=128`。复制或剪切会遗漏末尾 22 项。区间选择也只遍历当前页，滚出起始页后无法收集完整范围。

- **证据**　[`docs/tree.rs:8`](../apps/desktop/src-tauri/src/docs/tree.rs#L8)、[`docs/tree.rs:33–45`](../apps/desktop/src-tauri/src/docs/tree.rs#L33-L45)、[`docs/Tree.tsx:235–244`](../apps/frontend/src/components/docs/Tree.tsx#L235-L244)、[`docs/Tree.tsx:351–354`](../apps/frontend/src/components/docs/Tree.tsx#L351-L354)、[`docs/DocsWorkspace.tsx:1002–1017`](../apps/frontend/src/components/docs/DocsWorkspace.tsx#L1002-L1017)。[`docs/Tree.test.tsx:311–373`](../apps/frontend/src/components/docs/Tree.test.tsx#L311-L373) 使用 3 个条目。
- **修复与回归**　按相同根目录、版本、排序和展开状态解析全选或范围，保持虚拟渲染。测首屏、中间页、跨页 Shift 及选择期间目录变化，要求 150 个路径不重不漏，版本变化时重新确认。

### R13　Docs 打开“显示隐藏文件”仍无法列出点前缀文件

**新增 · macOS 临时目录复现**

临时目录含 `visible.md`、`.hidden.md` 和 `.notes/`。调用真实目录枚举函数，开关为 false 和 true 时均只返回 `visible.md`。打开开关会放行第一道过滤，随后公共路径校验仍以 `hidden=false` 拒绝。即使只修枚举，前端打开标签时也会拒绝这些路径。

- **证据**　[`docs/files.rs:453–462`](../apps/desktop/src-tauri/src/docs/files.rs#L453-L462)、[`docs/files.rs:23–25`](../apps/desktop/src-tauri/src/docs/files.rs#L23-L25)、[`code_view/files.rs:612–614`](../apps/desktop/src-tauri/src/code_view/files.rs#L612-L614)、[`code_view/files.rs:625–646`](../apps/desktop/src-tauri/src/code_view/files.rs#L625-L646)、[`docs/session.ts:55–60`](../apps/frontend/src/components/docs/session.ts#L55-L60)、[`docs/session.ts:398–400`](../apps/frontend/src/components/docs/session.ts#L398-L400)。
- **修复与回归**　为 Docs 统一枚举、展开、打开及恢复标签的路径规则，保留对特殊路径、内部临时文件和 `.git` 的限制。测开关前后文件和子目录的可见性，并实际打开嵌套文档。

### R14　停止转发的迟到回复能覆盖更新的隧道状态

**新增 · 静态 · 与 R07 的连接中断分属两个问题**

A、B 共用一个转发进程，独立的 C 正在连接。停 A 后，后端在准备重连 B 之前复制了整台主机的初始状态。等待期间 C 推送“已连接”，前端先接收事件，随后又用较早的命令回复覆盖整台主机，C 可倒退为“连接中”，直到下次事件才修正。

- **证据**　[`ops/tunnel.rs:771–816`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L771-L816)、[`ops/tunnel.rs:1003`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1003)、[`ops/tunnel.rs:1076–1079`](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1076-L1079)、[`terminal/ops/OpsSidebarRegion.tsx:127–130`](../apps/frontend/src/components/terminal/ops/OpsSidebarRegion.tsx#L127-L130)、[`terminal/TerminalWorkspace.tsx:1041–1048`](../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L1041-L1048)、[`terminal/ops/ops-store.ts:157–161`](../apps/frontend/src/components/terminal/ops/ops-store.ts#L157-L161)。
- **修复与回归**　给事件和回复共用单调递增的主机版本，或复用 [`terminal/ops/ops-store.ts:225–230`](../apps/frontend/src/components/terminal/ops/ops-store.ts#L225-L230) 的状态检查。测试先派发已连接事件，再返回旧的连接中快照，断言状态、活动规则和探测信息不倒退。

## P2 · 团队云同步与备份

R15–R17 只针对启用团队云同步的使用路径。设置入口要求非 Mac App Store 版本且构建时 `VITE_ENABLE_TEAM_CLOUD_SYNC=true`，还需配置来源、启用同步并退出完全离线模式。见 [`SettingsPage.tsx:215–216`](../apps/frontend/src/components/SettingsPage.tsx#L215-L216)、[`SettingsPage.tsx:1057–1064`](../apps/frontend/src/components/SettingsPage.tsx#L1057-L1064)、[`src-tauri/src/lib.rs:1959–1974`](../apps/desktop/src-tauri/src/lib.rs#L1959-L1974)。这些结论不适用于本地连接文件夹同步。

### R15　个人布局关闭时，默认画布坐标和固定状态仍进入上传包

**既有 · 内存 SQLite 和实际组包函数复现**

启用团队同步后保留布局默认值，即共享开启、个人关闭。保存默认画布位置 `(37,81)` 并固定节点。实测待发送的 `layout.positions` 包含这两个坐标和 `pinned=true`，仅视口被清除。共享与个人两项全关时 `layout=null`。设置页明确承诺未经开启不包含个人坐标，布局文档把固定状态列为个人属性。

- **证据**　[`i18n/messages/zh-CN.ts:864–867`](../apps/frontend/src/i18n/messages/zh-CN.ts#L864-L867)、[`docs/DIAGRAM_LAYOUT.md:23`](../docs/DIAGRAM_LAYOUT.md#L23)、[`settings-model/src/lib.rs:730–731`](../crates/settings-model/src/lib.rs#L730-L731)、[`commands/semantics.rs:201–225`](../apps/desktop/src-tauri/src/commands/semantics.rs#L201-L225)、[`src-tauri/src/lib.rs:2289–2300`](../apps/desktop/src-tauri/src/lib.rs#L2289-L2300)、[`src-tauri/src/lib.rs:2012–2016`](../apps/desktop/src-tauri/src/lib.rs#L2012-L2016)。
- **修复与回归**　区分显式发布的共享布局和个人画布。没有独立共享数据时，个人开关关闭就不应取个人坐标作为共享数据。对两个开关的四种组合检查序列化结果，包括坐标、尺寸、固定状态和视口。

### R16　“保留远端”只写入现有条目，已删除的视图可再次上传

**既有 · 内存 SQLite 和实际应用、组包函数复现**

同一来源的两台设备都同步保存视图。设备 B 删除视图 V 并发布，设备 A 仍保留 V。A 无待决注释或领域编辑，选择“保留远端”处理版本冲突。实测远端视图数为 0，应用后本地仍为 1，下次组包仍为 1。远端删除可能被下一次成功同步撤销。

- **原因**　远端列表只按项保存，空数组没有删除语义，随后本地基线版本仍会推进。组包再次读取全部本地视图。
- **证据**　[`App.tsx:1650–1654`](../apps/frontend/src/App.tsx#L1650-L1654)、[`src-tauri/src/lib.rs:2075–2087`](../apps/desktop/src-tauri/src/lib.rs#L2075-L2087)、[`src-tauri/src/lib.rs:2170–2172`](../apps/desktop/src-tauri/src/lib.rs#L2170-L2172)、[`src-tauri/src/lib.rs:2273–2280`](../apps/desktop/src-tauri/src/lib.rs#L2273-L2280)、[`snapshot-store/src/lib.rs:2320–2345`](../crates/snapshot-store/src/lib.rs#L2320-L2345)、[`apps/cloud-api/src/lib.rs:540–554`](../apps/cloud-api/src/lib.rs#L540-L554)。
- **修复与回归**　区分“未同步该集合”和“客户端明确删除”，使用删除记录或带范围标志的完整集合，在事务中应用差异并推进版本。断言删除过的 V 在重新同步后仍不存在，未同步类别的个人数据不被误删。

### R17　语义冲突提示去设置审阅，但修改策略后仍会重复冲突

**既有 · 静态**

A 有 `annotation.save` 或 `domain.save`，B 已推进项目版本。A 上传收到 409 后，事件标成 `conflict`。用户在设置中改为“保留本地”或“保留远端”再重试，待处理查询仍读出冲突事件。语义变更判断在加载远端内容之前返回，版本保持不变，正常重试仍得到同一错误。该分支还可能在服务端已提交、客户端丢失回执后触发。

- **证据**　[`commands/semantics.rs:27–40`](../apps/desktop/src-tauri/src/commands/semantics.rs#L27-L40)、[`commands/semantics.rs:69–76`](../apps/desktop/src-tauri/src/commands/semantics.rs#L69-L76)、[`apps/cloud-api/src/lib.rs:527–535`](../apps/cloud-api/src/lib.rs#L527-L535)、[`src-tauri/src/lib.rs:2019–2038`](../apps/desktop/src-tauri/src/lib.rs#L2019-L2038)、[`src-tauri/src/lib.rs:2322–2341`](../apps/desktop/src-tauri/src/lib.rs#L2322-L2341)、[`snapshot-store/src/lib.rs:2261–2266`](../crates/snapshot-store/src/lib.rs#L2261-L2266)。[`SettingsPage.tsx:1083–1087`](../apps/frontend/src/components/SettingsPage.tsx#L1083-L1087) 提供策略、重试和队列状态，缺少逐项合并或确认入口。
- **修复与回归**　保留语义冲突需要明确审阅的规则，提供双方差异和逐项确认，确认后以最新基线重试，仅完成对应批次。覆盖并发修改、回执丢失、二次冲突和处理中新增的事件，断言可恢复同步且不会静默覆盖内容。

### R18　可成功导出超过 100 MiB 的模型备份，同版本无法预览或恢复

**既有 · 静态 · 桌面端本地备份**

一个来源积累了足够多的结构快照和变更集，序列化后的 `.nodalmodel` 超过 104,857,600 字节。导出收集全部快照并直接写入所选路径，写入成功即返回成功回执。预览与导入均在读取前拒绝超限文件。若用户选择旧备份路径，原先可用的备份还可能被覆盖。

- **证据**　[`SettingsPage.tsx:972`](../apps/frontend/src/components/SettingsPage.tsx#L972)、[`snapshot-store/src/lib.rs:1929–1940`](../crates/snapshot-store/src/lib.rs#L1929-L1940)、[`commands/backup.rs:159–174`](../apps/desktop/src-tauri/src/commands/backup.rs#L159-L174)、[`commands/backup.rs:255–264`](../apps/desktop/src-tauri/src/commands/backup.rs#L255-L264)、[`commands/backup.rs:272–279`](../apps/desktop/src-tauri/src/commands/backup.rs#L272-L279)、[`commands/backup.rs:302–311`](../apps/desktop/src-tauri/src/commands/backup.rs#L302-L311)。
- **修复与回归**　统一导入和导出大小上限，写入临时文件并验证可恢复性，通过后再替换目标。测试上限前一字节、恰好上限、上限后一字节和写入失败。成功导出必须可预览及恢复，失败时旧备份保持原样。

## 验证记录与边界

### 仓库现有检查

| 检查 | 结果 |
| --- | --- |
| Node 24、pnpm 10.32.1，`pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=4 --reporter=default` | 303 个文件通过、2 个跳过。2,729 项通过、10 项跳过，退出码 0 |
| `pnpm typecheck`、`tsc -b --pretty false --force`、`pnpm lint` | 类型检查、强制重新检查、ESLint 和 Stylelint 均通过 |
| Rust 1.95.0，`cargo test --locked --offline --workspace --no-fail-fast -j 4 -- --test-threads=4` | 测试框架合计 1,302 项通过、0 项失败、37 项忽略。首轮受沙箱回环端口等限制有 66 项桌面测试失败，放行后完整复跑通过 |
| `cargo fmt --all --check`、`git diff --check 21ebd5bc HEAD` | 通过 |
| `node --test Scripts/tests/windows_bundle_hash.test.mjs`、`python3 -B -m unittest discover -s Scripts/tests`、`python3 -B Scripts/test_mas_compliance.py` | 分别通过 3、49、9 项 |

首次前端运行发现本机 Homebrew 的 Node 24 别名实际指向 25，已用实际 Node 24 重跑。前端测试中有 jsdom 画布和文本测量等诊断输出，不能据此认定原生绘制已验证。Rust 外部数据库测试地址已清空。部分集成测试未配置地址时直接返回，仍计入框架的“通过”，例如 [`apps/cloud-api/tests/cloud_workflows.rs:69–73`](../apps/cloud-api/tests/cloud_workflows.rs#L69-L73)、[`query-engine/tests/postgres_query.rs:26–29`](../crates/query-engine/tests/postgres_query.rs#L26-L29)。上表不能证明真实网络数据库集成通过。

### 额外隔离验证

| 编号 | 方法与观察 |
| --- | --- |
| R01、R02、R06 | 从两个版本分别导出前端到临时目录，运行相同的 5 个断言。两个版本均观察到主机重绑定（表组件及工作台各一次）、原值从 v1 变为 v2、历史切换和来源切换丢失草稿 |
| R03、R13 | 从当前提交提取实际复制、枚举和路径校验函数，链接同一构建的依赖。临时目录中并行写入的文件先读回成功，复制报错后消失。隐藏开关两种状态均只列出普通文件 |
| R11、R12 | Vitest 渲染实际组件，分别提供有方向的三节点调用图、总量 150 且第一页 128 项的树接口。观察到上游误计 2 个、全选只交付 128 个路径 |
| R15、R16 | 以真实 `LocalSnapshotStore` 内存库运行从桌面端提取的 `build_cloud_bundle` 和 `apply_remote_cloud_bundle`。核对个人坐标和应用远端空集合后的下一次组包，未发出 HTTP 请求 |

额外断言用于判断当前实现是否满足预期，失败项均已对应到具体发现，未混入仓库测试统计。所有额外夹具和日志位于项目之外，未改动项目源码、测试、配置或依赖清单。

### 范围限制

- 重点追踪了数据库编辑与事务、文件复制与保存、Git 工作树和代码图、外部 MCP 重置、终端焦点与隧道、云同步和备份。抽查了系统文件打开、快照持久化、图谱缓存和已有测试。未逐行审查所有模块。
- 未连接真实 PostgreSQL、MySQL、团队云、外部 AI 服务或 SSH 主机，未在真实凭据库注入故障。未实测 Windows 文件替换、原生 Finder、跨平台焦点、签名发布及 Mac App Store 运行时。未进行长时性能压测、全量 Clippy 特性矩阵或线上部署验证。
- 未深入覆盖网站、每个语言服务器、全部 Agent 调度路径、Git 导出合并的所有冲突组合及云端运维。SQLite 备份恢复后需要重新选择数据库文件符合[既有验收记录](SQLITE_NATIVE_FULL_FLOW.md#L42)，未列为缺陷。
