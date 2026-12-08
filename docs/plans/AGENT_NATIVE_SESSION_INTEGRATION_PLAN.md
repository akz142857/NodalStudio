# Agents 升级方案｜接续原生对话，收口到代码与数据库验收

2026-12-08 修订。实现基于 `df80fee`，适用于可运行本机 CLI 的桌面版本。Mac App Store 版沿用交接说明与工作树路径入口。第 6 节定义发布验收，第 7 节记录当前分支的实测范围。[现有工作台方案](AGENT_WORKSPACE_DESIGN.md) · [桌面执行入口](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs)

**主线已有基础。** 提交 `ff8541b` 已为新运行写入可选的 `worktreePath` 和附件证据摘要 `attachedEvidenceSummaries`，并支持从运行记录打开对应工作树的改动。实施时直接复用这些字段和跳转入口。旧运行可能缺少路径，迁移按第 5 节处理。

## 1. 产品定位与首版范围

Nodal Studio 帮开发者判断一次改动能否验收。比如 Agent 修改了迁移脚本，用户可以回到任务所在工作树看 diff 和测试结果，再用 Model 里同一数据源的前后快照核对实际表结构。用户只想接着聊时，也可以直接恢复原会话，任务和数据库证据均为可选。[产品定位](../../README.md) · [任务与证据设计](GITHUB_TASKS_INTEGRATION_PLAN.md)

**同项目打开时会发生什么？** 在 Code 打开 NodalStudio 后，同一份本地仓库及其 linked worktree 中、同一配置档下的受支持 Codex 对话可出现在 Agents。两个独立 clone 即使同名、使用相同远端，也各自管理。打开目录只建立浏览范围。用户选中一条对话并确认接续后，才在原目录向该原生 ID 发消息。原生客户端可在交接后继续使用这个 ID。Claude Code 和 Antigravity 在本版可接续 Nodal 已记录的会话，从各自客户端新开的对话不会仅凭项目名自动关联。跨引擎移交使用同一任务下的另一条会话。

| 设计取舍 | 在 Nodal 中的归属 |
| --- | --- |
| 借鉴 Orca 截图里一眼可见的待处理数、最近活动和子会话关系 | 项目先展示主智能体和各专业智能体；同一智能体的子会话按最近活动排序。列表可标记待审批，用户在已有的顶部 Agent Hub 或 Mission 作答。任务详情关联写入与审查会话。 |
| 角色与 Bot | 每个项目有一个 Lead 和多个专业智能体。每个智能体保存自己的头像、职责、引擎、模型和权限，项目的「+」添加智能体，智能体下的「新建会话」创建独立对话。Slack 派活、定时巡检、Bot 记忆维护、手机审批与远程执行留给独立产品决策。 |
| Plan 与 Goal | Mission 显示 Nodal 的任务目标和编排计划。要操作某个引擎自己的 Plan、Goal 或交互命令，可在其支持的版本、配置和终端界面接续。两边分别保存状态。 |
| PR、CI 与历史 | PR 与 CI 进展沿用 Code → Tasks。Agents 仅保存设备本地索引，按需读取原生历史；外部对话发现的首个发布点只覆盖 Codex。 |

## 2. 界面与交互

在 Code 打开项目后，Agents 左栏首先显示项目团队。主智能体置顶，卡片显示头像、职责、引擎与当前配置的模型。点击卡片展开该角色的会话。工作树范围和分页作用于子会话，空会话的智能体也能访问。外部工具里发起且尚无角色归属的对话，以及归属已失效的历史记录，可从「其他项目会话」找回。对比运行仍有独立入口。

下图以一个数据库迁移任务为例。对话 ID 标记一段历史；Lead 和专业智能体各自的角色 ID 标记由谁执行。

主智能体沿用已有的直接回答、自动判断和编排三种模式。进入编排时，Lead 拿到本项目可用专业智能体的职责、权限、引擎和模型，按计划派发。需要人工批准的写入步骤继续由用户批准。两条 Lead 会话共用主智能体身份，各自携带发起会话 ID，用于匹配委派事件。直接打开专业智能体的会话时，由该角色按自己的配置处理请求。

```mermaid
flowchart LR
  project["NodalStudio · 项目团队"]
  lead["★ 长眉道长 · 主智能体<br/>Codex · 统筹设计、计划与委派"]
  reviewer["数据库审查员<br/>Claude Code · 核对迁移"]
  external["其他项目会话"]
  project --- lead
  project --- reviewer
  project --- external
  lead --- plan["订单表迁移计划"]
  reviewer --- review["新增索引审查"]
  external --- preview["原生 Codex 对话 · 只读预览"]
  plan -->|委派只读步骤| reviewer
  review --> mission["Mission · 审批与验收证据"]
  preview -->|继续此对话| cwd["原工作树及目录"]
```

从本机聊天转入绑定终端时，输入权随之转移。任务操作集中在 Mission；用户只预览历史时，可以一直停留在中栏。[会话列表](../../apps/frontend/src/components/agents/ConversationList.tsx) · [详情栏](../../apps/frontend/src/components/agents/AgentRightInspector.tsx)

### 核心交互约定

- **项目 → 智能体 → 会话。** 每个智能体可独立选择本机 CLI 引擎和模型。卡片保留职责，即使有新消息也能看出分工。角色下新建的会话共享该角色配置，各自保存历史、草稿和原生 ID。点角色头像或工牌可查看资料。搜索命中子会话时展开对应角色。
- **既有能力自然归宿**：
  - **Compare Run**：同基线派生的 2–3 个候选工作树会话在列表中折叠为一条对比项，清理未采用工作树后仅保留对比摘要，不残留多条失效会话行。[并行比方案设计](AGENT_WORKTREE_AND_COMPARE_PLAN.md)
  - **GitHub 任务记录**：既有以 `gh-issue-N` / `gh-pr-N` 形态建成的专用记录，归入对应任务下的会话展示，不再作为顶层角色。
  - **未安装或离线。** 列表保留本地摘要和上次更新时间。缓存中有可读正文时展示对应内容和覆盖范围，只有摘要时提示「当前仅有摘要」，并说明恢复原生读取器后可查看历史。
- **预览、接续与内置终端互斥**：
  - 外部发现的会话先打开只读预览。读取器可用时加载最近轮次，预览和刷新产生零模型回合。用户点「继续此对话」后，输入区显示已核实的原始目录和当前分支；后续执行使用该目录。
  - 由 Nodal 本机发起且无外部并发活动的活跃会话，切回时可直接继续输入，减少日常切换摩擦。
  - 在只读预览态切入内置 `Terminal` 视同取得本机写入权，需先通过目录、策略与占用校验；内置终端运行期间，聊天视图锁定为只读旁观，避免双写冲突。
- **右栏聚焦 Nodal 差异化**：复用现有 `AgentRightInspector` 的 `Mission` / `Context` 双标签结构，不新增原生 Plan/Goal 控件。顶部放置轻量的会话来源条（引擎、实际工作树、「在 Code 查看」「在内置终端打开」）；`Mission` 承载关联任务、验收条件、编排计划、审批卡与「代码 + Model + 测试」证据包；`Context` 保留并突出数据库表/视图挂载（`nodal_db`）、工作区变更文件、托管 worktree 引导与 Browser Bridge（`nodal_browser`）。[右栏结构](../../apps/frontend/src/components/agents/AgentRightInspector.tsx)
- **审批入口。** M1 沿用顶部 Agent Hub 和 Mission 的批准、答复流程。若后续给角色或子会话增加可交互的待审批徽标，再以同一决策 ID 定位现有审批卡。跨窗口重复答复及已决结果持久化单独验收。[顶部 Agent Hub](../../apps/frontend/src/components/agents/TopbarAgentHub.tsx)

### 与原生客户端的轻量交接

| 用户动作 | 界面反馈 | 系统行为 |
| --- | --- | --- |
| 切到「本项目全部工作树」 | 每行显示分支/工作树，选中项始终标明实际目录 | 仅扩展浏览范围；恢复前校验原目录存在且已授权，目录已移除时展示仍可读取的历史或摘要，并提供另开对话入口。 |
| 已确认原目录，需要原生高级命令 | 在内置终端接续，或复制恢复命令，在相同配置档的原生终端执行 | 原生客户端决定该版本可用的命令。Nodal 只提供可验证的接续入口。没有可验证原目录时，保留预览和新建入口。 |
| 交给另一引擎只读审查 | 任务下出现第二条会话，可在两条之间切换 | 用户预览待传递的摘要、验收条件、工作树、提交和选定产物；来自外部会话的摘要包裹在 `<untrusted_*>` 数据围栏内，不自动附带未勾选的本地敏感文件。 |
| 原生客户端正在运行，或接续被拒绝 | 展示仍可读取的历史或摘要、具体错误或最后刷新时间，并提供刷新 | 仅在引擎可证实外部占用时提示占用，不臆测状态；已有 Nodal 运行可在原入口取消。 |

## 3. 会话身份与任务验收

### 3.1 修复会话主键与仓库身份

升级前，聊天列表按项目加载 `agent_run` 后仅按 `roleId` 筛选。续聊键拼接仓库、工作树、角色和引擎，并存于上限 120 条的 WebView `localStorage`。这会让同一角色在两棵工作树中的历史混杂，也可能令早期会话失去原生 ID。升级后按本地会话 ID 查询运行、草稿和原生绑定。[会话列表与续聊调用](../../apps/frontend/src/components/agents/AgentsWorkspace.tsx) · [运行记录存储](../../apps/frontend/src/components/code-view/agents/agent-storage.ts)

升级后的核心实体边界：
- **会话（`localSessionId`）** 成为聊天主键，记录所属仓库、实际工作树、引擎与原生 ID。
- **智能体（`AgentRoleRecord`）** 是项目中的执行者，拥有职责、头像、模型和权限。Lead 在自动或编排模式下规划、派发和汇总工作。专业智能体执行自己的步骤，原生导入的普通会话保留独立身份。
- **任务（`AgentTaskRecord`）** 持有目标、验收条件、关联工作树与多引擎验收证据；一个任务可挂接多条不同引擎的会话。

**工作树与目录安全匹配：**
1. **稳定仓库身份键**：复用 Code 的 `repoKey` 与工作树列表，同时引入基于规范化 `git_common_dir`（结合卷/inode 标识）的**本地仓库身份键**。由于现有 `Project::open` 仅按当前目录计算 `repo_key`，直接把 linked worktree 当项目打开会算出不同键值；改用 `git_common_dir` 锚定后，相同远端的两个独立克隆天然隔离，同仓库的任意 worktree 无论从哪个入口打开都稳定归属同一项目。普通文件夹项目按规范目录与卷/inode 匹配。[Code 工作树逻辑](../../apps/desktop/src-tauri/src/code_view/review.rs)
2. **按原始目录归类。** 为覆盖从 `apps/frontend` 等未知子目录发起的对话，按更新时间分页读取本机线程摘要，再在桌面后端按规范路径组件匹配本项目的工作树。一次扫描至多检查 250 条摘要，找到 50 项或达到扫描上限即返回，较早的会话可通过「加载更多」继续发现。用户选中后才读取历史页。原始 `cwd` 供续聊，所属工作树根供 Code 查看 diff。[读取器](../../apps/desktop/src-tauri/src/commands/native_codex_reader/mod.rs) · [Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)
3. **单独校验执行授权。** 仓库归属只决定是否列入项目。现有 `authorized_project_root` 核对活动项目或已保存项目的根目录及其子目录。同仓库的外置 linked worktree 可以出现在列表里，启动聊天或终端前仍须核实原始 `cwd` 存在且位于已授权根下。未授权时可通过 Code 现有的打开项目流程授权该目录，再重新校验。目录消失时保留可读记录，界面明确提示无法在原目录接续。[后端目录校验](../../apps/desktop/src-tauri/src/code_view/review.rs)
4. **同路径重建。** 保存首次确认的工作树身份。即使新树复用了相同路径和分支，刷新列表也保留旧绑定；旧会话只供查阅。能取得原生创建时间时，还可识别创建于当前检出之前的对话。历史记录可能已经丢失的原生 ID，只有在另有证据时才能恢复。[工作树身份](../../apps/desktop/src-tauri/src/commands/local_agent_sessions.rs) · [索引的更新规则](../../crates/snapshot-store/src/local_agent_sessions.rs)

### 3.2 任务工作树与多引擎验收

**一个任务绑定一棵工作树。** 负责人可以在 `main` 查看进展。为任务选择或创建工作树 B 后，从 B 建立计划和执行上下文。写入、只读审查、测试和中断恢复都使用 B。沿用 `ApprovedPlanSnapshot.worktree_path`，让审批、锁、前后指纹和断点恢复校验指向同一已批准目录。需要比较独立实现时复用 Compare Run 的候选工作树。[编排器](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs) · [工作树与 Compare Run](AGENT_WORKTREE_AND_COMPARE_PLAN.md)

以数据库迁移为例，Claude 在 B 修改迁移文件，Codex 在 B 只读审查。用户从任务打开 B 的 Git diff，查看测试结论、目标提交及未提交改动的指纹。若需验证实际结构变化，用户在 Model 选择**对应数据源的迁移前后快照**，再把差异附入任务。当只有迁移文件或缺少可比快照时，保留 Git 证据并显示「数据库侧待验证」。代码、差异或选定快照变化后，相应证据标为待复核。[GitHub 任务与验收证据方案](GITHUB_TASKS_INTEGRATION_PLAN.md)

## 4. 各引擎的支持范围

基线核对版本为 Codex CLI 0.173.0、Claude Code 2.1.311 与 agy 1.5.21。发现与预览优先使用本机引擎提供的读取接口，桌面包沿用现有 Rust 和 CLI 依赖。安装版本缺少所需的读取接口时，提示缺少哪项能力，保留该版本可用的 CLI 操作及本地摘要。

| 引擎 | 发现与轻量预览 | 接续与执行边界 |
| --- | --- | --- |
| **Codex（M1）** | 用本地 App Server 的 `thread/list` 发现摘要，覆盖 `cli`、`vscode`、`exec`、`appServer`，按第 3.1 节归类。点选后用 `thread/turns/list` 分页读历史。 | 发送沿用 `codex exec resume <ID>` 和现有 CLI 驱动提供的 MCP、沙箱及授权策略。读写使用同一本机配置档。刷新以原生 turn/item ID 合并，并发保护围绕实际发送和终端执行生效。[协议](https://learn.chatgpt.com/docs/app-server) · [CLI 驱动](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs) |
| **Claude Code** | 可在列表找回 Nodal 保存的会话。外部会话列表与最近消息分页须另行验证读取方式、运行时和配置档隔离。 | 已知 ID 可沿用 `--resume <id>`。现有只读运行可用 `--permission-mode plan`；交互规划由 Claude Code 提供。[会话接口](https://code.claude.com/docs/en/agent-sdk/sessions) |
| **Antigravity** | 保留 Nodal 发起的会话。ACP 外部发现及 App 导入副本在需要时单独评估。 | 本机 `agy 1.5.21 --help` 明示 `--resume` 是 `--conversation` 的别名，现有参数有效。强制只读审查沿用当前能力校验。[交互终端命令](../../apps/frontend/src/components/agents/agent-cli-command.ts) |
| **OpenCode** | 仅索引 Nodal 本机创建的会话，暂不做外部发现。 | 沿用 `opencode run --session <id>` 与内置 `Terminal`。 |

Codex App Server 已公开线程目标的读取与更新接口，也允许分页读取历史；本版只接入历史读取。打开同一线程时，Goal 仍由支持它的原生客户端管理。Claude 的 plan 权限模式用于限制某一回合的操作，Mission 的审批和任务状态仍由 Nodal 保存。Antigravity 的核对范围是本机 `agy` 命令行，IDE 中的计划与工件仍在原客户端使用。[Codex App Server 方法](https://learn.chatgpt.com/docs/app-server) · [Codex CLI 恢复命令](https://learn.chatgpt.com/docs/developer-commands?surface=cli)

**离线与组织策略。** 处于 `offline_mode` 或组织策略禁用远端 AI 时，界面读取设备上的 SQLite 摘要、本机运行记录和仍在内存中的历史页。此时不会启动 Codex App Server，其启动行为由安装版本决定。「继续此对话」、绑定终端和新回合均经过现有策略校验。在线预览的「零模型回合」指只发起历史读取。[读取入口](../../apps/desktop/src-tauri/src/commands/native_codex_reader/mod.rs) · [策略校验](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs)

## 5. 本地存储、同步隔离与平滑迁移

| 数据 | 存放与约束 |
| --- | --- |
| 原生会话索引与关联表 | 仿照 [orchestrator_store.rs](../../crates/snapshot-store/src/orchestrator_store.rs) 独立建设备本地 SQLite 表（`local_agent_sessions`、`local_agent_session_links`，不写入 `workspace_records`）。记录 `localSessionId`、引擎、配置档、原生 ID、来源、标题、实际目录、仓库/工作树身份、最后活动时间，以及可选的任务、角色与 Compare Run 分组 ID。唯一约束覆盖「引擎 + 本机配置档 + 原生 ID」。同时在 `sync-engine` 出站清洗层将 `localSessionId`、`providerSessionId`、`worktreePath`、`nativeProjectId` 列入剥离黑名单（fail-closed 双保险）。[同步实体处理](../../apps/desktop/src-tauri/src/connection_sync/entity_codec.rs) |
| 历史预览与运行记录 | 持久化摘要、更新时间和分页游标。可用的本机读取器按需返回最近一页，Nodal 已保存的运行正文或仍可读取的本地预览可直接展示。游标只能定位原生历史，不能重建正文。读取器不可用时，已看过且本地有正文的会话展示可用片段，仅发现过的会话展示摘要；重启后按实际保有的数据降级。按原生 turn/item ID 合并，可核实的本地回合才与其关联。 |
| 运行与决策 | 聊天、内置终端、Lead 和 Specialist 按同一本机配置档与原生会话串行执行。发送结果不确定时先查询回合，无法确认则提示用户处理，避免自动重发。首版复用现有批准、答复接口；多入口决策回执的持久化另行交付。[编排决策类型](../../apps/frontend/src/components/agents/agent-orchestration.ts) · [运行状态订阅](../../apps/frontend/src/components/agents/state/agent-turns-store.ts) |

**三步幂等迁移（升级既有数据）：**
1. **启动快照**：升级后首次启动应用即把 `PROVIDER_SESSIONS_STORAGE_KEY` 原文一次性转存至 SQLite 本地迁移暂存表，避免全局 120 条上限在打开旧项目前被覆盖。
2. **按项目认领**：首次打开各项目时，用已知项目、目录、角色和引擎重建旧映射键（不按冒号拆分，兼容 Windows 盘符与路径冒号），在同一事务中幂等写入并登记迁移结果；完成校验前保留旧映射，并支持按引擎开关回退。
3. **按证据归属历史运行。** 优先使用运行自身保存的 `worktreePath`，再核对同一配置档的原生会话记录，或可证明在运行当时有效的任务与工作树绑定。仅有任务当前的 `deviceWorktreePath`、相同分支名或当前只剩一棵工作树，都不足以推定历史归属。证据不足或相互冲突时，保留为只读「项目历史运行」，禁用从该条记录直接续写。GitHub 的 `gh-issue-N` / `gh-pr-N` 记录沿用对应仓库的任务引用。

## 6. 三阶段交付与验收

| 阶段 | 主要改动 | 退出条件 |
| --- | --- | --- |
| **M0 · 可恢复的会话身份** | 把会话绑定保存在设备本地，保全旧映射，按证据迁移；用本地会话 ID 区分同一角色的多条对话。复用主线已有的运行工作树字段。 | 重启、重复迁移后均可按原生 ID 定位。删除旧工作树后不误绑，独立克隆之间不串线，本地路径及会话标识不进入同步或分享。 |
| **M1 · Codex 接续与 Code 验收（首个发布版）** | 交付当前项目的智能体卡片及各自的会话列表、零模型回合预览、现有 CLI 的接续和终端互斥、按需刷新，以及从所选会话打开其工作树 diff。 | 只安装 Codex 即可完成下表的 M1 验收。Claude、Antigravity、OpenCode 的新增适配、App Server 执行回合的动态 MCP 注入、审批回执持久化分别评估。 |
| **M2 · 任务工作树与验收证据** | 给普通任务绑定一棵工作树，在该目录建立计划和运行。将实际 diff、测试及可选的数据库快照差异接回任务，复用现有的 GitHub 本地派活、Draft PR 和 Compare Run。 | Code 停在 `main` 仍能查看任务树 B 的审批、差异和证据。中断恢复核对 B 的指纹；源代码或快照变化后，旧证据提示待复核。 |

### 发布验收用例

| 阶段与场景 | 可观察结果 |
| --- | --- |
| M1 · 主智能体与多个专业智能体 | 主智能体置顶。各卡片分别显示职责和模型。展开某个智能体可新建或找回它的会话。Lead 子会话发送时，编排请求带 Lead 角色 ID、当前会话 ID 及专业智能体各自的模型。专业智能体自行对话及未关联角色的原生会话走普通执行路径。 |
| M1 · 原生双向接续 | 原生 Codex 在工作树 B 的 `apps/frontend` 创建 A 并发第一条消息。在 Nodal 打开 B，或从主工作树切到「本项目全部工作树」，均能找到 A。预览产生零模型回合。在原始子目录续发第二条；原生端在 A 中看到后发第三条。回到 Nodal 刷新两次，三条消息按序各出现一次。「在 Code 查看」打开 B 的 diff。 |
| M1 · 发现与执行授权 | 对同仓库两棵仓库外的 linked worktree，分别准备已授权和未授权的目录。两者可按项目发现，仅已授权目录可执行。另一棵通过 Code 打开授权后，须重新校验方可接续。同名独立克隆的记录不出现在列表中。 |
| M0/M1 · 历史工作树已删除或同址重建 | 在临时工作树运行任务后移除该树。只剩 `main` 时，能证实旧树的记录显示原归属，证据不足的旧运行留在只读项目历史。即使按原路径和分支重建工作树，刷新、重启或重复迁移仍保留旧绑定。 |
| M1 · 离线、卸载与并发 | 读取器不可用时分别打开两个会话：一个已看过且本地仍有正文，能看可用片段；一个仅发现过，能看摘要及原因。离线模式下预览零外网请求。终端占用时聊天只读，发送结果不明时连续刷新不重复执行。 |
| M2 · 同一任务树上的数据库核验 | 从 `main` 发起任务，在 B 实现、只读审查并测试迁移，关联证据指向 B 的提交或指纹。选中同一数据源可比的前后快照后能附上 schema 差异；只提供迁移文件时显示 Git diff 和「数据库侧待验证」。 |
| M2 · 既有交接入口 | 从 Code 的 GitHub Issue/PR 派活入口找回已关联的本地任务及证据。Compare Run 继续使用候选工作树，清理候选后仍可查看对比摘要。 |

**性能基线。** 用空项目、1,000 条摘要的项目和长会话分别记录列表首屏、首个可用历史页与发送到首个事件的耗时。列表和历史分页加载。热缓存首屏 P95 的初始观察目标为 300 ms；冷启动及跨目录扫描单独计时。第 7 节给出开发机采样和测量边界。

首个发布点是 **M0 + M1 的 Codex 路径**。M2 建立在同一任务工作树上。外部事件触发的无人值守派活属于单独的产品决策。

**后续引擎的准入条件。** 若要把 Claude Code 或 Antigravity 外部发现列入新版本，先用独立配置档完成第一个 M1 用例，再验证同名 clone 隔离、卸载后的只读状态和分发包依赖。达标前继续提供已有会话和终端入口。Orca 的连接器、后台调度与手机端各需独立的用户场景和验收条件。

## 7. 实施与复核记录

实现基于 `df80fee`。在 Code 中打开仓库，进入 Agents，默认看到项目智能体；展开角色后可查看当前工作树中属于它的会话。要接续另一工作树子目录中的 Codex 对话，切换到「本项目全部工作树」，展开相应角色或「其他项目会话」并打开预览，点「继续此对话」。右侧「在 Code 查看改动」打开工作树根目录的 diff。创建普通任务、选择工作树及交给其他引擎审查的入口在 Mission。

| 场景 | 已验证的行为与复核入口 |
| --- | --- |
| 本机身份与旧数据 | SQLite 重启后能取回会话。带冒号的旧键可重复迁移，无法证实归属的旧运行可读。独立克隆、嵌套仓库和同仓库的 linked worktree 有不同的匹配结果。从另一个工作树单独打开项目，也能按原运行所在的 Code 记录读取正文。[存储及其测试](../../crates/snapshot-store/src/local_agent_sessions.rs) · [项目范围与执行校验](../../apps/desktop/src-tauri/src/commands/local_agent_sessions.rs) |
| 主智能体与团队 | 界面回归使用不同模型的 Codex Lead 和 Claude Code 审查员，核对两张角色卡、独立子会话、角色职责、发送参数及编排名单。Lead 事件按发起会话标识关联。另有独立的后端测试覆盖计划、人工审批、派发与恢复。[团队及发送回归](../../apps/frontend/src/components/agents/AgentsWorkspace.native-sessions.test.tsx) · [编排器测试](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs) |
| 原生 Codex 接续 | 独立临时配置档与本机模拟模型完成三轮真实 CLI 执行。六条消息按序可读，六次额外历史读取产生零模型请求。在仓库根目录运行 `python3 Scripts/verify_native_codex.py` 可复现。[原生验证脚本](../../Scripts/verify_native_codex.py) |
| 桌面交互 | AgentsWorkspace 组件测试覆盖按工作树筛选、原目录与原生 ID 发送、两次刷新去重和跳转到 B 的 diff。同一角色在 B 上的两条会话各自保留输入草稿；重新打开后可先看最新消息，再回到上次阅读位置。离线检查分别覆盖已有正文与仅有摘要的记录。桌面 IPC 使用测试替身。[界面验收](../../apps/frontend/src/components/agents/AgentsWorkspace.native-sessions.test.tsx) |
| 任务与证据 | Mission 从主树选择 B，查看 B 的改动。编排器使用 B 的批准计划和恢复指纹。数据库结构证据要求同源、可比的两次实际捕获，单独的 SQL 文件只提供 Git 证据。[任务界面用例](../../apps/frontend/src/components/agents/TaskMission.test.tsx) · [快照证据用例](../../apps/frontend/src/components/agents/task-evidence.test.ts) · [编排与恢复](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs) |
| 从 B 单独打开项目 | 即使 Code 为 B 生成独立的项目键，也能找回原任务及 Compare 组。任务归属无法核实时阻止继续执行。清理候选工作树后保留其差异摘要，其余候选仍可切回对话。[项目入口回归](../../apps/frontend/src/components/agents/AgentsWorkspace.native-sessions.test.tsx) · [对比结果](../../apps/frontend/src/components/agents/compare/AgentComparePanel.test.tsx) |

**验证环境。** 以上结果来自 macOS 开发机。原生接续使用真实 Codex CLI、临时 Git 工作树和本机模拟模型。数据库验收测试使用快照样本；GitHub 派活和 Draft PR 使用测试替身。签名安装包中从 Code 打开项目、进入 Agents、接续后跳回 diff 的完整桌面操作，仍需随发布在目标平台抽验。

原生会话接入阶段在 Node 24.22.1 下通过前端构建、类型检查和 lint。该阶段 233 个前端测试文件共通过 1,897 项，2 项跳过。Rust 库测试中桌面端通过 494 项，15 项默认忽略；本地存储通过 72 项，同步通过 21 项。该阶段另外启用了真实 Codex 读取器用例，并编译了 Mac App Store 变体。

团队侧栏修订后，35 项前端定向回归、18 项后端编排器测试和 73 项本地存储测试通过。双引擎用例使用模拟 CLI，检查 Lead 与专业智能体实际收到的调用参数。全量前端测试另有 1 项终端剪贴板提示用例失败。

**性能观测。** 在同一台开发机上，`python3 Scripts/verify_native_codex.py --benchmark` 使用临时配置和回环测试模型。原生列来自接入阶段的一次冷进程采样。界面列为团队侧栏修订后 20 次热缓存测量的 P95，分别从挂载到主智能体卡片可见、从点击会话到最近回复可见。界面测量使用模拟 IPC，只计到 DOM 更新。

| 场景 | 原生发现 / 首历史页 / 发送至首个 CLI 事件（ms） | 热缓存团队首屏 / 首历史页（ms） |
| --- | --- | --- |
| 空项目 | 49.9 / 24.8 / 31.4（创建首条会话后测历史） | 41.6 / 无历史 |
| 1,000 条摘要 | 386.7 / 23.2 / 37.1 | 39.4 / 21.5 |
| 200 轮长会话 | 50.2 / 24.1 / 36.9 | 39.7 / 22.4 |

**并发边界。** Nodal 的聊天、委派和绑定终端按同一引擎、配置档和会话互斥。实测 Codex 0.173.0 有时会将另一个 CLI 正在执行的线程报告为 `notLoaded`。界面只在引擎报告活动回合或已有 Nodal 写入者时提示占用，外部客户端仍需交接后再继续输入。

**历史可读范围。** 工作树彻底删除后，纯外部会话能保留已发现的本机摘要。原生读取器需要核对目录归属，此时可能无法重新加载正文。Nodal 已持久化的运行内容仍可查看；内存中的预览随应用退出释放。

**引擎范围。** Claude Code 2.1.311 的本机帮助确认了 `--resume` 和 `--permission-mode plan`。`agents --json` 和后台日志各有自己的可见范围；完整历史分页由官方 Agent SDK 提供。本版保留 Claude、Antigravity、OpenCode 的既有执行入口，外部会话发现交付在 Codex。排查迁移问题时可用设备环境变量 `NODAL_AGENT_LEGACY_ENGINES` 指定回退的引擎，例如 `codex,claude_code`，重启后生效。[Claude 会话接口](https://code.claude.com/docs/en/agent-sdk/sessions)

**视觉参考存档。** 第 2 节展示当前的团队层级。旧稿记录了会话平铺和原生能力面板的设计演变。[会话平铺稿](../resource/agent-native-sessions-mission-preview.png) · [初版效果图](../resource/agent-native-sessions-preview.png) · [原工作台截图](../resource/Agent.png)
