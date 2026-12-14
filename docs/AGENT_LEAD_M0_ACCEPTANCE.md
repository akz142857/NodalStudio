# 主智能体工作台 M0 验证记录

2026-12-14 · Community 桌面源码 · [开发方案 v1.1](plans/AGENT_LEAD_WORKSPACE_DEVELOPMENT_PLAN.md) · [原始设计评审](plans/AGENT_LEAD_WORKSPACE_DESIGN_REVIEW.md)

**结论**　现有任务看板上，Lead 在后台规划时可以接收单独的问题。受控写入期间，真实 Codex 从另一棵工作树读到了正确的支付逻辑。可以继续开发主对话入口。完整桌面双模型并发、工位满时的前台排队和改稿后换版仍待验收。

## 已验证的边界

| 场景 | 结果 | 依据 |
| --- | --- | --- |
| Lead 正在规划或协调，用户希望聊天 | 点击 Lead 名称或聊天按钮进入可输入的对话，旁边的入口仍可查看任务或实时输出。后台失败不会把任务提示填进前台草稿 | [工作台](../apps/frontend/src/components/agents/AgentsWorkspace.tsx) |
| 规划时提问，随即停止回复 | 前台请求和本地会话 ID 各自独立。停止只发给前台请求，后台仍能输出计划并提出审批。使用模拟原生命令 | [组件测试](../apps/frontend/src/components/agents/AgentsWorkspace.native-sessions.test.tsx) |
| 后台占用写入工作树 | 同树前台读取被拒绝，独立基线允许读取。结束前台请求后，后台写入仍受保护 | [原生会话测试](../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs) |
| 领取后、启动前暂停并立即恢复 | 暂停事务收回尚未启动的领取。旧租约不能启动或提交结果，新领取可继续。在途步骤仍可结束 | [队列存储](../crates/snapshot-store/src/pipeline_store.rs) |
| CLI 准备期间暂停 | 队列拒绝启动时，计划不显示运行中，也不消耗派发次数。重新领取启动后仅记一次 | [原生启动](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline.rs)及[时序测试](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/collaboration/live.rs) |
| 验收条件另有附加验证 | 前端按后端顺序展示两条证据。仅提供目标的 L4 任务从原生结果读取已展开的条件，避免重复追加。变更后的旧证据不能通过 | [验收测试](../apps/frontend/src/components/agents/task-acceptance.test.ts) |

## 真实模型与受控后台写入

测试在临时 Git 仓库运行。主目录的 `payments.py` 用随机字段去重，重复调用返回 `False`。首页工作树中同名函数始终返回 `True`。测试将一条已审批的实现步骤置为运行中，写入草稿，在真实 Codex 回答前不允许完成。模型以只读、临时会话运行，未指定固定模型版本。提示中没有提供随机字段及正确返回值。

| 第二次运行的观测点 | 相对发送时间 |
| --- | ---: |
| 发送只读问题 | 0 秒 |
| CLI 解析器首次收到非空文本 | 7.35 秒 |
| CLI 正常退出，回答包含正确随机字段和重复调用结果 | 17.98 秒 |
| 核对主目录提交及指纹未变，确认队列仍在运行后，放行后台并完成 | 18.03 秒 |

首次运行在 17.92 秒得到正确回答。第二次增加首次文本计时。两次均通过。后台由 Rust 测试控制，队列中的引擎名仅用于测试数据。没有启动第二个模型，时间差由测试放行顺序决定，不能从中推算实际吞吐量。测试直接调用 CLI 和队列，桌面路由与工作树互斥另有分层测试。

## 回归与复核

| 范围 | 命令 | 本次结果 |
| --- | --- | --- |
| 队列存储 | `cargo test -p snapshot-store --lib pipeline_store` | 25 通过，1 忽略 |
| 桌面智能体 | `cargo test -p nodalstudio-desktop --lib commands::agent_ --quiet` | 125 通过，7 忽略。需要本机 MCP 回环端口 |
| 真实只读 CLI | `cargo test -p nodalstudio-desktop --lib live_lead_during_background_work -- --ignored --nocapture` | 单独执行通过。需要已登录的 Codex CLI |
| 前端智能体 | 在 `apps/frontend` 运行 `pnpm exec vitest run src/components/agents --maxWorkers=3` | 32 个文件，315 通过，1 跳过 |
| 前端静态检查 | `pnpm typecheck` 及本次改动的四个 TypeScript 文件 ESLint 检查 | 通过 |

## 下一阶段仍需验证

- **工位不足**　现有存储测试验证了项目和引擎限额。前台对话、独立评审和执行队列还需统一计算容量。满载时必须显示等待原因并支持撤回，避免把排队算作已回答。
- **空项目**　现有组件测试覆盖无 Git 提示与初始化后刷新。新讨论入口应支持先聊、先存文档。初始化与建树需要单独验证，不能仅依赖提示词限制写入。
- **完整桌面路径**　在应用内让真实执行模型持续写入，使用独立 Lead 回答另一议题，并测试停止前台、切项目和窗口重开。新议题路由、独立方案评审、文档回读与版本确认尚未接入。
- **换版和交付**　普通暂停只控制派发。持久冻结、原子换版、重启去重和稳定验收编号仍是 M3 开放试用前的条件。
