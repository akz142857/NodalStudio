# Nodal Studio · 7 项 P1 修复后的深度评审

**2026-12-29 · `fix/review-p1-data-integrity` · 基于 `main@088bc055d7cb8b82d2c167b57bd31e100d93ae14`**

[原始评审](DEEP_CODE_REVIEW_2026-12-29.md)列出的七个 P1 均已修复并增加回归测试。复审还发现两项既有的重置风险，见下文。原报告另外 11 个 P2 不在本轮修复范围内。

主评审和三名子 Agent 分别负责表格编辑、文件与 SSH、出厂重置、SQL 提交，随后交叉复查其他人的改动。检查以 `git merge-base main HEAD` 为基点，覆盖工作区中的改动和新增源码。33 个已跟踪文件有变更，另有 4 个新增源码和测试文件，两份评审文档单列。未暂存或提交。下文行号指本地修复版本。

## 仍需关注的既有问题

**P1 · 恢复出厂设置在主库提交前失败，可能已删除部分常规连接凭据。静态调用链，独立于 R05 的提交后 MCP 清理。**

- [storage.rs 421–445](../apps/desktop/src-tauri/src/commands/storage.rs#L421-L445) 依次删除数据库、SSH、AI 和 Cloud 等凭据，再调用主库重置。若第一个凭据已删除，后续删除或主库事务失败，命令会返回失败，原连接记录仍在，已删除的凭据不能由 SQLite 回滚恢复。该顺序在基线就存在。该失败场景未使用真实凭据实测。
- 建议单独将这些凭据的删除安排在主库确认提交之后，复用可重试的清理机制。验收时应注入第二项删除失败和主库回滚，确认失败前后的配置与凭据一致。还应核对重置失败时已暂停的 MCP 服务是否按旧设置恢复。

**P2 · 重启时旧 WebView 记录可能重新写入主库。静态调用链，需在桌面版验证。**

- [主库复位](../crates/snapshot-store/src/lib.rs#L1350)删除工作区记录。[界面收尾](../apps/frontend/src/App.tsx#L4165)未显式移除行评论和预检评审的全部旧缓存。如果这些键仍在，下次[桌面启动](../apps/frontend/src/App.tsx#L1248)时，[迁移逻辑](../apps/frontend/src/platform/workspace-records.ts#L384-L464)会把主库中缺失的记录当成旧数据导入。WebView 拒绝删除时，未清除的 SQL 草稿也存在类似边界。本次会提示缓存清理失败，并阻止本进程重新装入未清除的 SQL 草稿。
- 建议给重置前的本地缓存加失效标记，并核对需要清除的键。验收时在隔离目录构造有行评论、预检记录和 SQL 草稿的旧用户，重置并重启，检查 SQLite 内容及页面均未恢复这些记录。

## 逐项复审

| 编号 | 复核路径与结果 | 关键实现和测试 |
| --- | --- | --- |
| R01 | 网络表草稿绑定来源、方言、表、主机、端口、数据库、用户和配置版本。相同 ID 换主机后，旧草稿和撤销记录保留在原会话内，不能进入新目标的预览或保存。切回旧目标、确认丢弃及迟到响应均有测试。确认框展示实际主机、端口和库名。 | [编辑入口](../apps/frontend/src/components/TableDataPreview.tsx#L143) · [会话校验](../apps/frontend/src/components/database/table-edit-session.ts#L46) · [主机切换](../apps/frontend/src/components/database/DatabaseWorkbench.test.tsx#L359) |
| R02 | 编辑状态后加载长字段，完整原值固定为首读值。多次补取仅填缺失的截断值。发现服务器字段已变时提示冲突。列顺序、类型、可写性或行键变化时暂停整个批次，避免按新下标取旧值或漏掉字段。两种真实数据库都拒绝了过期原值，并回滚第一行已经执行的更新。 | [列与行键](../apps/frontend/src/components/TableDataPreview.tsx#L307) · [合并完整行](../apps/frontend/src/components/TableDataPreview.tsx#L677) · [组件测试](../apps/frontend/src/components/TableDataPreview.edit.test.tsx#L279) · [数据库测试](../crates/query-engine/tests/network_writes.rs) |
| R03 | Docs 复制先写入目标旁的随机私有目录，全部成功后按无覆盖方式发布。失败仅清理已登记且文件身份匹配的条目，最后尝试删除空目录。macOS 临时目录测试验证并发创建的目标、被替换的暂存路径、暂存树内的外来文件及源文件均保留。 | [按身份清理](../apps/desktop/src-tauri/src/docs/files.rs#L160) · [暂存与发布](../apps/desktop/src-tauri/src/docs/files.rs#L313) · [失败测试](../apps/desktop/src-tauri/src/docs/files.rs#L811) |
| R04 | PostgreSQL 等待显式提交应答期间发生取消、超时或断连，返回 `OutcomeUnknown`，提示先核验再重试。审计记录 `Failed` 和 `Outcome unknown`，不附加回滚断言。明确的约束拒绝仍保留语句序号及回滚信息。收到成功应答后，末尾会话检查使用自身超时，晚到的停止信号不会把已确认提交改成取消。 | [执行循环](../crates/query-engine/src/write_sql.rs#L608) · [错误分类](../crates/query-engine/src/write_sql.rs#L1295) · [审计](../apps/desktop/src-tauri/src/commands/query.rs#L468) · [界面](../apps/frontend/src/components/query/QueryPage.write-review.test.tsx#L351) |
| R05 | 主库迁移到 v21，在同一事务中仅保留待删除 MCP 配置 ID。主库提交后恢复只读锁和隐私默认值，分别清理缓存及令牌，回执区分清理警告和重置失败。重启重试，恢复同 ID 配置时撤销相应待删项。WebView 存储清理失败仍重置内存，启动时迟到的快照和自动连接不能恢复旧工作台。 | [存储事务](../crates/snapshot-store/src/lib.rs#L1322) · [迁移与重启](../crates/snapshot-store/src/external_mcp.rs#L871) · [复位收尾](../apps/desktop/src-tauri/src/commands/storage.rs#L458) · [重试](../apps/desktop/src-tauri/src/commands/external_mcp.rs#L1119) · [前端](../apps/frontend/src/App.tsx#L4165) |
| R06 | 网络表和 SQLite 草稿由打开的标签页在内存中持有，切换数据源、历史或比较视图后，草稿和原始版本仍在。SQLite 文件切换时隔离旧批次。保存过程中禁止单关或批量关掉相关标签，过期确认框也会复查。明确关闭后重新打开不恢复旧行值。 | [工作台状态](../apps/frontend/src/components/database/database-workbench-store.ts#L364) · [关闭保护](../apps/frontend/src/components/database/DatabaseWorkbench.tsx#L198) · [SQLite](../apps/frontend/src/components/SqliteTableWorkspace.tsx#L94) · [切换和关闭测试](../apps/frontend/src/components/database/DatabaseWorkbench.test.tsx#L322) |
| R07 | 同时启动多条转发时共享初始准备和端口预检，每条规则拥有独立 OpenSSH 进程、取消信号及检查会话。停止、修改、停用或移除 A 均保留未变的 B。端点或凭据变化时，在同一次加锁期间登记所有需重启的规则，避免断开主机后自动规则重新启动。验证 B 的会话 ID、连接时间、密钥状态及原内存流仍可用，旧批次失败不移除重启后的规则，重配不会复活已单独停止的规则。 | [逐条预留](../apps/desktop/src-tauri/src/ops/tunnel.rs#L314) · [启动](../apps/desktop/src-tauri/src/ops/tunnel.rs#L968) · [停止](../apps/desktop/src-tauri/src/ops/tunnel.rs#L412) · [重配置](../apps/desktop/src-tauri/src/ops/tunnel.rs#L355) · [会话回归](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1531) · [重配置回归](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1622) |

## 回归证据

| 验证 | 结果 |
| --- | --- |
| 同一组前端场景对照 | 从 `git archive main` 提取源码，仅覆盖以下四个文件中的测试代码。旧版运行 28 项，27 失败、1 通过，修复版 28 项全部通过。两边各有 64 项被名称过滤器排除。普通标签切换在旧版也能保留草稿。 |
| 前端全量 | Vitest 全量 2,761 通过、10 跳过，304 个测试文件通过、2 个跳过。重跑后进程正常退出。jsdom 仍有 CodeMirror 的 `getClientRects` 日志，基线也有同样输出。 |
| 前端构建与检查 | Node 24.22.1，`pnpm typecheck`、`pnpm lint`、Vite 生产构建通过。产物写到临时目录。Vite 提示部分分包在代码压缩后仍超过 500 kB。 |
| Rust 工作区 | Rust 1.95.0，`cargo test --locked --offline --workspace --no-fail-fast -j 4 -- --test-threads=4`，合计 1,314 通过、0 失败、40 忽略。包括 10 项 SSH 隧道与端口检查。普通工作区测试未启用外部服务环境变量。 |
| 按需数据库测试 | PostgreSQL 17 和 MySQL 8.4 使用两个仅绑定本机的临时容器。新增 3 项属于上述 40 项忽略用例，另行显式运行，连续 5 轮全过。按 [CI](../.github/workflows/ci.yml#L120) 过滤器复验，PostgreSQL 2/2、MySQL 1/1。已确认两个容器均移除。 |
| 静态检查 | `git diff --check`、`cargo fmt --all --check`、工作区所有目标的 Clippy 及桌面端 `mac-app-store`、`updater-smoke-test` 两组独立特性检查均通过，均按 `-D warnings` 执行 Clippy。 |

对照范围为 [表格编辑](../apps/frontend/src/components/TableDataPreview.edit.test.tsx)、[工作台](../apps/frontend/src/components/database/DatabaseWorkbench.test.tsx)、[重置界面](../apps/frontend/src/App.capabilities.test.tsx)和[启动恢复](../apps/frontend/src/App.startup.test.tsx)。这些组件用例拦截平台调用，数据库测试独立核对服务端状态。

### 如何区分数据库的三种结果

1. **提交应答未知。** [PostgreSQL 夹具](../crates/query-engine/tests/network_writes.rs#L31)通过延迟外键检查在 COMMIT 处等待，暂停客户端读取后释放行锁，另一会话确认新行已可见，再取消。旧版提示已回滚，修复版返回结果未知。另覆盖 `COMMIT AND CHAIN` 超时。断连用 SQLx 的意外 EOF 错误做单元测试。
2. **提交已确认。** 收到应答后若最后的会话检查仍在运行，此时按停止，首轮复审曾得到 `Cancelled`。已把检查移出用户语句取消范围，并保留检查自身超时。测试同时允许本机服务器在一次轮询内就完成收尾，两条路径均须返回成功及 1 行写入。
3. **提交被拒绝或批次冲突。** 延迟外键不成立时保留数据库拒绝信息、失败语句位置及回滚状态。并发测试先更新第一行，第二行因旧值过期命中零行，随后读库核对第一行已撤销、第二行保留其他客户端的修改。

复跑数据库用例时，须使用隔离的、空的 `nodalstudio_test` 实例。分别设置 `NODAL_PG_WRITE_TEST_URL` 和 `NODAL_MYSQL_WRITE_TEST_URL` 后运行 `cargo test -p query-engine --test network_writes -- --ignored`。测试会创建和删除 `qa_commit` 与 `qa_row_edit` 两张夹具表。

## 验证边界与上线影响

- 本次只评审上述七项及相邻路径，未重审项目其余模块。未运行 Windows 文件系统或签名后的桌面安装包。Windows 的无覆盖发布只核对了静态路径。暂存目录被其他写入者替换或混入外来内容时，可能保留未清理的隐藏目录。同账户进程若主动改写私有目录中同一文件，或恰好在文件身份校验和删除之间替换文件，仍存在极窄的清理竞态。原始评审复现的公开目标路径已经不再参与失败清理。
- SSH 使用实际会话管理逻辑和内存双工流测试，未连接远程 SSH 主机。批量启动现在每条规则各占一个 SSH 进程和连接，实际环境需考虑服务器连接数限制。
- 出厂重置使用临时 SQLite 与模拟凭据后端，未清理真实系统凭据。v20 升 v21 有迁移和失败回滚测试，旧版本在迁移后不能直接打开 v21 主库。历史版本重置时已经遗失的 MCP 配置 ID 无法据此恢复。
- 表格草稿只保留在当前进程的打开标签中。目标版本或结构无法恢复时需要明确放弃旧批次，关闭应用后不会恢复这些草稿。
