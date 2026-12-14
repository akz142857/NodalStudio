# 主智能体工作台 M4 并行与恢复验收

2026-12-14 · macOS arm64 · Community 调试版 · [开发方案](plans/AGENT_LEAD_WORKSPACE_DEVELOPMENT_PLAN.md) · [M3 记录](AGENT_LEAD_M3_ACCEPTANCE.md)

## 使用路径

1. 从项目进入「主对话」，在两个议题分别讨论目标、评审、保存到 Docs 并确认执行。使用不同的受管工作树。要同时工作，项目工位数和实际使用的引擎上限都应允许这两项工作。
2. 当工位已满，新确认的任务保留在等待启动状态。可以继续输入问题、保存草稿或撤回排队中的问题。已经开始的写入不会为对话让出工位，中途改范围应使用「冻结并改稿」。
3. 在失败卡片的「替代任务通过全部验收后归档」中选择替代任务。只展示同项目、相同目标、包含原验收条件的候选项。条件包含附加验证和重复项。仅有同名、关联失败或一段时间无活动都不会自动归档。
4. 新任务的当前修订须通过项目测试和独立审查，逐条验收与当前工作树指纹匹配。未配置项目测试、证据不完整、旧任务仍在运行、存在待决策或已冻结时，保留原卡片。没有匹配项时仍可以手动归档。
5. 在「已归档」中检查本地改动。归档不会删除文件或工作树。证据刷新后若失效，自动归档的旧任务会重新出现。手动恢复会解除本次替代关系，不会重跑任务。

## 调度与恢复规则

- [桌面调度](../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs)和[本机队列](../crates/snapshot-store/src/pipeline_store.rs)在 SQLite 写事务中按项目和引擎核对容量。前台提问、起草、评审、规划与已领取或运行中的步骤共同计数。评审并发量最多为容量减一，只有一个工位时仍可串行评审。排队问题的优先提示每 2 秒续期，窗口停止续期后 6 秒过期。非队列调用的工位租期为 30 秒，每 8 秒续期。
- 一个计划同时只领取一步。路径相同或工作树身份相同且任一方写入时，第二项等待。只有仍有授权、未暂停、未取消且无任何启动记录的 Lead 领取可以在过期后重新排队，沿用步骤与尝试编号。旧租约失效。
- 已开始的写入失联时保留中断状态和工作树占用。按已有恢复流程核查进程及工作树。核查前阻止同树写入和确认替代修订。已完成的步骤不会因重启再次派发。
- [归档状态](../apps/frontend/src/components/agents/pipeline-archive.ts)只持久化明确的替代关系或手动选择，绑定旧尝试及新修订。对已完成的关联目标每 10 秒重新读取交付证据。恢复后不再按旧关联自动归档。

## 测试记录

| 场景 | 实测结果 |
| --- | --- |
| 两个独立的真实写入和两次独立只读评审 | Codex CLI 0.173.0，使用引擎默认模型。两次运行均通过。复测两个写入共 24.76 秒，含评审共 56.41 秒。两个任务在同一临时仓库的独立工作树分别写入 alpha.txt 和 beta.txt，逐字节校验通过。主工作树没有这两个文件，两个审查结果均为 APPROVE |
| 跨引擎返工 | Antigravity CLI 1.5.30 使用 gemini-4-neon 生成 DRAFT。Codex 使用 gpt-6.1-terra 审查并要求修改。第二轮保留 CSV、修正为 READY，复审通过，用时 123.70 秒。测试程序构造返工请求和项目检查记录，两轮写入及只读评审均为真实调用 |
| 写入途中冻结 | 队列测试覆盖正在执行和租约过期两种状态。换版均遭拒绝。其他项目无法解除占用。核查释放后沿用原任务 ID，旧写入结果被拒绝 |
| 并发确认和重开 | 20 轮双连接同时提交同一确认。确认后、领取规划后、绑定工作树后、入队后分别重开 5 次，核对同一任务和同一队列步骤 |
| 进程退出 | 领取后、标记启动后、结果落库后三个位置各 5 次。子进程直接退出，父进程重开数据库并模拟租约过期。每轮恰好一条启动事件，旧租约无法重启或提交结果 |
| 资源竞争 | 测试覆盖同树别名、单工位前台优先与撤回、多个审批完成后的规划限额、评审并发限制及队列与前台同时抢占最后一个工位 |
| 归档 | 9 项测试覆盖同名但未指定、未结束分支、修订和重试、部分验收、过期指纹、待决策、解除关联与重开 |
| 组件性能 | 100 个议题，每个 100 轮缓存问答。模拟唯一工位忙于写入，40 次切换并发送。复测按键至本地回显 P95 为 11.78 毫秒，切换至缓存议题 P95 为 12.74 毫秒，分别低于 200 和 300 毫秒的目标 |

[真实模型测试](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/collaboration/live.rs)使用固定方案和临时 Git 仓库，由测试程序驱动确认、领取、CLI 执行、校验和回写。[进程退出测试](../crates/snapshot-store/src/lead_requests.rs)在存储测试子进程内模拟启动边界，没有终止用户的应用或写入进程。[性能测试](../apps/frontend/src/components/agents/AgentsWorkspace.native-sessions.test.tsx)在 React 和 jsdom 中计时，包含同步 DOM 更新，未计入 WebKit 绘制、磁盘持久化及远端模型响应。

## 本轮回归和打包

- 智能体与 Docs 共 42 个前端测试文件，434 项通过，2 项按条件跳过。上面的性能用例单独运行。
- 桌面智能体及原生项目工作树测试 157 项通过，9 项忽略。上述两个真实 CLI 用例分别运行。
- 本机存储 118 项通过，2 项忽略。TypeScript、改动范围内 ESLint、Stylelint、Rust 格式和差异空白检查通过。Clippy 运行中有函数长度等警告。
- 独立调试包 `Nodal Studio Lead M4 QA.app` 已构建并在后台启动。核对应用标识 `com.claycosmos.nodalstudio.leadm4qa1214`、运行进程和独立数据库，新增工位表存在，SQLite 快速检查通过。未覆盖已安装版本。

## 复测命令

在仓库根目录运行下列命令。真实模型用例需要本机已登录相应 CLI，会消耗模型额度。

```sh
cargo test -p snapshot-store --lib
cargo test -p nodalstudio-desktop --lib -- commands::agent_ code_view::review::tests
cargo test -p nodalstudio-desktop --lib live_parallel_confirmed -- --ignored --nocapture
NODAL_TEST_ENGINE=antigravity NODAL_TEST_WRITER=gemini-4-neon NODAL_TEST_REVIEWER=gpt-6.1-terra cargo test -p nodalstudio-desktop --lib live_review_correction -- --ignored
cd apps/frontend
pnpm exec vitest run src/components/agents src/components/docs --maxWorkers=3
NODAL_LEAD_PERF=1 pnpm exec vitest run src/components/agents/AgentsWorkspace.native-sessions.test.tsx -t '10,000'
```

## 本轮结束时的发布边界

保留现有默认任务看板和项目级「主对话」入口。发布前仍需在隔离的桌面进程中实测写入中断和重启、多窗口争抢、跨项目切换、真实引擎不可用时的自动切换及 WebKit 绘制耗时。本轮未使用 Claude Code 进行真实模型复测。

后续[桌面故障验收](AGENT_LEAD_DESKTOP_STRESS.md)完成上述复测，包含 Claude Code、真实测试回归与自动返工。Community 原生项目默认进入主对话，保留项目已有的看板选择。
