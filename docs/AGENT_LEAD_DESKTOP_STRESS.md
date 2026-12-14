# 主对话默认入口与桌面故障验收

2026-12-14 · macOS arm64 · Community 调试版 · [开发方案](plans/AGENT_LEAD_WORKSPACE_DEVELOPMENT_PLAN.md) · [M4 受控测试](AGENT_LEAD_M4_ACCEPTANCE.md)

## 用户路径

选择项目后进入「主对话」。项目加载期间显示加载状态，等待项目路径确定后再读取偏好。打开对话本身不会启动模型、创建任务或初始化 Git。通过顶部「任务看板」切换到原流程，手动选择会按仓库和项目根路径保存。已有明确偏好的项目继续按原选择打开。仅对支持主对话的原生 Community 工作区生效。

## 实机记录

使用独立应用标识、临时 Git 项目、真实调度器与已登录的 Codex 0.173.0、Antigravity 1.5.30 和 Claude Code 2.1.332。正常调用使用各 CLI 默认模型，启动记录未指定具体型号。故意失败的调用指定不存在的 Codex 模型。两轮并行测试共四个任务，最终逐字节检查输出，原项目无输出文件。两轮均取得两份独立 APPROVE、通过的项目测试及 verified 交付状态。

| 场景 | 实测结果 |
| --- | --- |
| 首轮并行，79.33 秒 | Alpha 的实现切至 Antigravity，Beta 的审查切至 Claude Code。两个窗口相隔 46 毫秒争抢唯一 Claude Code 工位，只有一个请求获准并答对项目标记 |
| 复测并行，102.24 秒 | 两个任务的有效写入进程重叠约 11.26 秒。后台写入期间切到另一仓库，原项目失去当前主对话身份，另一仓库没有这些步骤。切回后继续完成交付 |
| 复测 Alpha | Codex 模型不可用，Antigravity 完成实现，本地测试通过，Codex 独立审查通过 |
| 复测 Beta | 基线通过。第一次写入故意输出 DRAFT，本地测试识别为 regression。Codex 完成 nodal-replan，第二次写入修正为 beta 加换行，重测通过。Codex 审查模型不可用，Claude Code 接手并通过。全程沿用一个任务和计划 |
| 复测窗口争用 | 两次请求相隔 22 毫秒。主窗口用时约 5.58 秒答对项目标记，另一窗口收到 lead_busy。这里验证原生工位限制，界面排队、重试和撤回另由组件测试覆盖 |
| 写入后进程退出 | Codex 写入 restart.out 且仍在运行时，专用应用立即以 73 退出。重开同一配置后只存在一次写入尝试，状态变为 interrupted。检测到工作树已改变，恢复预览要求重新批准，旧授权重试被拒绝 |

复测任务分别为 `lead-36a90f7a-6136-4cde-8ee0-c5d31cb5f6e9` 和 `lead-fa5aca78-bae7-47b4-b7c5-7a7967d325ea`。中断任务为 `lead-ae55eb8f-196a-4ed4-92e3-18ac8f651528`。

## 交互性能

每轮在 WebKit 中挂载主对话和议题列表，准备 100 个议题和 10,000 轮缓存问答。后台有步骤运行时切换并发送 40 次。通过两次 requestAnimationFrame 计入一次绘制机会并检查实际 DOM。首轮本地回显和缓存议题切换的 P95 分别为 34 和 33 毫秒，复测分别为 67 和 68 毫秒，低于 200 和 300 毫秒目标。复测结束等待写入队列完成，未报告保存失败。

计时不含模型回复和持久化完成。性能样本使用排队输入，不会向模型发送 40 个问题。真实前台问题由两个窗口另行发出。工作流从固定方案和测试确认凭据开始，经实际本机队列运行。此次未重测用户在界面中起草、保存 Docs 和点击确认的全过程，见 [M3 记录](AGENT_LEAD_M3_ACCEPTANCE.md)。真实应用退出测试运行一次，五轮各中断点的存储测试见 M4。未覆盖其他平台或线上服务完全断网。

## 复测

在仓库根目录运行。使用已登录的三个 CLI、Python 3 和 pnpm，会消耗模型额度。测试仓库保留在系统临时目录便于核查。顺序执行，避免两个应用实例共用同一测试配置。

```sh
pnpm tauri build --debug --bundles app --features lead-desktop-qa --config src-tauri/lead-stress.conf.json
app="target/debug/bundle/macos/Nodal Lead Stress.app/Contents/MacOS/nodalstudio-desktop"
NODAL_LEAD_STRESS=parallel "$app"
NODAL_LEAD_STRESS=crash "$app" || test "$?" -eq 73
NODAL_LEAD_STRESS=resume "$app"
```

并行命令复现含回归的第二轮。若模型跳过故意的错误、窗口没发生竞争或缺少交付证据，验收失败。检查终端中的 ENQUEUED、WINDOWS、HANDOFF 和 STRESS。正常包不加载[压力测试入口](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/stress.rs)或[双窗口页面](../apps/frontend/src/benchmarks/lead-stress.tsx)，没有新增 IPC 命令。

## 回归与预览包

- 智能体及 Docs 前端测试 435 项通过、2 项跳过。新增用例使用全新的查询缓存重开项目，验证默认主对话、无意外调用、切换到看板及切回主对话后的偏好恢复。
- 桌面智能体及工作树测试 157 项通过、9 项忽略。存储测试 118 项通过、2 项忽略。TypeScript、改动范围内 ESLint、Rust 格式、压力测试特性编译和差异空白检查通过。
- 独立预览包 Nodal Studio Lead Preview 已启动，应用标识为 `com.claycosmos.nodalstudio.leadpreview1214`。预览库和压力测试库均通过 SQLite 快速检查，预览库没有压力测试任务或记录。未替换已安装应用。
