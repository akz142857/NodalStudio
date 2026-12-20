# NodalStudio 项目 Lead 升级 P1 验收报告

**2026-12-18 · macOS 本地验收通过。** 按[升级方案第 4 节](plans/AGENT_PROJECT_LEAD_UPGRADE_PLAN.md#L187)检查 P1-01 至 P1-03，P1-A1 至 A5 均通过。核对请求内容、持久化记录和实际执行结果，未用模型回答代替验证。

| 项目 | 本轮记录 |
| --- | --- |
| 分工 | Antigravity CLI 实施和返工，Codex 独立审查、构建、复测和记录证据 |
| 基线 | P0 独立提交 `8bc89ed8ffc7db01517ccfdcb2c72ef8320fbefa`。P1 在 `codex/agent-project-lead-p1` 本地工作区，未提交 |
| 环境 | Nodal Studio 1.9.7 Community debug，macOS 27.3 arm64，Rust 1.95.0，pnpm 10.32.1，Antigravity CLI 1.6.0，Codex CLI 0.177.4 |
| 证据 | [脱敏记录与关键测试名](evidence/agents/p1-acceptance.json)。不保存生产数据、完整提示、凭据或原始 CLI 日志 |

## 逐项结果

| 编号 | 操作与判定标准 | 实际结果 |
| --- | --- | --- |
| A1 | 确认保持筛选，经过 50 轮讨论、重新加载和获准的引擎切换，检查方案、实现、终审请求 | 通过。[前端请求测试](../apps/frontend/src/components/agents/project-context.test.ts)使用模拟 IPC 与模型，检查第 51 轮、起草和独立方案评审。另用磁盘 SQLite 重开后检查[原生请求](../apps/desktop/src-tauri/src/commands/project_context.rs)中的决策 ID、内容和候选排除，覆盖实现、终审、返工及手动交接。真实双入口发送前核对见下节。 |
| A2 | 交替访问同名仓库与不同目录，核对全局规则、适用规则及共享边界 | 通过。限定项目和路径，排除其他项目和无关目录，未配置时不自动共享新增资料，显式空名单撤销全部引擎。严格模式优先于绝对路径开关，标题、受限来源和未确认建议不通过提案元数据外发。 |
| A3 | 两个写入方竞争同一修订，撤销或删除来源，再次发送及续接 | 通过。[两个 SQLite 连接](../crates/snapshot-store/src/project_memory.rs)竞争 12 轮，每轮只有一个写入者成功，保留前后版本。候选不能替代决定。来源失效进入待核对，缓存、续接、旧交接和批准后的派工均有失效反例。同一修订可切换实现、终审和返工，资料漂移时需重新批准。 |
| A4 | 超限文档、改名、越界链接、嵌套忽略、伪指令和关键条件超预算 | 通过。[受限读取与原生组装](../apps/desktop/src-tauri/src/commands/project_context.rs)测试拒绝越界和敏感内容，区分缺失、受限、过期及超限。文档仅作参考，不能授权部署。必要项装不下时阻断。默认上下文预算 12 KiB，文档读取每份最多 32 KiB，合计最多 128 KiB，最多 32 份。 |
| A5 | 将 v15 测试库升级到 v16，核对备份、已删除会话、合并、撤销和交接 | 通过。既有记忆与交接可回读，无伪造会话，旧的已删除会话保持不可用。非会话来源不因会话合并被改写。[交接校验](../crates/snapshot-store/src/agent_handoffs.rs)识别撤销，项目简报不挤占既有记忆预算。另测重置清理。 |

## 桌面与请求核对

独立的 [Nodal Lead Stress](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/stress.rs) 应用创建临时合成仓库，明确授权 Antigravity 与 Codex。两次桌面运行均验证聊天和看板两种入口。应用内先核对双窗口兑换、任务与执行角色，再在[实际发送前](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs)检查最终输入。

- 每次运行包含两次 Antigravity 写入和两次 Codex 只读终审。四次检查均命中已确认标记 `P1_FILTER_OK`，且没有候选标记。应用核对本地项目测试、交接、独立终审和主仓库清洁状态。内部结果必须为 `STRESS p0_qa Ok(Ok(()))`。
- 真实调用只使用合成任务。50 轮及重启在分层测试中复现，未向外部模型发送 50 轮对话。双窗口由程序驱动，未逐屏人工操作。并发替代另由两个数据库连接测试。
- 复审修复了空名单放行、来源跨库误命中、过期预览可发送、角色切换导致误拒、上下文漂移、候选覆盖已确认决定以及加载失败后可误保存等问题。验收数据每次使用新 ID，避免重复运行时与历史记录冲突。

## 回归与测量

| 检查 | 通过 | 说明 |
| --- | ---: | --- |
| Vitest | 475 | 从 P0 独立导出，叠加 P1 前端，排除并行终端及弹窗改动。单 worker，含两个环境变量启用的性能用例。组件测试使用 jsdom |
| snapshot-store | 146 | 默认忽略 2 项本地基准 |
| sync-engine | 25 | 库单元测试 |
| 桌面智能体、项目记忆及上下文 | 168 | QA 特性复跑同样的 168 项。默认忽略 10 项显式联网、真实提供商或基准用例，未把过滤掉的其他模块算入通过数 |
| 编译和静态检查 | 通过 | TypeScript、ESLint、Stylelint、Rust 格式、常规与 QA Clippy、Mac App Store 特性编译检查、独立调试应用构建、差异空白检查 |

前端与 Rust 回归共 814 项通过，重复运行不叠加。隔离前端和工作区使用同版本依赖。测试期间 jsdom 报告 Canvas 缺少 getContext，未据此判断图形质量。

修正[性能用例](../apps/frontend/src/components/agents/AgentsWorkspace.native-sessions.test.tsx)议题索引偏移后，P0 导出副本与 P1 使用相同选择器及原阈值。100 个议题共 10,000 条历史消息，每轮 40 次，交错各跑 3 轮。三轮 P95 的中位数如下，单位为毫秒。

| 操作 | P0 | P1 | 相对变化 |
| --- | ---: | ---: | ---: |
| 输入回显 | 16.27 | 16.41 | +0.87% |
| 议题切换 | 29.26 | 29.51 | +0.85% |

上述差异未超过方案建议的 10% 复查门槛。该比较只覆盖本地 jsdom 路径，不推断真实模型延迟、稳定内存或整机性能。未做 Windows 实机、商店安装、远端 CI、全量压力或发版验收。

## 复测与回退

按[方案第 10.2 节](plans/AGENT_PROJECT_LEAD_UPGRADE_PLAN.md#L460)运行前端范围，设置 `NODAL_LEAD_PERF=1`、`NODAL_BENCH_NATIVE_UI=1` 和 `--maxWorkers=1`。原生复测使用下列命令。最后一步使用已登录的本地 CLI 并消耗模型额度，仅在隔离测试环境运行。

```sh
pnpm typecheck
pnpm lint
cargo fmt --all -- --check
cargo test --locked --offline -p snapshot-store -p sync-engine --lib --no-fail-fast
cargo test --locked --offline -p nodalstudio-desktop --lib -- commands::agent_ commands::project_memory commands::project_context
cargo test --locked --offline -p nodalstudio-desktop --lib --features lead-desktop-qa -- commands::agent_ commands::project_memory commands::project_context
cargo clippy --locked --offline -p snapshot-store -p sync-engine -p nodalstudio-desktop --lib --tests -- -D warnings
cargo clippy --locked --offline -p nodalstudio-desktop --lib --features lead-desktop-qa --tests -- -D warnings
cargo check --locked --offline -p nodalstudio-desktop --lib --features mac-app-store
pnpm --dir apps/desktop tauri build --debug --bundles app --features lead-desktop-qa --config src-tauri/lead-stress.conf.json
NODAL_LEAD_STRESS=p0_qa NODAL_P0_CASE=default NODAL_P1_QA=1 "target/debug/bundle/macos/Nodal Lead Stress.app/Contents/MacOS/nodalstudio-desktop"
```

如需停止共享，在项目记忆中撤销授权，暂停依赖失效资料的任务并重新核对。已发送的材料无法撤回。降级前保留当前库与迁移备份，不直接用旧程序写入 v16 库。迁移测试验证了备份内容，未在用户数据库执行降级。
