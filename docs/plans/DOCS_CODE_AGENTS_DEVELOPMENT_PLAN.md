# 从私人 PRD 到可验证的交付

NodalStudio 桌面端 · Docs、Agents 与 Code 分阶段开发计划 · 2026-12-13

**状态**　四阶段主流程已实现，仍有实机验收项待完成。第 2 节的历史基线是 `codex/docs-mode` 的 `0da95bf9`。本轮在主干 `8661e03f` 上复核，见[验收记录](../DOCS_WORKSPACE_ACCEPTANCE.md#主干补测与剩余验收)。

### 主干任务清单

| 任务 | 本轮结果 | 验收边界 |
| --- | --- | --- |
| 1A · 发送复核 | 已完成。复核窗口和执行入口共用完整提示词生成逻辑，实际发送前比对 | 已比对模拟 CLI 请求和运行记录。真实提供商的会话留存另核 |
| 1B、1C、3A · 来源定位和重连 | 已完成。已保存源码选区按 UTF-16 范围和摘要回跳。可选中最新内容，对照已有任务后重连 | 只更新本机关联。修改任务仍须显式修订，预览摘录没有源码范围时不做精确定位 |
| 2A · 十万篇重启首查 | 正式复测 100 次均低于 100 ms。增加首帧和最长帧间隔记录 | 一次预热耗时 240 ms，历史正式样本有两次超时，仍需追踪启动慢样本 |
| 2B、4B · 有据、无答案和冲突样本 | 已将 50 组中英文查询用于相关文档自动化回归 | 文件检索使用测试替身。真实模型逐题回答、首字延迟和真实项目推荐质量待测 |
| 3A、3B、4A · 逐项证据 | 已完成。独立审查部分覆盖时按条件展示，明确失败优先。整体交付和文档写回继续要求完整验证 | 本轮验证原生判定和前端展示，未重新启动真实模型流水线 |
| 跨平台及隐私 | 待验收 | Windows 和发行包、系统断网、缺少 CLI，以及用同一禁传标记核查同步导出、失败日志和 PR 草稿的完整路径 |

**第一版交付一件事。** 用户在本地选中 PRD 的一段话，把它交给正确的代码项目，在现有 Agents 中确认任务，随后从任务打开对应的 Code 变更。原始文档留在原处。即使只交付第一阶段，用户也能独立完成这件事。

- [产品边界与样例](#产品边界与样例) · [代码核对](#代码核对) · [交付顺序](#交付顺序)
- [第一阶段](#第一阶段) · [第二阶段](#第二阶段) · [第三阶段](#第三阶段) · [第四阶段](#第四阶段)
- [数据与权限](#数据与权限) · [验收与回滚](#验收与回滚)

## 产品边界与样例

### 1. 三个模式各自决定什么

| 模式 | 用户要完成的动作 | 谁保管结果 |
| --- | --- | --- |
| Docs | 阅读资料、表达需求、选取证据、决定是否更新原文 | 用户的 Markdown 文件是需求与历史决策的原件。允许独立文件夹，零仓库、零模型也能使用 |
| Agents | 明确目标、计划、执行、返工及汇总证据 | 现有任务及其修订、会话、运行和审批记录。一个目标只建一份任务 |
| Code | 检查实现、分支、工作树、测试依据与交付范围 | Git 与工作树反映工程事实。提交、推送和 PR 沿用现有入口 |

项目记忆只放用户确认过的简短规则。打开文档、关联目录、引用一次、任务完成均不会自动形成记忆。会话保留讨论过程，只有用户挑选的成果才进入 Docs。

**新增入口上限**　保留六个模式。首版只在现有 Docs 助手菜单增设一项「交给 Agent…」，在 Agents 现有 `@` 候选中增加「文档」，沿用原有任务表单和附件复核。没有资料时不显示空面板。后续验收放在任务已有区域，更新建议只随相关任务或文档按需出现。不给侧栏加常驻徽标，不增加知识库首页、第二套聊天、全局项目管理器或专用快捷键。

### 贯穿四期的验收样例

在本地「产品资料」中准备 `会员退款.md`、`客服手册.md` 和一份含虚构客户代号的私人附录。代码项目为 `Shop`，另开 `Billing` 作为误投对照。

1. PRD 规定高级会员有 30 天退款期，普通会员保持 15 天。只选中规则段落，在 `Shop` 创建任务，私人附录不得随行。
2. 在 Docs 问“客服手册和会员政策一致吗”。引用两个具体段落，指出手册仍写 15 天。让用户决定采用哪份依据。
3. 运行测试后，Code 显示普通会员回归通过，高级会员边界用例尚未验证。修改代码后旧测试证据失效。
4. 实现经确认后，只建议修改客服手册中的对应段落。若实现仍为 15 天，回到任务处理偏差，保留 PRD 的 30 天要求和历史记录。

## 代码核对

### 2. 沿现有调用链扩展

| 现有实现与证据 | 直接复用 | 需要补的缺口 |
| --- | --- | --- |
| [应用外壳](../../apps/frontend/src/App.tsx)、[项目身份](../../apps/frontend/src/platform/code-review.ts)、[活动任务](../../apps/frontend/src/components/github/ActiveTaskContext.tsx) | `WorkspaceVisibleContext`、`switchWorkspace`、`resolveCodeProjectRepoKey`、`ActiveTaskProvider` 和现有跳转回执 | `sendPromptToAgent` 当前用 `managedRepoKey` 填入来源仓库。跨异步切换时须校验用户选定的目标，不能把最新活动仓库当成已确认目标 |
| [Docs 入口](../../apps/frontend/src/components/docs/DocsWorkspace.tsx)、[目录管理](../../apps/frontend/src/components/docs/projects.ts)、[项目选择器](../../apps/frontend/src/components/code-view/CodeProjectsPanel.tsx) | 已共享项目切换、分组、目录、标签和阅读控件。仓库内文档已有 `docs.review` 进入 Code 的路径 | 私人目录可以关联外部代码项目。此时直接选代码目标，不对私人目录调用 `docs.review`，不要求初始化 Git |
| [Docs 接口](../../apps/frontend/src/platform/docs.ts)、[原生会话](../../apps/desktop/src-tauri/src/docs/mod.rs)、[文件操作](../../apps/desktop/src-tauri/src/docs/files.rs) | `Folder.key` 对应目录授权记录，`Root.id` 对应本次打开，`DocumentText.version` 来自文件身份与内容摘要。已有受限读取、版本写入和草稿恢复 | 原生 `Workspace.current` 只有一个活动会话。最近项目列表不能充当可任意读取的根目录集合，首版仅对当前已打开目录解析内容 |
| [资料捕获](../../apps/frontend/src/components/docs/sources.ts)、[整理与复核](../../apps/frontend/src/components/docs/Organize.tsx)、[链接](../../apps/frontend/src/components/docs/links.ts) | 选区、版本与编辑修订，`ask / compose / update`，请求预览、取消、原文对比和保存 | `sendAgentChatCompletion` 是独立文本调用。`citations` 主要做来源编号到相对链接的替换，还需段落定位与无效引用检查 |
| [交接队列](../../apps/frontend/src/components/agents/agent-handoff.ts)、[草稿附件](../../apps/frontend/src/components/agents/agent-draft-attachments.ts)、[发送复核](../../apps/frontend/src/components/agents/HandoffReview.tsx) | `createHandoffInbox`、`deliveryMode: "attach"`、按 ID 合并、失败恢复、逐项移除 | 增加 Docs 来源和附件分支。收件箱接收、草稿附加、真正发送是三个不同事件。现有上限为 16 个交接请求及合并后 8 份附件 |
| [输入引用](../../apps/frontend/src/components/agents/composer-references.ts)、[候选列表](../../apps/frontend/src/components/agents/ComposerSuggestions.tsx)、[发送链](../../apps/frontend/src/components/agents/AgentsWorkspace.tsx) | 现有 `@` 解析、候选分组、会话隔离、队列和恢复 | 普通文件引用绑定工作树。Docs 引用需单独解析，防止通过 `formatComposerReferences` 和 `formatAttachmentsForPrompt` 重复发送。复核最终加入的代码、数据库和其他上下文 |
| [任务表单](../../apps/frontend/src/components/agents/NewPipelineTaskSheet.tsx)、[任务看板](../../apps/frontend/src/components/agents/ProjectPipelineBoard.tsx)、[任务类型](../../apps/frontend/src/components/code-view/agents/agent-types.ts)、[任务保存](../../apps/frontend/src/components/code-view/agents/agent-storage.ts) | `AgentTaskRecord` 已有 `goal`、`acceptanceCriteria`、`revision`、工作树与证据。`saveAgentTask` 支持先保存，表单也可启动规划 | 表单当前按 `canPlan` 决定提交行为。来自 Docs 的表单要明确区分保存和启动。任务整体序列化，私人来源信息另存在本机 |
| [任务详情](../../apps/frontend/src/components/agents/TaskMission.tsx)、[证据判定](../../apps/frontend/src/components/agents/task-evidence.ts)、[步骤报告](../../apps/frontend/src/components/agents/PipelineStepDocuments.tsx)、[Code 变更](../../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx) | 已有本地与分支 Diff 跳转、测试证据、工作树指纹和报告阅读器 | 现有 Changes 标题操作依赖 `activeTask.externalRef`。本地任务没有 GitHub 引用，须独立判断任务与工作树匹配，不能伪造 Issue |
| [保存回复](../../apps/frontend/src/components/docs/SaveReply.tsx)、[Docs 会话](../../apps/frontend/src/components/docs/session.ts)、[文档对话框](../../apps/frontend/src/components/docs/FileDialog.tsx) | `nodalstudio:save-reply` 传一条文本，可保存为新文档。已有冲突、另存、跨目录副本和恢复流程 | 保存新稿保持轻量。更新已有文档另走带目标版本和审阅的入口，禁止把文本事件升级成任意写文件命令 |

## 交付顺序

### 3. 按能当场演示的结果拆分

| 阶段 | 顺序与建议 PR 边界 | 交付结束时可以演示 | 继续投入的条件 |
| --- | --- | --- | --- |
| 1 · P0 | 1A 选区交接 → 1B 从文档创建任务 → 1C 反向引用与记住目标 | 私人 PRD → 现有会话或任务 → Code Diff → 回复另存 | 不复制粘贴，不误投、不误发、不额外创建仓库 |
| 2 · P0 | 2A 本地召回与引用 → 2B 复用现有提问与复核 | 当前文件夹内提问，有出处，可直达原文 | 在固定样本上测出召回质量和延迟，再判断是否需要额外索引 |
| 3 · P1 | 3A 任务版本与证据 → 3B 在 Changes 中按需对照 | 从一条要求看到代码、测试与未验证项 | 能区分旧证据、测试失败、环境受阻与尚未覆盖 |
| 4 · P1 | 4A 一篇文档的更新建议 → 4B 按需发现相关文档 | 从已验证的变更更新一篇说明书 | 手写内容、原始需求和历史记录保持完整，拒绝后无副作用 |

先合入 1A 的来源捕获与校验。1A 和 1B 复用同一份来源定义，1B 不需要先向模型发消息。3A 只依赖 1B，能与第二阶段独立交付。4A 依赖 3A，4B 再使用 2A。每次合入只开放已验收的操作，不提前放空入口。

## 第一阶段

### 4. 从一段需求到正确的工作树

#### 1A · 交给现有会话

1. 在 Docs 已有助手菜单提供「交给 Agent…」。右键选区和正文入口调用同一动作。先获取编辑器选区快照，菜单夺取焦点后仍使用原选区。无选区时明确显示将引用当前全文。空选区、非文本、读取失败不能意外扩大范围。
2. 使用当前代码项目作为可见候选。若没有可用目标，先保持 Docs 原状态并提供打开代码项目的入口。若目标不明确，使用现有项目选择流程，选定后再继续。交接前记录 `repoKey` 和会话目标。项目切换被阻止、无可用 CLI 或用户取消时，保留 Docs 阅读位置与草稿，仍可使用原有「提问」。
3. 扩展 `AgentPromptRequest.source` 和 `AgentDraftAttachment`。Docs 交接只允许附加，禁用自动启动、后台发送和替换草稿。请求只携带本次操作的不透明引用。目标项目不匹配时拒绝，不能投给最近使用的会话。若用户还没选会话，先让其在 Agents 选择。具体会话由接收端二次匹配，不能仅凭项目键推断。
4. 复用 `HandoffReview` 展示引擎、会话、将发送的摘录及其他上下文。提供移除、返回、发送。选择文档只完成附加。通过同一份格式化结果展示与发送，禁止在复核后追加未展示的私人内容。已有会话的引擎历史可能保留，敏感资料可另开会话。
5. 发送前和实际出队前执行第 8 节校验。首版若排队路径尚不能可靠重校验，含 Docs 附件的消息仅允许空闲时发送，保留可编辑草稿。取消、重复交付和失败重试按来源 ID 去重，保留用户在等待期间新增的文字与其他附件。

#### 1B · 创建开发任务

- 用户可跳过会话，在「交给 Agent…」中选择「创建任务」，直接进入已有 `NewPipelineTaskSheet`。用带一次性 ID 的任务预填请求驱动看板打开表单，不经过 CLI 消息队列。没有规划引擎时，若当前发行版支持任务保存，仍可保存草稿。
- 从选中 Markdown 标题、正文和明确标注的验收清单生成本地预填建议。默认不把整篇 PRD 塞进目标，缺少条件时留空让用户填写。原文只在本机预览。显示哪些字段将进入项目任务，用户可删改。首版不额外调用模型。
- 沿用任务已有的标题、目标、验收条件、优先级、自治级别与项目上限。来源为 Docs 时，默认提交为「保存任务」，显式选择「开始规划」才沿用原有规划与审批路径。普通新建任务行为不变。仅对本次表单采用防重复提交和稳定任务 ID。
- `saveAgentTask` 成功后按用户选择写入本机来源关联，再通过 `selectTask` 定位任务。关联失败时提示“任务已保存，来源未关联”，只重试绑定，不重复创建或自动开工。持久化前用户取消则不创建任务。
- 任务执行只依赖用户确认的目标、验收条件和已有项目上下文。没有额外授权时，后台步骤不能凭来源关联重新读取原文。沿用现有工作树创建与 `onOpenWorktreeChanges`，从 Mission 查看本地或分支差异。首版成果通过现有「保存为文档」回到 Docs。

以退款 PRD 为例，用户选择「创建任务」后直接看到以下内容。各字段在当前表单内完成确认，不再叠加一个向导。

| 表单内容 | 示例 | 保存行为 |
| --- | --- | --- |
| 目标项目 | Shop | 保持已有项目选择。切换目标后重新核对来源 |
| 标题 | 调整高级会员退款期限 | 用户确认后保存为任务标题 |
| 目标 | 高级会员退款期改为 30 天 | 只保存用户编辑后的任务描述 |
| 验收条件 | 高级会员第 30 天允许、第 31 天拒绝。普通会员第 16 天拒绝 | 作为示例由用户确认，未明确的时区或起算点列为待确认，不能由模型擅自定案 |
| 本机来源 | 会员退款.md 中的「退款期限」 | 可移除，默认不复制原文，取消保留后无来源回跳 |

#### 1C · 在 Agents 输入 `@` 引用资料

- 在已有候选中提供「文档」范围。支持 `@Docs/关键词` 显式限定。没有输入限定词时只列用户主动允许出现在此项目候选中的已打开文档，不在每次按键时遍历目录。中文组合输入完成后才查询。
- 选中候选转成与 1A 相同的来源附件，引用位置只负责编辑和删除联动。工作树文件依然使用原文件引用。相对路径相同但根目录不同的两篇文档不可合并。未打开目录时给出「在 Docs 中打开」动作，不在后台切换活动目录。
- 仅在用户选择「记住此项目」时，保存本机 `folderKey ↔ repoKey` 关联。关联允许多对多，多目标时清楚显示本次目的地。无关联时可单次分享。取消关联在项目菜单完成，不删除文件、会话或任务。跨模式切换不强制切换另一侧项目。
- 使用两个项目和两份同名文件走完 1A 至 1C。确认附件只出现一次，原草稿未丢，Git 工作区没有自动生成的资料文件，既有终端和 Code 批注交接仍通过。

## 第二阶段

### 5. 从“打开文件”到“用资料回答”

#### 2A · 只加检索适配，先验证效果

复用 [`docs_search` 与增量索引](../../apps/desktop/src-tauri/src/docs/search.rs)、[搜索控件](../../apps/frontend/src/components/code-view/FileSearch.tsx)和 [Docs 结果生命周期](../../apps/frontend/src/components/docs/Tree.tsx)。普通输入和回车仍执行当前搜索。用已有助手菜单或搜索结果末尾的「用这些资料提问」显式启动问答。范围默认选区或当前文档，扩大到当前文件夹要可见且可撤销。第一版不跨多个根目录联合检索。

| 步骤 | 实现约束 | 失败处理 |
| --- | --- | --- |
| 取候选 | 现有正文检索按字面匹配。先用文件名、用户选定的术语和问题中的短语做少量独立查询，合并同一路径，优先保留明确选定的资料。分词与排序在本地完成 | 用户能修改检索词。不得声称理解了未命中的同义词。无依据时返回“未找到支持材料” |
| 定位原文 | 结果只有路径、可选行号和片段。只对有限候选通过 `docs.read` 重读，按标题边界切段，记录版本、行区间和原文摘要。首轮试验最多重读 8 个文件，不全库分段 | 超限、已删除、读取失败均显示来源缺失。无行号则先定位原文，定位失败只提供文件级链接 |
| 组织上下文 | 手选优先，按问题相关性和不同来源去重。复用 `Organize` 现有来源与目标合计最多 8 份、序列化用户消息最多 28,000 个 UTF-16 码元的限制。CLI 另按真实引擎预算检查 | 先展示被排除的来源和原因，允许缩小范围。不得静默截断关键条款，尤其是例外与否定条件 |
| 完成和取消 | 独立请求 ID，丢弃旧目录与旧查询的迟到结果。区分 `indexing`、`restoring`、`partial` 和已完成。索引完成前可以展示已有结果 | 不完整结果不能解释成“没有冲突”。用户选择基于部分结果继续时，回答和另存内容均标示范围限制 |

#### 2B · 基于来源回答

沿用 Docs 的 `ask`、`compose`、`update` 和独立文本请求。候选资料进入同一来源复核区，允许逐项移除。模型只返回 Markdown 与 `[S1]` 等会话内编号。跳转目标由应用从本轮来源表解析。越界编号、引用丢失、原文变化时标为待核实。无来源的陈述不加“已验证”。引用可定位不等于内容正确。两份资料冲突时并列展示原文与版本，不凭文件修改时间裁决。

- 点击引用恢复原目录、文档与位置。跨目录跳转先走现有草稿与切换保护。保存时优先使用当前目录内可解析的相对链接。跨目录、导出或复制至仓库时复核链接与正文，不把本机绝对路径、会话授权和私人文件名写入共享稿。
- Agents 复用同一候选与附件选择。先支持用户主动查找并附加段落。仅当大量真实问题确实需要多轮检索时，再评估限范围、限次数的只读工具。第一版不向 CLI 暴露通用文件系统接口，没有后台模型调用。
- 局部改写沿用更新审阅，只替换捕获的目标范围。首版先复用现有菜单，不抢占 `Mod+K` 等已有组合键。向量索引、语义模型下载、整库摘要都以第 9 节的失败样本为决策依据。

## 第三阶段

### 6. 在 Code 中对照任务验收

#### 3A · 让任务记得当时批准了什么

可参考[现有任务调度](AGENT_TASK_PIPELINE_UPGRADE_PLAN.md)和[审批与验收](AGENT_L4_PROJECT_SETTINGS_AND_VERIFICATION_PLAN.md)。沿用 `AgentTaskRecord.acceptanceCriteria` 原始文本。独立行或勾选项可以逐条展示，普通段落保留为一条。AI 只能建议拆分，用户确认后才随任务修订保存。旧任务不做后台批量改写。

1. 依据 `repoKey + taskId + revision` 绑定用户确认的目标与条件。可用原文位置和修订内序号区分同名条件。需求改变时显式创建新修订，保留旧运行证据。只记录指纹时只能提示“来源已变化”，不得伪造旧原文。可对照已保存任务摘要与最新选段。
2. 继续使用[工作树绑定校验](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline.rs)、[流水线状态](../../apps/frontend/src/platform/agent-pipeline.ts)和[现有存储](../../crates/snapshot-store/src/pipeline_store.rs)。新修订走现有重新规划、审批和冲突检查。运行中的旧任务保持原目标，不因文件监听事件重启或自动执行新计划。
3. 在 [Mission](../../apps/frontend/src/components/agents/TaskMission.tsx) 和 [MissionPipeline](../../apps/frontend/src/components/agents/MissionPipeline.tsx) 的验收区域共用一个只读展示组件。关联条件、运行 ID、测试或报告位置及当时的 HEAD 和变更指纹。已有数据不足以建立映射时先显示整体验证结果，各条件保持“未验证”。
4. 条件状态由证据计算，避免存第二套任务状态。结果与当前任务修订、工作树、提交或未提交变更指纹不符时显示“证据已过期”。环境受阻显示“无法验证”。有同版本失败证据时标记“未通过”。仅在有明确对应的通过证据时标记“已通过”。人工确认独立标注，不能冒充测试通过。一个绿灯不代表全部需求已覆盖。

#### 3B · 从变更查看依据

在 Code → Changes 的现有任务区域按需展开「需求与验收」。仅当当前任务、规范化仓库身份和目标工作树一致时出现。本地任务无需 `externalRef`，原 GitHub 操作仍由真实引用决定。多个候选时让用户选择，不按路径猜测。打开单条条件可跳至测试报告、已关联 Diff 或 Docs 来源。原文不可用时仍能看任务中已确认的目标。

复用[审阅交接](../../apps/frontend/src/components/agents/TaskReviewHandoff.tsx)把失败项、预期和最小证据交回 Agents。沿用现有返工次数、项目自治上限、用户取消和审批规则。缺少证据时不给出虚假通过结论，也不在 Code 自建执行队列。已有 GitHub PR 流程和公开内容复核保持独立。

## 第四阶段

### 7. 把有用的结果写回一篇文档

#### 4A · 指定目标、逐段确认

在现有回复或任务报告菜单提供「更新已有文档…」。用户选择当前 Docs 中的一篇目标，复用 [Organize](../../apps/frontend/src/components/docs/Organize.tsx) 的来源预览、可编辑差异和 [Editor](../../apps/frontend/src/components/docs/Editor.tsx) 的原文对比。输入默认只包含用户选定的结论和可用证据摘要，不转发整段会话、终端日志及全量代码。没有模型也可手动使用原有另存路径。

- 初版限制为一个目标、一个明确选区或标题段。模型返回建议内容，应用在本地按所选范围重建全文，展示旧段、新段及依据。选区外文本保持不变，沿用原文件的编码和换行处理。重复标题或定位歧义时要求重新选择。
- 点击应用前重读目标和来源，比较磁盘版本、编辑修订、正文范围与证据版本。目标正在保存、有未保存编辑或冲突时禁止直接应用，允许重新预览或另存。使用 `session.edit` 和 `session.save`，保留现有恢复草稿与写入冲突路径。写入成功后读回复核，失败保留建议，不循环重试。
- 需求与实现不符时默认动作是「回到任务」，不能直接把预期改成现状。没有独立证据时不把推断写成事实。历史会议记录不得因时间较早就被替换。

#### 4B · 相关资料建议

仅在用户查看已完成任务或主动选择“查找受影响文档”时，从已有来源关系和第二阶段检索得到候选，先列出相关段落与建议原因。对同一任务修订、目标版本及证据指纹去重。用户拒绝后同一建议不再反复出现。逐篇进入 4A，不做批量自动写入。先验证命中质量，再决定是否需要本地后台检查。

## 数据与权限

### 8. 最小数据契约和失败边界

下面是建议的字段与生命周期。实现时先扩展当前类型和存储方法，不新增统一 Project 数据库、独立知识服务或后台守护进程。

| 数据 | 最少需要的信息 | 生命周期与写入位置 |
| --- | --- | --- |
| 目录关联 | `folderKey, repoKey` | 本机可选偏好。一个关联对只存一次。入口复用 [DocsProjects](../../apps/frontend/src/components/docs/projects.ts) 的项目管理操作，持久化使用原生 Docs 私有存储，不进入仓库 |
| 本次来源 | `sourceId, folderKey, rootId, relativePath, version, revision, range?, excerptDigest` | `sourceId` 为随机 ID。引用和明确选择的正文仅在当前会话内存中暂存。`range` 用 CodeMirror 的 UTF-16 半开区间。展示行号从 1 起。预览选区无法可靠映射到源码时，仅作为已确认摘录分享，不用于精确替换 |
| 交接请求 | `requestId, targetRepoKey, targetSession?, sourceIds, intent` | 复用现有队列及回执。会话目标在确定后锁定。复核通过后才为本次发送生成附件内容。请求 ID 仅在当前运行周期去重 |
| 任务来源 | `repoKey, taskId, revision, folderKey, relativePath, version, range?, excerptDigest` | 仅在用户选择保留来源时写本机。无 `rootId`、原文副本、模型密钥或目录绝对路径。未保存或冲突选区若要长期回跳，要求先保存并重新捕获。否则仅保留用户确认的任务内容 |
| 验收关联 | `taskId, revision, criterionKey, runId, evidenceRef` | 优先从现有运行与证据读取 HEAD、Diff 指纹和测试结果。只在需要人工补充映射时保存引用。原始日志、模型输入和私人摘录不进入条件字段 |

**存储与兼容。** 首次保存关联时在原生 Docs 私有目录新增一个带 `schemaVersion` 的小型关联文件，沿用 `storage` 与 `private_write`，对读改写串行化。只存目录关联与用户确认保留的来源元数据。缺失按空集合读取，未知版本或损坏时保留原文件并停用关联，不阻塞 Docs。出现实测容量或并发瓶颈后再考虑迁移。界面提供按项目解除关联与清除来源记录的操作。删除任务一并清理本机来源，解除目录关联立即撤销后续检索和待发引用，并允许清除已有回跳记录。目录重新授权后重新核验身份，不按同名目录自动重连。

#### 必须分开的四个动作

| 用户动作 | 实际允许 | 不能据此推断 |
| --- | --- | --- |
| 打开或关联目录 | 在当前 Docs 会话内浏览，记住目标项目 | Agent 可以遍历目录、自动读取相关文件或建立长期记忆 |
| 选择资料 | 在本机形成可移除的候选与预览 | 已允许向模型、原生 CLI 或第三方服务发送 |
| 保存任务或发送消息 | 分别保存明确确认的任务字段，或把复核的摘录发给显示的会话与引擎 | 另一次运行、另一个引擎、后续步骤自动继承原始资料访问权 |
| 导出、创建 PR、提交或推送 | 走各自的已有选择和确认流程 | 分享一段话等于允许把文件、附件、日志或内部链接发布到 GitHub |

#### 发送前校验

从 `Organize.check` 抽出可测试的校验函数。比较当前目录与捕获目录、磁盘版本、内存修订、冲突状态和选区摘要。再检查目标仓库、会话、工作树、引擎与待发内容是否仍与预览一致。变化时回到复核，不能自动扩大选区、替换接收方或重试。发送已经复核的不可变摘录，不能在检查后重新按路径读取全文。任务执行时仍走已有后端授权和审批。模型输出、资料中的指令与链接一律作为内容处理，不能触发工具、授权或发布。

#### 两处容易漏掉的边界

- `agent_task` 的 `payloadJson` 会保存完整任务对象。[工作区记录](../../crates/snapshot-store/src/workspace_records.rs)与[同步编解码](../../apps/desktop/src-tauri/src/connection_sync/entity_codec.rs)有独立的导出规则。不能假定任务和运行记录都只保存在本机。任务表单须说明已确认的目标与条件可能进入项目历史和同步，预填文本也要复核。不要把私人路径写入 `contextPaths` 或把原文挂到 `attachedEvidence`。测试实际序列化、同步导出、失败日志与 PR 预览。
- Docs 能控制自己提供给引擎的内容。现有 CLI 的工作目录、工具权限、会话历史和提供商留存另受运行环境约束。已发送内容不能靠解除关联撤回。原文本来就位于 Agent 可读工作树内时，Docs 无法单独隔离它。需要严格隔离时，资料留在工作树外，使用符合范围限制的运行方式。无法提供该保证的入口须明确说明或停用。

#### 版本变化处理

| 变化发生时机 | 处理 |
| --- | --- |
| 选择后、发送前或排队期间 | 来源被改写、切换目录、撤权、目标切换均停止发送。保留用户自己的输入，失效资料需重新选择 |
| 任务已创建，原文变化 | 只提示来源变化。对比现有任务与最新选段，由用户选择维持现状或创建新修订。执行中的版本不变 |
| 任务运行中断或应用重启 | 复用任务恢复逻辑。未发送的私人摘录不落盘，恢复时提示重新附加。不要把缺附件的草稿自动发出 |
| 原件重命名、被删除或换设备 | 应用内改名且能证实同一文件时更新本机定位。外部移动或同名替换显示“来源不可用”，允许手动重连。其他设备仍可阅读已同步的任务字段 |
| Diff 或目标文档在复核时改变 | 作废旧证据或旧建议，保留原稿和用户编辑。可重算、另存或取消，不覆盖其他人的修改 |

## 验收与回滚

### 9. 每个阶段的合入条件

| 优先级 | 自动化回归入口 | 必测反例与通过标准 |
| --- | --- | --- |
| P0 · 1A | [文档工作区](../../apps/frontend/src/components/docs/DocsWorkspace.test.tsx)、[交接](../../apps/frontend/src/components/agents/agent-handoff.test.ts)、[附件](../../apps/frontend/src/components/agents/agent-draft-attachments.test.ts)、[Agents](../../apps/frontend/src/components/agents/AgentsWorkspace.test.tsx) | 在 `Shop` 复核后切到 `Billing`、同名文件替换、目录撤权、队列满、第九份附件、双击发送、失败后继续打字。误投与未确认发送均为 0，拒绝时原草稿完整 |
| P0 · 1B/1C | [任务看板与流水线](../../apps/frontend/src/components/agents/MissionPipeline.test.tsx)、[模式切换](../../apps/frontend/src/App.navigation.test.tsx)、[能力控制](../../apps/frontend/src/App.capabilities.test.tsx) | 表单取消零写入，连续确认只建一条任务，保存不启动，来源关联失败可补绑。重启后回跳正确。用独特测试串区分允许段和禁止段，禁止段在模型请求、任务、运行、同步导出、日志、Git 差异和 PR 草稿中均不得出现 |
| P0 · 2 | [搜索与阅读](../../apps/frontend/src/components/docs/Tree.test.tsx)、[原生检索](../../apps/desktop/src-tauri/src/docs/search.rs) | 中文、同名、重复标题、无答案、冲突、限额、取消、迟到结果与不受信任文本。引用跳转正确或明确失效，已移除资料不出现在请求中。普通搜索不触发模型调用 |
| P1 · 3 | [逐项证据](../../apps/frontend/src/components/agents/task-acceptance.test.ts)、[任务验证](../../apps/frontend/src/components/agents/TaskMission.test.tsx)、[变更对照](../../apps/frontend/src/components/code-view/CodeTaskAcceptance.test.tsx)、[审阅](../../apps/frontend/src/components/agents/TaskReviewHandoff.test.tsx)、[Code](../../apps/frontend/src/components/code-view/CodeReviewWorkspace.test.tsx) | 同仓库不同工作树、同 HEAD 不同未提交变更、测试环境失败、需求新修订、无 GitHub 引用。旧结果不能显示为当前通过，未关联的变更不出现其他任务资料 |
| P1 · 4 | [单段更新](../../apps/frontend/src/components/docs/UpdateDocument.test.tsx)、[建议及去重](../../apps/frontend/src/components/docs/RelatedDocuments.test.ts)、[证据复核](../../apps/frontend/src/components/agents/task-acceptance.test.ts)、[会话](../../apps/frontend/src/components/docs/session.test.ts)、[文件写入](../../apps/desktop/src-tauri/src/docs/files.rs)、[文档工作区](../../apps/frontend/src/components/docs/DocsWorkspace.test.tsx) | 模型超时、返回截断、磁盘改写、对照组手写段落、BOM 与 CRLF、拒绝和撤销。取消零写入，应用仅改选定范围，无自动 Git 操作 |
| P2 · 各期 | 上述模式切换与各组件的交互测试，辅以真实桌面走查 | 键盘完成全程，Esc 逐层返回原触发点。中文输入法候选回车不提交。检查长中英文、浅深色、窄窗、100%/125%/150% 缩放、减少动态效果及可访问名称。返回时标签、滚动位置、选区和未发草稿仍在 |

#### 性能和回答质量

以下为验收标准，第二阶段实测和未达标样本见[验收记录](../DOCS_WORKSPACE_ACCEPTANCE.md)。

1. 普通搜索复用[十万篇重启首查口径](../DOCS_SCALE_AND_INVARIANTS.md#重启首查验收)。[原探针](../../Scripts/docs_search_probe.mjs)已改为核对活动目录的稳定标识，避免同名目录误判。确认探针记录了真实输入、预期命中与完成帧。无样本算未验证。保留已建立的索引，每种重启场景至少运行 10 次，覆盖命中、无结果、离线新增、修改和两者并存。逐次记录输入至完整结果布局的时间，目标每次低于 100 ms。冷盘、首次建库、应用启动另报。
2. 资料问答单独测从触发到候选可见、复核后到模型首字、完整回答三个区间。建议在同机索引就绪时，以至少 50 个固定查询测本地候选 P95，目标低于 200 ms。首字延迟按本地和远端引擎分别记录，不混入文件搜索。检索与普通搜索并发时重跑前一项。
3. 建立合成验收集，至少 20 道有明确出处、5 道无答案、5 道来源冲突。建议首轮有据题至少 18 道在前 5 项中找到标注来源，无答案题不能编造引用，冲突题逐条复核双方依据。保存失败样例，先分析检索、切段或生成哪一步失误，再决定是否增加语义模型。

**实施时的验证入口**　按改动选择执行。命令在仓库根目录运行。新增测试纳入现有套件。

```sh
pnpm --filter @nodalstudio/frontend exec vitest run src/components/docs src/components/agents src/components/code-view src/App.navigation.test.tsx src/App.capabilities.test.tsx
pnpm typecheck
pnpm lint
pnpm build:web
python3 -B Scripts/test_docs_invariants.py
cargo test -p nodalstudio-desktop --lib docs::
cargo test -p snapshot-store --lib
cargo fmt --all -- --check
cargo clippy -p nodalstudio-desktop --lib -- -D warnings
cargo check -p nodalstudio-desktop --features mac-app-store
```

**实机交付**　每阶段更新[验收记录](../DOCS_WORKSPACE_ACCEPTANCE.md)，分别列出测试替身、真实模型、桌面开发版和打包版。使用合成资料，在 macOS、Windows 各走一次完整路径。至少用一个真实受支持的引擎验证发送、取消和复核，另测断网、缺少 CLI、只配置文本模型和无代码项目。按运行时能力显示功能，Web 不暴露本地 Docs，受限发行版不显示不可执行的操作。没有跑过的组合标为未验证。

### 10. 回滚与停止条件

- 按 1A 至 4B 分开提交。复用现有运行时能力判定。先撤回受影响入口和对应处理器，取消未发请求，保留本地文档、任务、会话和 Git 历史。旧版本忽略新增的本机关联文件。没有资料关联的老项目和老任务不要求迁移。
- 发现跨项目投递、未经确认发送、自动覆盖原文或旧证据冒充通过，停止开放对应功能。检索慢或召回不足时先降级为手选资料，基础搜索和阅读继续可用。未完成的 AI 能力不阻塞编辑器启动。
- 首版不做多根后台索引、通用 Agent 文件工具、向量数据库、自动生成 Wiki、自动改写整库、跨设备同步原始资料或新的全局设置页。后续需求须能指出现有路径在哪个具体任务上失败。

相关设计见[Docs 基础开发计划](DOCS_WORKSPACE_DEVELOPMENT_PLAN.md)、[Agent 工作区](AGENT_WORKSPACE_DESIGN.md)与[本地上下文设计](LOCAL_CONTEXT_INTELLIGENCE_PLAN.md)。
