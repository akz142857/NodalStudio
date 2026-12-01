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
- **右栏（288px · 可折叠共享上下文停靠栏 Context Dock）**：
  - **数据库上下文（Opt-in）**：显式勾选当前连接数据库的模型视图（Saved Views）、数据表结构（Schema/列/PK/FK）、相关虚拟外键（`logicalRelationships`）及已确认本体定义（`ConfirmedDefinition`）。通过 `agent-db-context.ts` 编译为带字符预算（`MAX_DB_CONTEXT_CHARS = 12_000`，纳入总上下文预算）的 Markdown，同时注入 Model API 的强制上下文预览弹窗与原版工具交接的 `## Database Context`。
  - **严格隐私红线**：数据库上下文仅输出逻辑库名（SQLite 自动剥离本机路径）、表结构与已确认语义，**绝不含表行数据、数据库连接串或凭据**。
  - **代码上下文**：展示当前仓库、HEAD 锚点、变更文件数及是否附带变更列表开关。

