# Nodal Studio 出厂重置修复与深度复审

2026-12-29 · `fix/review-p1-data-integrity` · `main@088bc055d7cb8b82d2c167b57bd31e100d93ae14`

[上一轮复审](P1_FIX_REVIEW_2026-12-29.md)提出的凭据丢失 P1 和旧缓存重新写入 P2 已修复。主库回滚时不会触发凭据删除。重置成功后，旧缓存即使无法物理删除，也不能再通过启动迁移写回主库。交叉复审在本轮范围内未发现未解决的 P0 或 P1。以下两项独立的 P2 仍需处理。

## 复审发现

**P2 · GitHub 设备授权轮询期间点击取消，仍可能完成本地登录。** 该问题在本轮开始前已经存在，触发时无需执行出厂重置。

- [取消按钮](../apps/frontend/src/components/settings/GitHubIntegrationSettings.tsx#L659)调用[前端取消函数](../apps/frontend/src/components/settings/GitHubIntegrationSettings.tsx#L226)，它停止后续定时器并递增编号。若[当前轮询](../apps/frontend/src/components/settings/GitHubIntegrationSettings.tsx#L247)已进入桌面端，编号只能让前端忽略响应。[授权成功分支](../apps/desktop/src-tauri/src/github/commands.rs#L513)仍会调用[登录持久化](../apps/desktop/src-tauri/src/github/commands.rs#L333)。
- 触发条件是用户已在浏览器授权，在桌面端收到结果前点击取消。重新打开设置时可能看到刚取消的账号。此结论来自两版代码的静态调用链，未使用真实 GitHub 账号复现。
- 建议让桌面端在写入前确认本次授权仍有效。在模拟轮询返回前取消，断言没有新凭据、账号或登录完成事件。已完成登录再点击取消应明确告知当前状态。

**P2 · 本机 Agent 历史扫描与重置交错时，会话摘要可能重新出现。** 该路径从外部 CLI 或文件中读取历史，不经过 WebView 缓存迁移。本轮未修改扫描器。

- 非 Mac App Store 桌面版打开项目后会[启动会话发现](../apps/frontend/src/components/agents/use-project-conversations.ts#L31)。[Codex](../apps/desktop/src-tauri/src/commands/native_codex_reader/mod.rs#L264) 和[其他原生工具](../apps/desktop/src-tauri/src/commands/native_session_reader/mod.rs#L200)在耗时读取前校验项目，读取完成后把结果交给[本地会话存储](../crates/snapshot-store/src/local_agent_sessions.rs#L515)。后者持有写锁，但没有检查扫描开始时的工作区版本。
- 如果重置先提交，而旧扫描随后返回非空结果，旧项目的会话 ID、标题及目录可能重新写入 `local_agent_sessions`。未验证真实 CLI 的完成时序。建议在读取前捕获版本，在会话写入事务中复核。用延迟扫描测试确认旧响应被丢弃，并验证用户重新打开项目后仍能主动发现外部历史。

## 两项修复的验收

| 路径 | 复核结果 | 代码与回归 |
| --- | --- | --- |
| P1 主库回滚 | 连接 ID、凭据类型、目录解锁槽和 GitHub 账号标识随主库清空在同一事务登记。队列不保存凭据值。注入删除失败后，连接、重置版本和凭据保持不变，运行中的 MCP 恢复服务，已暂停的保持暂停。 | [事务](../crates/snapshot-store/src/lib.rs#L1318) · [回滚与恢复](../apps/desktop/src-tauri/src/commands/storage.rs#L470) · [故障注入](../apps/desktop/src-tauri/src/commands/storage.rs#L1005) |
| P1 提交后部分失败 | 数据库、SSH、AI、Cloud 访问令牌与刷新令牌逐项确认。第二项删除失败时，其余项继续，失败项保留待重试。启动时重试，已不存在的账号按成功处理。仅阻止仍有待删凭据的同 ID 恢复，避免复用旧密钥。 | [待清理表与保护](../crates/snapshot-store/src/credential_cleanup.rs#L21) · [重试](../apps/desktop/src-tauri/src/commands/storage.rs#L413) · [备份导入](../apps/desktop/src-tauri/src/commands/storage.rs#L1077) · [部分失败](../apps/desktop/src-tauri/src/commands/storage.rs#L1152) |
| P1 并发与慢请求 | 连接验证、服务器子库和 Cloud 响应在写入前重新检查版本。同步目录仅在提交后释放本地解锁状态与文件权限。MCP 的阻塞调用超时后仍持有许可，直到系统调用真正结束。 | [连接写保护](../apps/desktop/src-tauri/src/connection_credentials.rs#L25) · [Cloud 迟到响应](../apps/desktop/src-tauri/src/commands/cloud.rs#L424) · [同步目录](../apps/desktop/src-tauri/src/connection_sync/folder.rs#L4305) · [MCP](../apps/desktop/src-tauri/src/commands/external_mcp.rs#L116) |
| P1 GitHub | PAT 和 OAuth 在首次写入前登记，成功后确认归属。重置时先持久化待清理 ID，再移除旧缓存。缓存丢失、旧缓存恢复、重登同账号和首次写入超时均有回归。GitHub CLI 自管凭据不加入删除队列。 | [账号登记](../crates/snapshot-store/src/github_reset.rs#L28) · [缓存清理与重试](../apps/desktop/src-tauri/src/github/cache/reset.rs#L110) · [缓存丢失测试](../apps/desktop/src-tauri/src/github/cache/reset.rs#L217) |
| P2 升级与重启 | 主库版本从 21 升至 22。首次重置前仍允许旧格式迁移。启动时先读取 SQLite 中的版本，再挂载应用。读取失败时禁用缓存迁移。旧窗口只能清除明确退役的缓存。 | [启动](../apps/frontend/src/main.tsx#L43) · [缓存切换](../apps/frontend/src/platform/workspace-records.ts#L70) · [连续重置](../apps/frontend/src/platform/workspace-records.reset.test.ts#L94) · [升级与回滚](../crates/snapshot-store/src/workspace_records.rs#L629) |
| P2 迟到写入 | 在取得 SQLite 写锁后检查 WebView 版本，覆盖单条写入、批量迁移和删除。先取得写锁的旧写入会被重置清空，提交后的旧请求会被拒绝。笔记写入复用重置同步锁，Agent 讨论、会话与历史迁移丢弃迟到回调。 | [写入校验](../crates/snapshot-store/src/workspace_records.rs#L141) · [重启后写入](../crates/snapshot-store/src/workspace_records.rs#L680) · [笔记](../apps/frontend/src/components/GlobalNote.reset.test.tsx#L43) · [讨论](../apps/frontend/src/components/agents/lead-discussion.test.ts#L295) · [会话](../crates/snapshot-store/src/local_agent_sessions.rs#L1054) |

工作树与文件评审另做了延迟测试。重置后完成的[比较工作树创建](../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L4848)不会保存原比较或派发候选任务，并清理本次未登记的工作树。[评审笔记](../apps/frontend/src/components/code-view/CodeFileReview.tsx#L314)在读取证据后再次验证版本。重置提交时还会清除[会话、转录和讨论查询缓存](../apps/frontend/src/App.tsx#L4166)。

## 验证方法

在修改前先保存当前工作区副本，以区分本轮改动与尚未提交的七项修复。同时核对 `git merge-base main HEAD`、暂存区、工作区及新增文件。本轮涉及 61 个源码和测试文件，其中 6 个为本轮新增。独立评审文档另计。主评审和三名子 Agent 分工修复，再交叉检查其他人的提交顺序、旧请求、异常与重启路径。

**凭据删除对照。** 从修改前的工作区副本原样提取五类凭据的删除循环，在隔离的 Rust 程序中用假凭据库让第二次删除返回错误。旧循环已删除第一项并提前返回，未到达主库操作。修复后的桌面测试从真实主库提交开始，模拟相同的 SSH 删除失败，确认五项都被尝试、仅 SSH 留队，重试时只请求 SSH。另用 SQLite 触发器强制事务回滚，确认清理器收到零个待删项。

**重启对照。** 在两个隔离的工作区副本中运行同一份 Vitest 夹具，分别加载本轮开始时和修复后的前端模块。给两个 WebView 测试环境放入相同的行评论、预检评审和 SQL 草稿，并让删除操作持续抛错。以模拟 IPC 适配器把迁移请求写入真实、独立的 SQLite 文件。关闭文件后使用 SQLite 命令行只读复查，旧版写回 3 条，新版写回 0 条。此验证没有启动打包后的桌面进程。Rust 端另外从 v21 测试库升级，注入事务失败，关闭重开并验证旧版本的单写、批写和删除均被拒绝。

**回归结果。** 相较上一轮，前端多通过 23 项，Rust 多通过 21 项。跳过和忽略的数量与上一轮一致。定向重跑未重复计数。

| 检查 | 结果 |
| --- | --- |
| 前端 Vitest | 306 个测试文件通过、2 个跳过。2,784 项通过、10 项跳过。 |
| Rust 工作区与文档测试 | 1,335 项通过、0 项失败、40 项忽略。 |
| TypeScript、ESLint、Stylelint 与 Vite | 类型检查与两项静态检查通过，生产构建通过。Vite 仍提示部分压缩后产物超过 500 kB。 |
| Rust Clippy | 工作区全部目标及桌面端 `mac-app-store`、`updater-smoke-test` 两个特性配置均以 `-D warnings` 通过。 |
| 格式和差异 | `cargo fmt --all --check` 和 `git diff --check` 通过 |

前端使用 Node.js 24 执行 `pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=4`。jsdom 仍有 Canvas 和 CodeMirror 布局 API 缺失日志。Rust 使用 `cargo test --locked --offline --workspace --no-fail-fast -j 4 -- --test-threads=4`。初次运行文档测试时，另一 Cargo 任务重建了依赖。后续在没有其他 Cargo 构建并发的情况下完整复跑通过。

## 适用边界

- 本轮使用 macOS 本地文件、临时 SQLite、模拟凭据后端、回环端口及 WebView 测试环境。未删除用户凭据，未连接真实 GitHub 账号或外部数据库，未在 Windows、Linux 或已发布的桌面包中验证。
- 重置会立即隔离旧缓存。WebView 拒绝删除或进程在收到回执前退出时，旧键仍可能占用磁盘空间。为避免旧窗口误删更新数据，只清理能确认已经失效的键。此行为不提供物理擦除保证。
- 已登记的凭据会在[启动时重试](../apps/desktop/src-tauri/src/lib.rs#L2656)。GitHub 缓存持续不可读时清理和登录会暂停。升级前缓存已丢失、主库从未登记过的历史令牌不能通过本次升级补登。
- 重置时同一进程会先停止相关任务。主库失败后会按原设置尝试恢复 MCP，但[已取消的编排任务](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L1454)不会自动续跑。未验证两个独立桌面进程共用同一数据库时的系统凭据操作。
- 此次复审集中在上一轮新增的两项重置风险。[最初评审](DEEP_CODE_REVIEW_2026-12-29.md)中其他 P2 未重新验收。
