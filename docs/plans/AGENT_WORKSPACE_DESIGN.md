# Nodal Studio 项目智能体工作台方案

2026-12-01 · 修订版（已与统一存储与同步架构对齐） · 待确认进入开发

## 1. 产品定位与首版范围

Nodal Studio 提供本地优先的项目智能体工作台。用户在 Code 里确定任务、工作树和版本，选择模型 API 或熟悉的编码 Agent，把方案、改动、审查意见和测试证据串到同一个项目。对涉及数据库的项目，用户可以附上选定的表结构、关系或 SQL 草稿，让方案和代码审查有明确的数据结构依据。

首版入口提升为顶栏一等公民 **Agents（智能体）** 主模式（与模型 / 数据库 / 查询 / 代码 / 终端并列），提供全宽项目与任务工作台，执行交互沿用模型 API 对话、Terminal 或工具原版界面。首版交付多个 API 连接、项目角色预设、单次启动覆盖、外部工具入口，以及用户主动确认的交接和结果回收。

现有 Code 已支持查看 Git diff、切换工作树、从项目或工作树打开 Terminal。桌面端已有按数据源配置的 OpenAI-compatible 模型调用和系统凭据库接入，可以复用相关传输、凭据和上下文预览能力。涉及数据库结构查询和 SQL 草稿时，项目任务可通过用户选中的结构证据和 SQL 文本接入 Query 工作流。 [Code 入口](../../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx) · [Terminal 工作区](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx) · [AI 设置](../../apps/frontend/src/components/SettingsPage.tsx) · [Query Agent 设计](QUERY_AGENT_DESIGN.md)

## 2. 模型连接与项目角色

| 入口 | 用户配置 | 行为 |
| --- | --- | --- |
| **设置 → 模型连接** | 显示名称、供应商、端点、用户自带 API Key、可选模型 | 可以保存同一家或多家供应商的多个连接，例如「OpenAI 个人」和「OpenAI 团队」。一个连接可供多个模型和角色使用。模型可手动填写，支持列举模型的供应商可以提供选择列表。 |
| **Code → Agents → 项目角色** | 方案、开发、审查、测试，以及各自的运行方式 | 模型 API 角色选择「连接 + 模型」。原版 Agent 角色选择工具，沿用工具自己的登录、模型和权限设置。角色名称描述任务，用户可调整任一角色的运行方式。 |
| **启动任务** | 角色、运行方式、模型或工具、工作树、选定上下文 | 从项目角色带出默认值。覆盖只对这一次有效，保存为项目默认值需要显式操作。启动前展示实际目标和工作目录。 |

| 运行方式 | 首版能力 | 结果来源 |
| --- | --- | --- |
| 模型 API | 在 Nodal 内回复和追问。使用选定文件、diff、表结构或日志，生成方案、审查意见、测试建议与结果分析。 | 供应商 API 的响应。展示供应商与模型，支持取消并标记未完成的响应。 |
| 原版 Agent | 在已选项目或工作树启动本机工具，或打开外部应用。工具按自己的权限读取文件、改代码和执行命令。 | 原版工具的会话和实际运行结果。首版由用户将摘要、备注或日志导入该任务。 |

推荐预设为 **OpenAI、Claude、Gemini、自定义 OpenAI-compatible**。OpenAI 与兼容端点优先复用现有 Chat Completions 传输。Claude 使用原生 Messages API，Gemini 先验证官方兼容端点能覆盖首版所需的基本对话和流式输出。连接测试使用最小测试请求，并在界面表明可能产生 API 费用。 [OpenAI API 服务协议](https://openai.com/policies/services-agreement/) · [Claude Messages API](https://platform.claude.com/docs/en/api/messages/create) · [Gemini OpenAI 兼容接口](https://ai.google.dev/gemini-api/docs/openai)

## 3. 项目交接流程

1. **方案交给 Codex。** 在项目里新建任务，填目标和验收条件。从选定工作树打开 Codex，讨论结束后，把确认过的决定和实施约束存为任务说明。用户也可以改用某个模型 API 继续讨论。
2. **开发交给 Antigravity。** 选择开发工作树，预览并复制任务说明，然后在官方 Antigravity 打开该目录。回到 Code 查看 diff，选定交给下游的版本。
3. **Claude Code 做审查，OpenCode 做测试。** 分别从任务中启动两个角色，共用相同的任务说明修订和目标提交。审查使用当前选定的基准与目标提交，测试使用检出的目标提交。需要写测试代码或产生会影响其他会话的文件时，使用单独的工作树。
4. **结果回到 Code。** 审查条目可关联目标版本的相对文件路径和行号，并支持一键导入到 Code 的统一「批注与审阅」面板（复用 `code_review_line_comment` / `code_review_note` 与 `open | resolved | committed | outdated` 生命周期），标注来源运行记录与版本锚点。测试条目记录实际命令、目标提交、结果和可选日志。用户在任务内汇总结果，决定是否交回开发继续修改。

**版本约定。** 稳定交接记录仓库逻辑标识（`repo_key`）、工作树、基准提交和目标提交。审查和测试启动前分别核对目标版本。需要在不同工作树并行核查时，以同一个目标提交为准。未提交改动可用当前工作树和 diff 指纹做临时交接，界面标记「工作树快照」，启动前发生变化时要求重新确认。出现新提交后，已有意见和测试证据保留原始版本，同时显示「基于旧版本」（并自动从活跃待办计数中归档，不残留过期红点）。工作树内已有的改动在启动前可见，Git 比较结果提供总体改动证据。

**交接内容。** 一份可预览的 Markdown 包含任务名称、目标、验收条件、当前阶段、基准与目标版本、选中的文件或上下文，以及下一位要完成的动作。用户点「复制交接说明」后由自己提交到原版会话。任务状态以用户确认和可验证事件更新。 [Code View 开发计划](CODE_VIEW_DEVELOPMENT_PLAN.md)

## 4. 外部工具接入与分发条件

| 工具 | 首版路径 | 深度接入与发布条件 |
| --- | --- | --- |
| **Codex** | 打开本机安装的原版 CLI，从任务工作树开始，使用工具自身的登录。 | 官方 App Server 提供会话、审批、流式事件等接口。若要让 Nodal 内使用 ChatGPT 套餐额度，评估 Sign in with ChatGPT 的官方授权路径。付费或远程托管形态按 OpenAI 指定的意向申请渠道确认。 [App Server](https://learn.chatgpt.com/docs/app-server) · [ChatGPT 套餐授权](https://developers.openai.com/siwc/token-sharing-open-source) |
| **Claude Code** | 提供原版工具交接。由 Nodal 产品直接运行原版二进制时，按 Anthropic 公开商业条款及其条件落实，用户在原版工具中使用个人凭据并由供应商直接计费。 | Nodal 内的模型调用使用 Claude API。若接入 Claude Agent SDK，使用其公开的 API 鉴权方式。Claude.ai 登录留在 Anthropic 自身的认证流程，工具名称按其品牌说明展示。 [Claude Code 法律与合规](https://code.claude.com/docs/en/legal-and-compliance) · [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) |
| **Google Antigravity** | 打开官方应用并交接目标工作树。能按目录打开的入口须实测，其他情况提供复制目录和任务说明。 | Google 提供编辑器用的 `agy acp`，并对第三方封装消费版 `agy` 有明确限制。具体内嵌用法确认适用官方 ACP 接入路径后再启用，Nodal 的 Gemini 模型连接走公开 Gemini API。 [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [消费版 FAQ](https://antigravity.google/docs/faq) · [Antigravity 条款](https://antigravity.google/terms) |
| **OpenCode** | 打开本机安装的原版 CLI，从任务工作树开始，使用 OpenCode 中已配置的供应商。 | 本地工具采用 MIT 许可。后续可优先试点官方 ACP，接入会话、流式输出和审批。涉及 OpenCode 托管服务或模型供应商时，按对应服务条款处理。 [MIT 许可](https://github.com/anomalyco/opencode/blob/dev/LICENSE) · [ACP](https://opencode.ai/docs/cli/acp/) · [托管服务条款](https://opencode.ai/legal/terms-of-service) |

每个发行版按实机能力显示入口。GitHub macOS 和 Windows 桌面版验证本地工具路径发现、用户选择可执行文件、带空格和 Unicode 的工作树路径，以及真实登录和启动。Mac App Store 版单独验证签名包的目录授权、API 直连和外部应用打开；本地子进程能力以签名实测为准。缺少工具或当前渠道无法启动时，提供「复制任务说明」和「复制工作树路径」。 [终端架构方案](TERMINAL_WORKSPACE_ARCHITECTURE_PLAN.md) · [Mac App Store 打包边界](../../README.md#mac-app-store-package)

## 5. 实现与数据边界

```mermaid
flowchart LR
  Project["Code 项目与工作树"] --> Task["任务说明与版本"]
  Task --> Start["选择角色与运行方式"]
  Start --> Model["模型 API · 预览后直连供应商"]
  Start --> Agent["原版 Agent · Terminal 或外部应用"]
  Model --> Result["本地结果与版本证据"]
  Agent --> Result
  Result --> Review["在 Code 核对改动与审查"]
```

| 统一落库实体（`workspace_records`） | `entity_type` / `scope_key` | 最小字段与同步边界 |
| --- | --- | --- |
| 模型连接 | `agent_connection` / `global` | 连接 ID、名称、供应商类型（`openai` / `anthropic` / `gemini` / `openai_compatible`）、端点、可用模型列表、凭据引用（`nodalstudio.agent.connection.<id>`）。**API Key 仅存系统凭据库，永不写入 SQLite 或同步载荷**；跨设备同步连接元数据后，新设备提示补充本机 Key。 |
| 项目角色 | `agent_role` / `repo_key` | 项目逻辑标识、角色名称（方案 / 开发 / 审查 / 测试等）、默认运行方式（`model_api` / `native_agent`），以及连接 ID + 模型或原版工具标识。支持个人跨设备同步及未来团队共享。 |
| 任务与交接 | `agent_task` / `repo_key` | 项目逻辑标识、标题、说明及其修订号、版本锚点（`base_commit` / `target_commit` / `diff_fingerprint`）、用户批准发送的上下文引用。本机工作树绝对路径仅作设备绑定字段（同步到新设备时按本机仓库解析或提示重新绑定）。 |
| 运行与结果 | `agent_run` / `repo_key` | 任务修订、角色、实际运行方式、模型或工具、版本锚点、时间、状态、用户保存的结果摘要与审查条目引用。原生会话标识仅在工具正式提供时记录；大体积原始终端日志留存本机，不直接写入同步 JSON。 |

- **统一存储与协同预留。** 上述 4 类记录统一存入本地 SQLite `workspace_records` 表（schema v8，见 [统一数据存储与同步方案](UNIFIED_STORAGE_AND_SYNC_PLAN.md)），天然携带 `workspace_id`、`owner_id`、`visibility (personal | team)`、`status`、`version` 与 `external_ref_json` 信封，避免另建孤立表或 `localStorage` 键，后续个人跨设备同步、团队共享任务以及 GitHub Issue/PR 关联无需二次迁移。
- **版本与状态。** 任务历史保存实际启动目标。连接被删除、本机尚未填写 Key 或模型不可用时，角色提示重新选择或补全凭据，用户确认后再发起。模型调用可以显示流式、已完成、已取消或失败。原版工具只在观察到启动后标记「已打开」，结果由用户明确记录。终端退出、工具返回的文本和测试通过各自独立记录。
- **本地凭据与传输。** Rust 原生层抽象通用的多模型传输层（复用 `ai_chat.rs` 的 HTTP/SSE、超时与取消机制，补充 Claude 原生 Messages API 适配），读取系统凭据库并直连用户配置的供应商。界面只读取凭据状态，诊断日志只记录请求状态等运行信息。修改端点域名时强制重新确认凭据目标，防止密钥误发。模型连接失败时保留任务，供用户重试或明确选择其他连接。
- **入口落位。** `Settings → 模型连接` 管理全局多供应商连接；顶栏独立 `Agents（智能体）` 一级模式提供全宽项目与任务工作台，管理项目角色、模型对话、任务交接与审查/测试证据，并支持将审查结果一键导入 Code 的统一「批注与审阅」面板。
- **上下文范围。** 按项目授权和用户选中的范围读取文件，发送前展示目的地、内容和截断范围。数据库上下文限定为明确选中的结构元数据或 SQL 文本。表行、连接密码和访问令牌在自动上下文之外。SQL 执行沿用 Query 的用户触发和权限检查。外部工具自身的文件访问和联网由该工具及用户配置控制。 [产品隐私边界](../../README.md#privacy-boundary)
- **写入与并行。** 编辑与命令执行由原版 Agent 承担。Nodal 校验工作树路径再打开指定工具。同一工作树的在途写入任务在交接前给出提示，用户可切换到其他工作树。验收任务以固定提交交接。Git 提交、推送、切换工作树和应用改动由用户在对应入口主动发起。
- **模块复用。** Code 负责项目、版本和结果导航，Terminal 负责交互式会话，模型调用复用桌面传输与凭据模块。项目记录保存在本地。后续内嵌 ACP 时，从会话建立、流式输出、取消和审批四项能力开始，按工具返回的能力显示动作。 [桌面模型调用](../../apps/desktop/src-tauri/src/ai_chat.rs) · [ACP 标准](https://agentclientprotocol.com/get-started/introduction)

## 6. 实施阶段与验收

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| **首版 A · 多模型连接** | 模型连接管理、连接与模型选择、角色默认值、单次覆盖、最小对话和上下文预览。 | 同一项目可使用至少两个供应商连接。两个角色各用自己的连接与模型，单次覆盖由启动记录体现，下一次启动读取已保存的项目默认值。错误 Key、限流、取消和网络中断有明确状态，可继续使用同一任务草稿。 |
| **首版 B · 原版工具和项目交接** | 项目任务、本地说明、工作树入口、版本绑定、四个工具的适用入口、审查和测试结果记录。 | 完成一次 Codex 方案 → Antigravity 开发 → Claude Code 审查与 OpenCode 测试的实机流程。只编写一份任务说明。审查与测试能并行指向同一提交，测试记录可回查实际命令和结果。新增提交后旧结果带版本提示。 |
| **后续 · 内嵌会话** | 按使用反馈优先试点 OpenCode ACP 或 Codex App Server，逐项验证会话、审批和结果回收。 | 能从 Code 定位该工具输出对应的文件和版本。权限请求逐项确认。工具或协议版本不兼容时可回到原版入口继续该任务。 |

首版验收使用一个可公开的示例仓库，包含应用代码和 SQL 迁移文件。至少覆盖干净工作树、未提交改动、分支推进、工作树路径失效和取消发送五种情况，分别核对展示版本、实际传输内容和任务状态。发布前对各交付渠道确认工具启动能力，并复核对应账号与分发条款。首版完成标准是用户能从 Code 开始、复用同一份任务说明、按任务选模型或工具，并回到 Code 查到每个结果所依据的版本。

## 虚拟工程团队指挥台（3-Column AgentsWorkspace 演进）

顶层「智能体（Agents）」工作区采用 **3-Column 虚拟工程团队指挥台**结构，将 Nodal Studio 独有的数据库语义能力与代码审查/多模型/原版工具交接打通：

- **左栏（260px · 项目与任务队列）**：切换已保存代码项目、查看任务队列（阶段标签、`rev N`、提交锚点与「基于旧版本」漂移标记），支持内联快速新建任务。
- **中栏（1fr · 原生优先智能体指挥台）**：取消「模型 API 对话 / 原版交接」双模式割裂，将本机已安装的原生编程工具（Claude Code / Codex / Antigravity / OpenCode）确立为**零 API 额度默认可用的一等执行者**。顶部提供动态**项目智能体团队栏（`role="tablist"`）**（默认 1 个绑定本机首个已安装原生工具的主智能体 + `+ 添加智能体`），并配轻量 **`✨ 规划分工`** 抽屉：默认一键复制分工规划提示词或直接拉起主智能体原生工具执行，若已配置模型连接也可通过辅助 API（强制经过 `AgentContextPreviewDialog`）生成可一键「采纳并创建」的子智能体建议卡片。下方居中舞台（`max-width: 820px`）直接承载任务卡、数据库/代码共享交接单、拉起原生工具与审查发现一键导入代码评论。
- **右栏（默认 280 pt · 可折叠的会话检查器）**：
  - **数据库上下文（Opt-in）**：显式勾选当前连接数据库的模型视图（Saved Views）、数据表结构（Schema/列/PK/FK）、相关虚拟外键（`logicalRelationships`）及已确认本体定义（`ConfirmedDefinition`）。通过 `agent-db-context.ts` 编译为带字符预算（`MAX_DB_CONTEXT_CHARS = 12_000`，纳入总上下文预算）的 Markdown，同时注入 Model API 的强制上下文预览弹窗与原版工具交接的 `## Database Context`。
  - **严格隐私红线**：数据库上下文仅输出逻辑库名（SQLite 自动剥离本机路径）、表结构与已确认语义，**绝不含表行数据、数据库连接串或凭据**。
  - **代码上下文**：展示当前仓库、HEAD 锚点、变更文件数及是否附带变更列表开关。

## 智能体上下文与排队消息交互方案

macOS 桌面版采用可调宽的右侧检查器、底部多行编辑区，以及编辑区上方的待发列表。输入框上方的上下文栏配置当前会话的数据库和附带范围。右栏显示数据库、工作树及发送预览，队列项显示各自在入队时保存的范围。本文的宽度、行数和快捷键是 NodalStudio 的产品规格。 [Apple HIG · Designing for macOS](https://developer.apple.com/design/human-interface-guidelines/designing-for-macos/) · [Panels](https://developer.apple.com/design/human-interface-guidelines/panels)

当前数据库对象勾选按数据源共享，选库入口会切到 Database 模式，代码卡片在未取得变更信息时可能显示 `0`。改造后以会话为单位关联数据库选择和工作树，让右栏、输入区和实际发送从同一份上下文状态取值。 [右栏实现](../../apps/frontend/src/components/agents/AgentRightInspector.tsx) · [会话与输入区实现](../../apps/frontend/src/components/agents/AgentsWorkspace.tsx) · [数据库入口](../../apps/frontend/src/App.tsx)

### 右侧 Context 检查器

- **布局。** 从窗口工具栏的右栏按钮和「显示」菜单切换检查器，复用可重绑的右栏快捷键，macOS 默认 `⇧⌘I`。分隔线的可见宽度为 1 pt，拖动热区沿用 `SidebarRail`。右栏默认 280 pt，可调 220–480 pt，记录用户设置的宽度。优先保留中栏 420 pt。左右两栏同时打开且空间不足时，右栏临时收起，从原按钮打开同一非模态检查器，暂时覆盖中栏尾侧。窗口恢复宽度后恢复用户上次的分栏布局。
- **分组和外观。** 顶部固定等宽的 `Mission` / `Context` 单选分段控件，内容区独立滚动。`Context` 自上而下排列「数据库上下文」「代码上下文」，左右内边距 12 pt。用小标题、对齐的表单行和细分隔线组织内容。复用系统字体栈及应用的语义颜色、控件尺寸和图标样式。状态使用文字配合图标，焦点与选中状态各自可辨。 [Apple HIG · Split views](https://developer.apple.com/design/human-interface-guidelines/split-views) · [Segmented controls](https://developer.apple.com/design/human-interface-guidelines/segmented-controls) · [Focus and selection](https://developer.apple.com/design/human-interface-guidelines/focus-and-selection) · [NodalStudio 分栏控件](../../apps/frontend/src/components/SidebarRail.tsx)

| 区域 | 控件与状态 |
| --- | --- |
| **数据库来源** | 上下文栏空态显示「选择数据库…」。点击打开数据库弹出面板，面板内提供可搜索的单选列表，当前数据源显示勾选。选择后收起列表，选择器显示库名和引擎。每个会话绑定一个数据源，换库时由用户勾选新库的对象。列表末尾的「新增连接…」复用现有工作流，完成后返回原会话及草稿。 |
| **数据库使用方式** | 在弹出面板内通过「使用数据库上下文」暂停或恢复已配置的范围。可分别开启「随消息附带结构」和「允许智能体查结构」，也可同时使用。策略限制显示在对应的开关下。查阅开启后可选「所选对象」或「此数据库」，全库快照查阅行内标注每轮 30 表上限。工具名和 MCP 说明放在「技术详情」。 |
| **数据库对象** | 开启随消息附带结构，或把按需查阅限定为所选对象时，在弹出层显示对象选择。用搜索框筛选表、保存视图、已确认本体。只开启此数据库查阅时，收起对象选择并保留之前的勾选。「预览发送内容」显示将附带的结构和语义、字符预算及截断提示。 |
| **代码位置** | 标签和值按行对齐，依次显示项目、工作树、分支和「当前 HEAD」。任务明确绑定提交时另显示「目标提交」。长路径和哈希可查看并复制完整值。新会话通过现有工作树选择入口设定位置。要在另一棵工作树继续工作，从该工作树新建会话。 |
| **本地变更** | 行内分别显示「正在读取变更…」「变更不可用」「无本地变更」或实际文件数。读取期间使用不定进度指示，查询成功且结果为空时显示「无本地变更」。「查看变更」在 Code 打开这棵工作树的改动。上下文栏通过「改动文件清单」切换按钮控制是否附带路径，检查器中的预览列出实际附带的条目及截断范围。 |

附加数据库对象只提供结构元数据和已确认语义。代码的执行目录取自会话绑定的实际工作树，改动清单按钮控制是否随消息附带路径。选库和对象勾选使用输入框上方的数据库弹出面板。发送预览可展开查看，保持对话可用。 [Apple HIG · Popovers](https://developer.apple.com/design/human-interface-guidelines/popovers) · [Toggles](https://developer.apple.com/design/human-interface-guidelines/toggles) · [Progress indicators](https://developer.apple.com/design/human-interface-guidelines/progress-indicators) · [数据库上下文编译器](../../apps/frontend/src/components/agents/agent-db-context.ts) · [原生会话与目录绑定](AGENT_NATIVE_SESSION_INTEGRATION_PLAN.md#3-会话身份与任务验收)

### 输入区与快捷入口

- **布局。** 输入区固定在中栏底部，与消息正文及排队列表左右对齐，内容最大宽度沿用现有 780 pt。范围摘要独立放在输入框上方，与输入框左右对齐。框内依次放置附件及临时引用、多行编辑区和底部操作栏。编辑区初始两行，随内容增长至六行，超出后内部滚动。底部操作栏左侧放添加附件与模型等既有控件，右侧放发送相关操作。窄窗口先让摘要换行，保持文本编辑区和主操作可见。
- **摘要与控件。** 工作树摘要定位 Code Context。数据库按钮打开使用方式和选库面板，使用中带浅强调色底。按钮同时显示查结构的范围与结构是否随消息附带，例如「可查所选结构（2 张表）· 未附带结构」。「可查全库结构」限于当前库的结构快照。所选范围按数据源策略标明是否包含直接关联表或同业务域表。暂停后显示「已暂停使用」并保留范围和对象。改动路径整颗按钮可切换，始终显示变更总数及「随消息附带」或「未附带」。超出发送上限时显示「附带前 40 条」，避免把总数当成发送数量。附带时显示对勾和浅强调色底，关闭时显示文档图标。展开箭头表示面板展开状态，聚焦时另有焦点环。为可移除的临时引用提供带名称的移除按钮。会话空闲且没有待发时以「发送」为主按钮，运行中或已有待发时在同一位置显示「加入队列」。可停止的运行在旁边显示独立的次要按钮「停止当前运行」。用同一组按钮规格表示操作层级，图标按钮同时提供工具提示与可访问名称。 [Apple HIG · Text views](https://developer.apple.com/design/human-interface-guidelines/text-views) · [Buttons](https://developer.apple.com/design/human-interface-guidelines/buttons) · [Toggles](https://developer.apple.com/design/human-interface-guidelines/toggles)
- **候选列表。** 在插入点识别 `/` 动作和 `@` 引用，候选层在输入区上方展开，内部滚动并保持高亮项可见。打开候选期间焦点留在编辑区。确认 `/context` 后打开检查器并聚焦 `Context` 标签，关闭检查器时回到编辑区。`@` 分组提供表、数据库视图与保存的视图、代码文件和现有智能体。确认后用对象名称替换正在输入的引用词，并生成一项可独立移除的草稿引用。移除引用只取消该项附带关系，正文仍可编辑。代码文件以原工作树的相对路径引用，数据库引用携带对象名称，结构附带和查阅权限由现有数据库上下文控制。队列随消息保留引用，投递前重新校验。失焦时关闭候选并保留当前文字。 [Apple HIG · Popovers](https://developer.apple.com/design/human-interface-guidelines/popovers) · [Focus and selection](https://developer.apple.com/design/human-interface-guidelines/focus-and-selection)

### 排队消息

- **布局。** 在输入区上方使用一个紧凑的列表。标题行前缘放一个披露三角，其后是「排队消息」和数量，整行作为同一个展开按钮。三角折叠时朝向标题，展开时朝下。折叠时保留数量及暂停原因，无待发时隐藏整组。展开后按投递顺序显示正文摘要、工作树和附件摘要，长正文可通过「编辑…」查看。列表最多同时显示三条消息，高度不超过中栏可用高度的三分之一，超出时在列表内滚动。窄窗口保持输入区和主按钮可用。
- **控件。** 每项末尾始终可见「更多操作」菜单按钮，提供「编辑…」和「移除」，指针次键菜单使用相同操作。编辑在本行展开，可修改正文，也可移除该条的附件、转发引用或数据库上下文。编辑保留会话与工作树绑定，并提供「保存」和「取消」。编辑中的队首等待用户保存或取消后再投递。暂停状态在列表标题下就地说明原因，并提供「恢复发送」。投递中的条目显示「正在发送…」，其操作暂时不可用。
- **投递。** 入队时保存消息正文、会话、工作树和显式引用。上一轮成功结束后投递队首，普通追问可以读取同一工作树刚产生的修改，运行记录保存投递时的 HEAD。投递前重新校验工作树、固定审查提交、对象引用和当前授权。校验未通过、上一轮失败或用户停止当前运行时，暂停队列并保留条目。若队首投递失败，恢复后会从该条重试，也可以移除该条后继续。投递结果不确定时先提示用户核对会话记录，再由用户选择重试或移除。即时发送和队列投递复用运行入口和载荷组装。查看其他会话或折叠列表时，投递仍依据原会话的状态。待发队列保存在当前桌面窗口的运行状态中。 [Apple HIG · Lists and tables](https://developer.apple.com/design/human-interface-guidelines/lists-and-tables) · [Disclosure controls](https://developer.apple.com/design/human-interface-guidelines/disclosure-controls) · [Menus](https://developer.apple.com/design/human-interface-guidelines/menus)

### macOS 键盘与焦点

| 焦点或状态 | 按键与结果 |
| --- | --- |
| **窗口和检查器** | `⇧⌘I` 使用应用当前绑定显示或隐藏检查器。`Tab`、`⇧Tab` 按可见顺序移动焦点。分段控件内 `←`、`→` 在 `Mission` 与 `Context` 间切换；分隔线聚焦时 `←`、`→` 以 16 pt 调整宽度。使用摘要跳转时聚焦目标分组第一个可用控件；收起面板时还原到触发控件，若触发控件已移除则回到工具栏的右栏按钮。 |
| **选库与对象列表** | 单选弹出列表使用 `↑`、`↓` 和 `Return` 浏览并确认。`Esc` 关闭并还原触发按钮焦点；点击外部时焦点随点击目标移动。检查器内的复选框用 `Space` 切换状态。 |
| **上下文摘要** | `Tab` 聚焦数据库或改动清单按钮。用 `Space` 或 `Return` 切换改动清单。打开数据库面板时，已配置范围聚焦「使用数据库上下文」开关，空态聚焦来源选择器。用 `Space` 暂停或恢复，`Esc` 返回摘要按钮。辅助功能分别报告改动清单的按下状态和数据库按钮的展开状态。 |
| **编辑消息** | 无候选列表时，`Return` 插入换行，`⌘ Return` 执行当前主操作「发送」或「加入队列」。提交成功后光标回到编辑区，提交失败时保留草稿和引用。工具提示和快捷键说明显示该绑定。保留系统文本编辑快捷键。 |
| **候选列表打开** | `↑`、`↓` 高亮候选，`Return` 确认候选一次，`Esc` 关闭并保留输入及光标，`Tab` 关闭候选并把焦点移到下一控件。列表关闭后才启用 `⌘ Return` 提交。输入法组合期间，Enter、方向键及 Escape 优先交给输入法。使用 `isComposing` 及 WebKit 的 `keyCode === 229` 兼容判断，快捷键处理需验证按住时只提交一次。 |
| **排队列表** | `Space` 展开或折叠聚焦的标题，`Tab` 可达展开列表中的操作按钮。菜单用方向键浏览、`Return` 执行、`Esc` 关闭。编辑时 `Return` 换行，`⌘ Return` 保存，`Esc` 取消并回到同一行的操作按钮。聚焦条目被移除或投递时，焦点落到下一条可操作消息、列表标题或输入区。后台状态更新保留用户当前焦点。 |

编辑区和搜索框显示焦点环，列表使用整行高亮并暴露选中及展开状态。VoiceOver 可读到标签、复选框状态、移除按钮对应的对象，以及队列数量和暂停原因。入队、投递和暂停结果以简短状态播报，流式令牌更新保持安静。使用系统语义色及组件状态适配浅色、深色与增强对比度。减少透明度启用时，弹出层和检查器表面使用实色；减少动态效果启用时，展开收起直接呈现最终状态。 [Apple HIG · Keyboards](https://developer.apple.com/design/human-interface-guidelines/keyboards) · [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility) · [Materials](https://developer.apple.com/design/human-interface-guidelines/materials)

### 分阶段交付与验收

实现顺序为检查器与输入摘要、排队消息、`/context` 与 `@`。每一阶段按下表验收对应交互，使用 macOS 桌面包验证 WebKit、系统键盘和辅助功能行为。

| 验收项 | 通过条件 |
| --- | --- |
| **窗口与布局** | 在 1440 pt、1024 pt 和应用最小窗口宽度下分别检查，打开两侧栏并拖动右栏，调整至 100% 和 150% 应用缩放。中栏输入区、发送按钮、队列和检查器可操作。检查临时覆盖、窗口放宽及重新打开应用时的右栏宽度与显隐恢复。长库名、分支、路径和中文文本可读，焦点环无裁切。 |
| **数据库范围** | 两个会话共用一个数据库并各选不同表，切换会话核对勾选独立。新增连接后恢复原草稿。预览和实际发送载荷一致，视图展开与截断均可核对。连接成功后由用户选定附加对象。 |
| **代码范围** | 覆盖非当前 Code checkout 的工作树、detached HEAD、读取中、读取失败、无改动和有改动。核对打开的 diff、运行目录、HEAD、固定审查提交和实际附带的文件路径。 |
| **上下文摘要状态** | 键盘焦点环与选中底色各自可辨。数据库只附带、只查阅及同时启用时，文字与实际载荷一致。暂停数据库或关闭改动路径后，预览与实际载荷同步排除相应内容。恢复数据库后原范围与对象仍在。改动路径超过 40 条时，核对摘要、预览与实际发送的条数。两项均使用一个栏内按钮。 |
| **键盘与输入法** | 开启完整键盘控制，只用键盘完成打开右栏、选库、勾选、引用、发送、入队、编辑和移除。用系统简体拼音的 Return 和 Escape 确认或取消候选，检查字符只提交一次。再验证 `⌘ Return` 长按只触发一次提交，以及关闭弹出层和隐藏右栏后的焦点落点。 |
| **排队与中断** | 在 `main` 上选择 `orders` 后发送分析请求，再排队两条追问。运行中切到另一项目选库。核对追问按序在原工作树各投递一次，并携带原来选定的 `orders`。另测队首编辑、手动停止、运行失败、固定提交失配和数据库授权撤回，从界面核对暂停原因和恢复条件。 |
| **显示与辅助功能** | 在浅色和深色下检查常规文字对比度至少 4.5:1，并在增强对比度、减少透明度、减少动态效果下测试。使用 VoiceOver 核对分段、复选框、图标按钮和队列状态，单次入队或暂停只播报一次，迭代输出期间键盘焦点保持稳定。 |

#### macOS 桌面版简体拼音实测

2026-12-09 在桌面开发版使用 macOS 系统简体拼音搜索「孔子」。

- 输入 `@` 后键入 `kongzi`，用方向键选中输入法候选「孔子」并按 `Return`。草稿变为 `@孔子`，应用显示智能体候选。再次单独按 `Return` 才插入「孔子」引用，过程未触发发送或入队。
- 草稿保留 `@孔子` 时再次输入 `kong`，按 `Esc` 取消当前拼音组合。草稿恢复为 `@孔子`，智能体候选仍可用，未插入引用或触发发送、入队。

#### macOS 桌面版回归记录

2026-12-09 在桌面开发版使用临时 Git 项目、合成 SQLite 数据库和本地模拟 CLI。以界面会话记录和 CLI 收到的实际载荷核对投递结果。

- `/context` 打开检查器并聚焦「上下文」标签，关闭检查器后焦点回到编辑区。用 `⌘ Return` 发送首轮并加入后续消息。首轮运行时编辑队首、移除第三条，并切换到另一个临时项目和数据库。首轮完成后，两条保留的追问按入队顺序各投递一次，运行目录和回复仍归原会话。已移除的消息未投递。
- 第一条收到 `main.orders` 结构、改动路径清单和两项显式引用。第二条收到 `main.invoices` 结构及表、视图、文件和智能体四类显式引用，遵循其入队时关闭改动路径附带的设置。第二条的文件引用仍可随消息传递。
- 手动停止后保留所有待发消息。恢复后按顺序投递，遇到模拟失败再次暂停。再次恢复从失败条目重试，成功后继续下一条。
- 入队后移走被引用的文件，投递前校验暂停队列。编辑并移除该引用后可恢复，数据库结构仍随消息附带。撤回测试库的结构附带授权也会暂停队列。移除已撤权的结构附件后可以恢复发送，同时保留显式表引用。

