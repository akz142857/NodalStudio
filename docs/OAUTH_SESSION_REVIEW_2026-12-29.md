# GitHub 设备授权与原生会话重置复审

2026-12-29 · `fix/review-p1-data-integrity` · `main@088bc055d7cb8b82d2c167b57bd31e100d93ae14`

[上一轮报告](FACTORY_RESET_REVIEW_2026-12-29.md#复审发现)的两项 P2 均已修复。本轮交叉复审覆盖授权取消和会话重置的入口、桌面命令、写入顺序、界面反馈及回归断言。最终复审在这两条路径上未发现未解决的 P0、P1 或 P2。

## P2 · 取消 GitHub 登录后仍可能保存账号

旧版点击取消只停止定时器。若桌面已在交换令牌或读取用户信息，轮询仍能保存凭据。新版由桌面端为每次登录分配独立的 `attemptId`，轮询所需的 `deviceCode` 留在桌面端，主机和客户端参数在启动时绑定。[启动命令](../apps/desktop/src-tauri/src/github/commands.rs#L446)、[前端调用](../apps/frontend/src/platform/github.ts#L416)与[命令注册](../apps/desktop/src-tauri/src/lib.rs#L2841)已配套更新。

| 交错顺序 | 结果与证据 |
| --- | --- |
| 交换令牌、读取用户或等待其他账号写入时取消 | [取消命令](../apps/desktop/src-tauri/src/github/oauth.rs#L112)与[轮询](../apps/desktop/src-tauri/src/github/oauth.rs#L243)共享同一尝试的状态。先取消就放弃网络等待或锁等待，禁止执行凭据写入。[测试](../apps/desktop/src-tauri/src/github/oauth/tests.rs#L52)同时检查账号列表、令牌缓存和清理队列。 |
| 已经开始保存，取消和重复轮询随后到达 | 轮询取得工作区读锁、账号写锁后再次确认状态，再进入[登录持久化](../apps/desktop/src-tauri/src/github/commands.rs#L331)。[重复请求](../apps/desktop/src-tauri/src/github/oauth/tests.rs#L139)共享成功或失败结果。已完成登录会明确显示账号，界面只发送一次账号变更事件。 |
| 回执乱序、取消命令失败或关闭设置 | [轮询调度](../apps/frontend/src/components/settings/GitHubIntegrationSettings.tsx#L58)等待桌面确认，支持重试。用户关闭设置后会取消未完成的请求。若保存已开始，重开的界面仍可收到结果。[界面测试](../apps/frontend/src/components/settings/GitHubIntegrationSettings.test.tsx#L277)验证两种回执顺序、重试、刷新失败、再次登录与重置。 |
| 重置成功或回滚 | [已提交的重置](../apps/desktop/src-tauri/src/github/cache/reset.rs#L123)使旧尝试失效。回滚保留原尝试。旧回执不会在新工作区发出登录完成事件。[Rust 断言](../apps/desktop/src-tauri/src/github/oauth/tests.rs#L247)和[前端断言](../apps/frontend/src/components/settings/GitHubIntegrationSettings.test.tsx#L439)分别检查这两层。 |

交叉复审还确认了三个容易漏掉的入口，均已处理。

- [主窗口销毁](../apps/desktop/src-tauri/src/lib.rs#L2721)与[应用退出](../apps/desktop/src-tauri/src/lib.rs#L3326)直接撤销待定请求，覆盖导出任务延迟退出时没有 React 清理的情况。只请求关闭但窗口仍在时不会触发销毁逻辑。[测试](../apps/desktop/src-tauri/src/github/oauth/tests.rs#L279)区分请求中、收到设备码和已进入保存三个时点。
- Mac App Store 版购买验证失效后仍可[取消现有授权](../apps/desktop/src-tauri/src/purchase.rs#L271)，开始和轮询仍需要通过购买验证。[权限测试](../apps/desktop/src-tauri/src/purchase.rs#L413)覆盖三条命令。
- [更新安装等待期间](../apps/frontend/src/platform/desktop-invoke.test.ts#L57)允许取消，安装仍等待在途登录写入完成。

## P2 · 原生会话扫描可能在重置后写回旧摘要

旧版会在外部读取前验证项目，保存时没有核实工作区是否已经重置。新逻辑让同一轮扫描从请求到提交都使用发起时的工作区版本。

1. [Codex 活跃页与归档页](../apps/desktop/src-tauri/src/commands/native_codex_reader/mod.rs#L255)以及 [Claude Code 和 Antigravity](../apps/desktop/src-tauri/src/commands/native_session_reader/mod.rs#L209)在读取前核对版本。Codex 等待归档锁后还会复核一次。旧调用缺少版本时只匹配从未重置的库。前端无法确认版本时停止扫描和写游标。
2. [摘要和归档写入](../crates/snapshot-store/src/local_agent_sessions.rs#L521)与[项目和会话游标的保存、清空](../crates/snapshot-store/src/local_agent_sessions.rs#L173)均在取得 [SQLite 写锁](../crates/snapshot-store/src/workspace_records.rs#L141)后检查版本。旧扫描先提交时，重置会清除结果。重置先提交时，迟到的写入会被拒绝，空页同样受控。
3. [会话发现](../apps/frontend/src/components/agents/use-project-conversations.ts#L32)按版本隔离查询，异步返回后再次检查。旧结果不能触发列表刷新或[覆盖新书签](../apps/frontend/src/components/agents/use-project-conversations.ts#L134)。[重置成功回调](../apps/frontend/src/App.tsx#L4166)清除命令面板和文档侧的会话缓存、待打开会话及携带旧会话的交接请求，回滚时保持原状。
4. [文档内的会话选择](../apps/frontend/src/components/docs/InlineProposal.tsx#L37)绑定到选择时的版本。重置后保留用户编辑的草稿，默认改为新会话。即使新工作区复用了旧会话 ID，重置前开始的文档核验也不能把草稿转交给它。

[延迟扫描测试](../crates/snapshot-store/src/local_agent_sessions.rs#L1212)用同步信号使三类读取器的结果在重置后才返回，断言活动页、归档页和空页都被拒绝，再以新版本打开同一项目，确认仍能发现外部历史。[双连接测试](../crates/snapshot-store/src/local_agent_sessions.rs#L1157)在临时 SQLite 文件中使用两个独立连接。一个连接持有写锁并推进版本，另一个能读到旧版本但无法提交扫描页。持锁方提交后，等待方拒绝旧页。持锁方回滚后，等待方正常保存。[游标测试](../crates/snapshot-store/src/local_agent_sessions.rs#L1897)验证旧窗口既不能覆盖，也不能清空新书签。

## 验证记录

以本轮开始时的工作区副本为对照，保留前几轮尚未提交的修复。用同一组受控的前端场景分别运行旧实现和候选实现，表内只计选中的用例。GitHub 对照夹具放宽了新旧接口参数的断言，仅检查调用次数及用户可见结果。[正式 IPC 测试](../apps/frontend/src/platform/github.test.ts#L7)另行核对新接口的完整入参。

| 对照场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 首次轮询前取消、关闭设置后启动请求才返回、登录先完成的两种回执顺序 | 4 项失败 | 4 项通过 |
| [会话发现与书签](../apps/frontend/src/components/agents/use-project-conversations.reset.test.tsx#L43)和更新安装等待 | 9 项失败，8 项通过 | 17 项通过 |
| [应用重置](../apps/frontend/src/App.agent-reset.test.tsx#L33)与[文档草稿交接](../apps/frontend/src/components/docs/InlineAgent.test.tsx#L173) | 3 项失败 | 3 项通过 |

以上对照合计 24 项。旧版 16 项失败，修复后全部通过。这些场景与全量套件存在重叠，未重复计入全量结果。

| 最终检查 | 结果 |
| --- | --- |
| 前端 Vitest | 309 个文件通过，2 个跳过。2,810 项通过，10 项跳过。 |
| Rust 工作区、集成与文档测试 | 1,348 项通过，40 项忽略，0 项失败。 |
| 前端静态检查和构建 | `pnpm typecheck`、`pnpm lint` 和前端 Vite 生产构建通过。 |
| Rust 静态检查 | 工作区默认配置、桌面端 `mac-app-store`、`updater-smoke-test` 三组 Clippy 均通过，启用 `--all-targets` 和 `-D warnings`。 |
| 格式和工作区 | `cargo fmt --all --check`、`git diff --check` 通过。 |

前端使用 Node.js 24 运行 `pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=4`。Rust 运行 `cargo test --locked --offline --workspace --no-fail-fast -j 4 -- --test-threads=4`，未配置外部数据库测试连接。相较上一轮，通过项增加了 26 项前端测试和 13 项 Rust 测试，跳过或忽略数不变。

首次前端全量运行期间还在补充文档交接处理，挂起交接断言失败一次。Clippy 初次检查指出一分钟时长的写法，已调整。上表只计最终源码的完整复跑结果。复跑前后核对前端、桌面 Rust 和存储模块源文件，内容相同。测试环境仍有 jsdom 缺少 Canvas 与布局 API 的日志，Vite 提示部分构建分块在代码最小化后仍超过 500 kB。

## 复审范围与限制

- 分支和 `main` 的合并基点与当前 HEAD 相同。开始时有 74 个未暂存文件和 13 个未跟踪文件。以开始时的工作区为准，本轮改动 31 个源代码与测试文件，其中新建 5 个，另新增本报告。没有暂存、提交、推送或数据库结构变更。未复审[最初报告](DEEP_CODE_REVIEW_2026-12-29.md)的其余问题。
- GitHub 侧使用可控的令牌请求、用户查询和凭据写入替身，并检查临时账号数据库。取消阻止本机保存，不能撤回已在 GitHub 网站上做出的授权。已开始的系统钥匙串写入不能强制中断，系统调用超时时仍按写入错误处理。没有使用真实 GitHub 账号或系统钥匙串。
- 原生历史读取使用模拟 IPC 和受控延迟，存储测试使用真实 SQLite。已经开始的外部读取有可能继续完成。出厂重置不会删除用户的外部工具历史，重新打开同一项目后，新扫描仍可发现这些会话。
- 未使用真实外部 CLI、购买凭证或安装包进行端到端测试。主窗口销毁、购买状态和更新安装仅验证了对应事件处理、权限判断与调用顺序。未测试多个独立桌面进程共享同一套系统凭据。
