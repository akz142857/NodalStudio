# NodalStudio 项目 Lead 升级 P0 验收报告

**2026-12-18 · macOS 验收通过。** 按[升级方案第 3.2 节](plans/AGENT_PROJECT_LEAD_UPGRADE_PLAN.md#L171)逐项复验，P0-A1 至 A7 均达到本轮验收条件。结论适用于本次工作区的 Community 调试构建。Windows 未实测。

| 项目 | 本轮记录 |
| --- | --- |
| 版本与平台 | 1.9.7，macOS 27.3，arm64，独立测试应用 Nodal Lead Stress |
| 比较基线 | `00baa9f3`，分支 `codex/agent-project-lead-p0` 上的本地工作区，未提交 |
| 分工 | Antigravity 返工，Codex 独立审查、运行测试并复验 |
| 证据 | [本轮脱敏记录](evidence/agents/p0-acceptance.json) · [升级前静态盘点](evidence/agents/p0-baseline.json) |
| 隔离 | 临时合成仓库、独立数据库与工作树。三个桌面场景结束时，合成主仓库均无未提交改动 |

## 验收结果

| 编号 | 操作和预期 | 实测结果及证据 |
| --- | --- | --- |
| A1 | 引用、只读误发、旧回合重放不能授权，合法请求经确认启动 | 通过。前端拒绝误发与重放，Rust 校验证据范围与确认。桌面预览未签发票据，省略意图被拒绝，主窗口确认后才落单。见[意图测试](../apps/frontend/src/components/agents/lead-action.test.ts)和[原生授权](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/lead.rs)。 |
| A2 | 三次查询不改变批准，实质变更撤销旧批准 | 通过。「现在进展如何」「做到哪一步了」「为什么还在等」保持同一批准，添加日期过滤条件后旧批准失效。存储测试覆盖冻结、替换和并发任务变更。见[方案测试](../apps/frontend/src/components/agents/lead-proposal.test.ts)。 |
| A3 | 长对话、切换引擎与故意漏项 | 通过。14 轮对话保留早期要求与末尾不提交限制，授权跨引擎共享后遗漏 AC-02 仍被拦截。另测超过 3000 字的尾部限制、中段文件名遗漏、未授权共享、篡改摘要和缺失评审 ID。模型应答使用测试数据。 |
| A4 | 聊天与看板对同一需求执行相同分工 | 通过。两路径都要求只生成含一个换行的 result.out，均绑定 Antigravity 实现、Codex 只读终审、预算 2。原生核对任务、实际运行引擎、交接和终审，两次均通过。成员、角色、模型与权限变更的拒绝路径由专项测试覆盖。 |
| A5 | 双窗口同时兑换及中断恢复 | 通过。main 与 peer 同时提交同一请求，peer 被拒，main 重放返回原任务，仅有一条授权、一个计划、一次实现和一次终审。存储层另对确认、规划领取、绑定、入队四个边界各重开数据库 5 次。工作进程在领取、运行、完成三个边界各强制退出 5 次。见[存储故障测试](../crates/snapshot-store/src/lead_requests.rs)。 |
| A6 | 未配置、通过、回归、审查退回 | 通过。未配置时本地测试执行 0 次，记录为 unconfigured。正常双入口通过项目测试。故意回归时退出码 1，交接为 needs_changes 和 regression，观察策略下只写一次。独立的真实 CLI 用例中，Codex 退回 DRAFT，Antigravity 修正后复测，Codex 再审通过。三处界面状态由[共享进度回归测试](../apps/frontend/src/components/agents/pipeline-progress.test.ts)和组件测试核对。 |
| A7 | 父仓库子目录、普通目录、空仓库、脏工作区和只读请求 | 通过。[原生文件系统测试](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/fingerprint.rs)区分仓库边界、空 HEAD、未跟踪与修改文件。组件测试及队列校验覆盖只读任务不进入研发流水线。 |

### 证据边界

[桌面测试前端](../apps/frontend/src/benchmarks/lead-stress.tsx)使用合成自然语言、Lead 工具回复、方案草案与方案评审 JSON，调用生产分段、角色解析、预算、摘要、覆盖检查及看板分工代码。[原生测试入口](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/stress.rs)驱动实际窗口、授权事务、工作树、队列、CLI、项目测试和交接。两个入口通过程序驱动，未逐屏手工点击。故障注入使用独立进程及本地数据库，未在用户项目或生产数据库上制造故障。

[真实审查退回用例](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/collaboration/live.rs)从固定批准计划开始，真实调用两次研发与两次终审。首次审查须得到 REQUEST_CHANGES，第二次须得到 APPROVE。测试验证保留 CSV 内容且修正 release.txt。该用例与桌面双入口运行独立。

## 回归与复审

| 检查 | 通过 | 跳过或默认忽略 |
| --- | ---: | ---: |
| 前端 Vitest，51 个文件 | 466 | 2 |
| snapshot-store | 139 | 2 |
| sync-engine | 25 | 0 |
| 桌面 commands::agent_ | 153 | 10 |
| 合计 | 783 | 14 |

以上计数按常规测试集去重。桌面 QA 特性复跑同样的 153 项。另行启用真实退回用例、两个基准及三个桌面场景，不计入常规通过数。TypeScript、ESLint、Stylelint、Cargo check、格式、常规和 QA 特性 Clippy、调试应用构建及 git diff --check 均通过。Vitest 环境有 Canvas getContext 未实现提示，未据此评估图形渲染质量。

复审中修复了普通回合被 SQL 空值排除、旧库漏备份、取消和确认竞态、需求摘要未绑定、否定委派误选、三次追问误撤销批准及回归状态误报 unknown 等问题。最后一次修改只涉及 QA 的异步调用，已重新编译、检查并复跑三个原生场景。

基准在同一台机器上测得，空工作区指纹扫描 P95 为 19.49 ms，1000 个 8 KiB 文件时为 263.63 ms。1000 条任务记录中，单条绑定查询 P95 为 58 µs。未做完整升级前后 UI、资源占用和模型用量对照，不据此推断整体加速幅度。

## 复测方法

在仓库根目录运行[方案第 10.2 节](plans/AGENT_PROJECT_LEAD_UPGRADE_PLAN.md#L460)的回归集。此次 Rust 命令附加了 `--locked --offline`。项目测试、回环端口和进程身份探测需要本机权限。真实 CLI 需登录相应账号并消耗模型额度。

```sh
cargo fmt --all -- --check
cargo check --locked --offline -p nodalstudio-desktop --lib
cargo clippy --locked --offline -p snapshot-store -p sync-engine -p nodalstudio-desktop --lib --tests -- -D warnings
cargo clippy --locked --offline -p nodalstudio-desktop --lib --features lead-desktop-qa --tests -- -D warnings
cargo test --offline --locked -p nodalstudio-desktop --lib --features lead-desktop-qa commands::agent_
pnpm --dir apps/desktop tauri build --debug --bundles app --features lead-desktop-qa --config src-tauri/lead-stress.conf.json
app="target/debug/bundle/macos/Nodal Lead Stress.app/Contents/MacOS/nodalstudio-desktop"
NODAL_LEAD_STRESS=p0_qa NODAL_P0_CASE=default "$app"
NODAL_LEAD_STRESS=p0_qa NODAL_P0_CASE=unconfigured "$app"
NODAL_LEAD_STRESS=p0_qa NODAL_P0_CASE=regression "$app"
NODAL_TEST_ENGINE=antigravity NODAL_TEST_WRITER=gemini-4-neon NODAL_TEST_REVIEWER=gpt-6.1-terra \
  cargo test --locked --offline -p nodalstudio-desktop --lib live_review_correction -- --ignored --nocapture
cargo test --offline --locked -p snapshot-store --lib benchmark_agent_task_binding -- --ignored --nocapture
cargo test --offline --locked -p nodalstudio-desktop --lib benchmark_workspace_scan -- --ignored --nocapture
```

逐个运行桌面场景，核对每条 P0_QA 摘要与最终的 `STRESS p0_qa Ok(Ok(()))`。曾观察到应用退出码为 0 但内部结果为 Err，单看退出码不足以判断成功。
