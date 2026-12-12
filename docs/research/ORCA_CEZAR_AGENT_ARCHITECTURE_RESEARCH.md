# Orca 与 Cezar 智能体架构研究

2026-12-12 · NodalStudio Agent 工作台 · [研究目标](../plans/ORCA_CEZAR_AGENT_RESEARCH_BRIEF.md)

**NodalStudio 可以先让用户把一个任务交给另一种工具继续，再把用户确认的项目决策带到后续任务。** 同一个任务保留工作树和证据，接手工具使用自己的会话 ID。任务目标、约束、已完成与待办步骤来自平台记录。最新对话给出语境，Git 差异、测试和产物引用给出可复核的事实。

**Orca 最值得借鉴的是会话交接与历史读取。** 它把结构化会话记入自己的日志，在同一聊天内切换引擎时，用预算内的会话摘录、工具证据和当前目标启动目标引擎。AI Vault 另有原生历史搜索和交接入口。它的长期记忆属于 Bot，通过文件在后续会话使用。 [换引擎的提示构建][o-handoff] · [AI Vault 接口][o-vault] · [Bot 记忆][o-bot]

**Cezar 最值得借鉴的是任务状态与引擎会话的解耦。** 持久化的任务和事件可以在旧会话失效时生成一个新会话的交接上下文。工作流能从存下来的节点恢复，管理者或目标的长期记忆有自己的存储和作用域。 [Continue 的恢复条件][c-continue] · [跨引擎提示构建][c-portable] · [工作流恢复][c-recover] · [Manager 记忆][c-memory]

## 调查版本与验证范围

| 项目 | 固定提交 | 核查方式 |
| --- | --- | --- |
| Orca | [`ea324ddaed4b844863b1526d5758f757ea7164a7`][o-rev] | 阅读结构化会话、原生历史检索、Bot 记忆、编排和恢复的实现及相关用例。用合成数据执行交接摘录与状态函数。 |
| Cezar | [`eb10a69c9075345377b865636857da220328d3d0`][c-rev] | 阅读三个 runner、持久化、跨引擎 Continue、工作流和 Manager 记忆。用合成数据执行跨引擎上下文函数。 |
| NodalStudio | `8fac0d5fbe58b2d3f343f9d28abdd89bc1e01e9a` | 核对本地 `main` 的前端入口、读取器、SQLite、上下文组装和任务恢复。 |

本文中「源码可证」表示在固定提交上找到实际调用链；「合成验证」表示在固定提交上以合成输入实跑了指定纯函数；「未发现」限定在查阅的实现和入口；「未实机验证」指三种原生引擎的真实账户、模型回合、桌面端退出和重启后的端到端行为。除非另有标注，正文中两项目的机制分析均为**源码可证**，具体合成验证项见文末「验证记录」。

术语边界上，本文区分四种独立能力：**历史可看到**（发现/索引）、**原会话可续聊**（同引擎原生恢复）、**任务可迁移**（新引擎消费可读交接包）、**跨任务可记忆**（经筛选的长期事实）；在投递与恢复上区分四层状态：**平台已接收**、**驱动已投递**、**模型可见**、**副作用已落地**。合规边界上，Orca 与 Cezar 均为 MIT 协议开源，但各供应商 CLI、账号体系与服务条款并不随其开源许可证授权。

补充研究参考了用户提供的《Orca 与 Cezar 源码拆解：把 Agent 会话、记忆和长任务留在 Harness》。该材料采用 Orca `b2f0195` 和同一 Cezar 提交。本文的新增源码结论均在上表版本重新核对，NodalStudio 设计落点以其本地实现为依据。

## 三种工具如何接入

| 工具 | Orca 的读取、保存和原生续接（源码可证） | Cezar 的读取、保存和原生续接（源码可证） | 跨工具接手（源码可证 / 见文末合成验证） |
| --- | --- | --- | --- |
| **Codex** | 结构化聊天连接 Codex App Server，开始或恢复 `threadId`，回合写入 Orca 日志。原生历史另有 `sessions`、`archived_sessions` 下的 rollout JSONL 读取路径，含压缩文件。 [App Server 线程][o-codex] · [rollout 读取][o-rollout] | `CodexAppServerRunner` 通过 `thread/start`、`thread/resume` 和 `turn/start` 执行。RunStore 保留步骤会话标识和归一化事件，原生句柄仍由 Codex 解释。 [Codex runner][c-codex] | Orca 保持 Orca 聊天身份，将上下文置于目标引擎新回合。Cezar 保持任务身份，将上下文置于目标引擎的新会话。 [Orca 切换提交][o-switch] · [Cezar 新会话][c-fresh] |
| **Claude Code** | 结构化适配读取 Claude 的消息、结果和控制事件，写入日志。发现原生历史时按 Claude 配置下的 `projects/<编码目录>/<id>.jsonl` 查找。恢复路径区分已有 transcript 和首次会话。 [Claude 日志适配][o-claude-events] · [原生历史路径][o-claude-history] · [会话恢复][o-claude-resume] | 使用 Claude Code CLI 的 headless `stream-json`。新会话固定会话 ID，续接传 `--resume`，并在初始化事件中确认实际 ID。 [Claude runner 参数][c-claude] · [初始化事件][c-claude-init] | Claude 可以作为接手方接收平台生成的上下文。Cezar 另有 Claude Code auto-memory 到 Manager 记忆的一次性导入。 [Orca 交接][o-handoff] · [Cezar 记忆导入][c-import] |
| **Antigravity** | 结构化接入 `agy` 的 ACP 路径，按 host、账号 home 和会话管理原生存储，支持相应的 ACP 新建、加载和恢复。历史扫描另外识别 `transcript.jsonl`、`transcript_full.jsonl` 和分块日志。 [ACP 配置][o-agy] · [ACP 会话][o-acp] · [会话存储][o-agy-store] · [原生历史格式][o-agy-history] | 使用长期运行的 `agy` headless `stream-json` 子进程，每回合从 stdin 接收消息，输出归一化到任务事件。恢复时使用 `--conversation <id>`。runner 会把系统说明拼到首条消息，实际入口与 Codex、Claude 不同。 [Antigravity runner][c-agy] · [首条消息][c-agy-prompt] | 产品的原生交接分析覆盖 `agy` CLI 路径。Antigravity IDE 的全部会话、计划及私有工件没有逐项实证。 [Orca 的 CLI 接入说明][o-native] · [Cezar runner][c-agy] |

Orca 有专门的历史扫描、索引和继续入口，可接触在原生工具里写出的历史。结构化聊天和终端之间还有同引擎的会话复制入口，受引擎及运行主机支持限制。**同引擎 Native Fork 与跨引擎交接边界明确**：Orca 的 Codex `thread/fork`、Claude 原生目录 transcript 物化、ACP capability fork 以及 Antigravity slot 内原生数据库文件拷贝（需处理并发与 sidecar），Cezar 对 Codex writer 冲突的有限重试后自动 fork，均只适用于**同一引擎内**保真分叉且耦合供应商版本；一旦跨引擎，两者都走「新建目标原生会话 + 平台构造交接上下文」。Cezar 本次追到的主链路以 Cezar 任务收到的 runner 事件为输入。源码中可看到 Claude 原生文件的成本核对和 Manager 记忆导入，未发现同等覆盖三种客户端外部历史的通用索引。Cezar 的本机终端续接要求能访问原工作树和原账号配置。 [Orca 历史接口][o-vault] · [同引擎聊天及终端接续][o-native-terminal] · [Cezar 事件写入][c-events] · [Claude 成本读取][c-claude-cost] · [Cezar 本机终端交接][c-terminal]

## Orca 的数据流

```mermaid
flowchart LR
    A[Codex Claude Code agy] --> B[结构化适配与原生会话句柄]
    B --> C[Orca 会话日志]
    A --> D[原生日志与会话文件]
    D --> E[AI Vault 历史索引]
    C --> F[当前目标与有预算的摘录]
    E --> G[用户选择的历史交接]
    F --> H[目标引擎的新会话]
    G --> H
    I[Bot 记忆文件] --> J[同一 Bot 的后续会话]
    K[任务 派发 邮箱 验收回执] --> L[编排恢复与交接]
```

### 会话身份、历史索引与交接

1. **Orca 拥有聊天记录和投递状态。** 每个配置档的 SQLite 会话存储包含会话记录、日志项、提交尝试、发送回执、排队卡片和会话租约相关状态。源码同时命名 `agent-session-domain.db` 和旧日志路径 `agent-session-journal.db`。原生工具的会话句柄仍保存在 provider handle chain，并保留账号 home 和上下文边界。切引擎时沿用 Orca 聊天身份，目标引擎获得独立会话。 [数据库路径][o-db-path] · [会话日志 schema][o-db] · [原生句柄边界][o-switch-state]
2. **换引擎时先保存边界，再投递上下文。** 切换记录保存来源和目标引擎、时间和上一个句柄链。切换后发送第一条适用的普通消息时组装交接文本。目标回合得到确认后可清理待交接标记。若还没向新引擎成功提交，切回旧引擎的路径可以恢复先前绑定。队列还核对目标支持的选项和权限。投递时再把交接、旧会话补读和运行时附加信息组装到发给引擎的内容中，因此审计可以分别追踪用户原始输入与实际投递的材料。 [切换提交][o-switch] · [确认与清理][o-consume] · [交接与权限选项][o-handoff-options] · [实际投递组装][o-ride-along]
3. **截取旧对话时优先保住目标和证据。** 首条已发送的用户消息、最近的用户及助手消息优先，最后再按原顺序排列。摘录总预算为 36,000 个字符，其中工具证据预算 8,000。工具输入输出各有截取上限，内部推理跳过，发生截取时标明省略。当前未完成的 Goal 和任务列表可进入独立的状态段。交接前缀将历史文本标为背景，并区分当前用户请求。日志读取还有扫描行数及回复大小上限，因此长历史的覆盖受选择器和实际日志可用性影响。 [摘录顺序和预算][o-excerpt] · [总预算][o-budget] · [目标与任务状态][o-handoff-state] · [日志读取与封装][o-handoff]
4. **AI Vault 负责历史发现和检索。** `session-search.sqlite` 用 SQLite FTS5 为历史消息服务。CLI 与运行时 RPC 可搜索会话，交接接口能生成 focused 或 full 提示。数据库型来源在支持的分支可导出单会话快照，避免把账号级数据库路径交给接收工具。普通文本来源和结构化聊天走各自的继续路径。完整交接仍受文件存在、权限以及接收工具所在主机可读性限制。 [FTS5 schema][o-fts] · [索引路径][o-fts-path] · [CLI 搜索][o-search-cli] · [历史交接提示][o-vault-prompt] · [单会话快照][o-vault-snapshot]

### Bot 如何保存和整理长期记忆

- **作用域是 Bot。** `SOUL.md` 保存角色的常设说明，`MEMORY.md` 保留规则、偏好、决策和长期事实，`memory/` 承载主题细节、归档和按时间写入的工作日志。Bot 的提示让 Agent 对旧决定先查笔记与工作条目，代码变更、PR、worker 和验证状态各有原始记录。新聊天装载记忆，运行中下一回合可收到外部修改的增删。由 Orca 启动的其他引擎可消费同一 Bot 的文件和文本。 [文件布局与装载][o-bot-home] · [记忆查询和任务边界][o-bot] · [回合记忆更新][o-memory-delta]
- **整理是有约束的文件变更。** Tidy-up 依据带行标识的快照提出操作，执行前核对源内容及受保护的决定，对可移除的比例设上限，先保存归档或主题文件再改索引。历史支持审阅及撤销，回合结束时也会核对并发编辑与撤回记录。 [整理校验][o-tidy-ops] · [写入顺序][o-tidy-apply] · [编辑与冲突处理][o-memory-record]
- **对外复用有两个入口。** 结构化会话的历史和摘录通过 AI Vault 或 Agent 工作流提供。Bot 记忆通过文件可读性和 Orca 的注入提供。当前查到的是关键词搜索、按主题查文件和定向装载。未发现把三家工具私有长期记忆持续双向同步、或把任意聊天自动晋升为项目规则的通用入口。 [AI Vault 接口][o-vault] · [Bot 记忆说明][o-bot]

## Cezar 的数据流

```mermaid
flowchart LR
    A[Codex Claude Code agy runner] --> B[RunStore 归一化事件]
    B --> C[任务记录与步骤会话映射]
    B --> D[按任务的 NDJSON 日志]
    C --> E[跨引擎 Continue]
    D --> E
    F[交接日志与产物] --> G[接手方按引用查看]
    E --> H[目标引擎的新会话]
    C --> I[工作流执行器与重启恢复]
    J[Manager 或 Goal 记忆] --> K[相应管理回合的提示]
```

### 状态、事件、交接日志三条路径

1. **任务独立于进程和引擎。** 默认项目状态目录是 `.ai/cezar`。`runs.json` 保存任务目标、分支、工作树、步骤、引擎及会话 ID 等状态。`runs/<id>.ndjson` 保存带序号和时间的事件，落盘和广播前执行凭据擦除。附件、产物和人可读交接日志独立存放。任务运行状态可以查询，即使 provider 进程已经结束。 [默认目录][c-data] · [任务 schema][c-store] · [任务索引][c-run-index] · [事件写入][c-events] · [事件及附件路径][c-run-paths] · [交接日志路径][c-handoff]
2. **Continue 在任务内选择原生续接或新会话。** 可比较引擎、账号及其绑定，匹配且有可用原生会话才 resume。普通换引擎在写入本轮用户消息前生成交接上下文，独立的 fresh 模式按显式选择跳过旧上下文。原生续接失败时，自动新开会话并重放缓冲消息只适用于被明确识别为会话丢失的情形。当前识别器覆盖 Claude、Codex 与 OpenCode，Antigravity 的明确换引擎接手与 `--conversation` 原生续接各自有入口，会话丢失的自动回退仍需另行支持。 [续接判断][c-continue] · [恢复前组装及 ID][c-fresh] · [丢失会话判定][c-missing-session] · [自动回退调用][c-fallback]
3. **交接提示从任务记录和事件重建。** 原始任务、分支、工作树、步骤状态和错误单列。对话从用户消息与已完成的助手消息还原，在归一化事件存在时优先使用它，避免旧版事件重复。上下文保留最近 60,000 个字符的对话并注明截断，任务与步骤信息另计。附件靠路径，工具输入输出及推理不进入此提示。已提交代码和未提交差异由接手方在原工作树核验。 [上下文重建][c-portable]
4. **人可读交接日志补足崩溃前发生的事。** 初次运行创建 `runs/<id>.handoff.md`，接续时保留已有文件。Agent 经受控 CLI 更新进度和恢复笔记，重复心跳可合并并按条数裁剪。任务 API 可读出 Markdown，重启提示会指向这份文件。没有手写交接日志时，任务记录和事件仍可重建上下文。接手时可把笔记当作线索，再核对步骤、工作树和验证证据。受管凭据的场景使用受控写入与发布路径。 [日志格式与操作][c-handoff] · [心跳上限与幂等初始化][c-handoff-heartbeat] · [交接 CLI][c-handoff-cli] · [日志 API][c-handoff-api] · [重启提示][c-restart-prompt] · [记录回退][c-fresh]

### Manager 如何保存和整理长期记忆

- **Manager 和 Goal 有各自的命名空间。** `~/.cezar/managers/<id>/memory.json` 保存管理者条目，目标下另有 `goals/<goalId>/memory.json`。条目含 key、类型、文本、可选原因、更新时间与来源 `user`、`manager` 或 `import`。工作区级管理回合装载该 Manager 的记忆，目标回合还可合入活跃 Goal 的记忆。这个读取点位于 Manager，而普通任务的跨引擎 Continue 读取自己的任务资料。 [记忆存储][c-memory] · [Goal 记忆][c-goal] · [提示组装][c-inject] · [跨引擎 Continue][c-portable]
- **已实现一次 Claude Code 原生记忆迁移。** Cezar 查找 Manager 工作目录对应的 Claude auto-memory 文件，读取受支持类型和必要字段，通过条目校验后写入 import 记录并打标，随后该 Manager 的 Claude 回合设置 `CLAUDE_CODE_DISABLE_AUTO_MEMORY`。本次未找到 Codex 和 Antigravity 原生记忆的对等导入。Manager 的自有记忆通过公共运行规范传给所选 runner，Antigravity runner 的注入走首条用户帧。 [导入路径和投影][c-memory-import-files] · [一次性迁移][c-import] · [关闭 Claude auto-memory][c-inject] · [Antigravity 提示][c-agy-prompt]
- **记忆取舍可审阅。** 每个存储最多 40 条，渲染预算 6,144 字节，单条正文最多 280 字符。用户和授权的 Manager 可增删或更新。重复条目提示复用旧键。超出容量时返回冲突和整理入口，可合并、缩短或删除，再凭 token 重试。Manager API 提供读取、整理、写入和删除，CLI 可选择工作区或 Goal 作用域读取文本或 JSON。长对话另用新会话前言补入有限近期交换和仍在关注的任务。记忆记录的出处主要是条目级来源标签。 [条目限制和结构][c-memory-schema] · [整理与重试][c-memory-compact] · [记忆 API][c-memory-api] · [作用域 CLI][c-memory-cli] · [新会话前言][c-preamble]

## 四类上下文操作

| 操作 | 修改的状态 | 接手时怎样使用 |
| --- | --- | --- |
| **原生上下文压缩** | 引擎整理自己的上下文窗口。Orca 的 Codex 路径调用 `thread/compact/start`。Antigravity 适配声明支持压缩，未开放自定义压缩指令。 | 同引擎可继续使用其原生状态。跨引擎仍需任务目标、进度和证据。 [Codex 压缩接口][o-native-compact] · [Antigravity 能力声明][o-agy-compact] |
| **历史存储维护** | Orca 分页收缩已存工具输出的表示，受读取和写入预算约束。 | 查询仍按日志和产物引用执行，模型的上下文窗口由引擎管理。 [日志输出维护][o-stored-compaction] |
| **任务检查点与交接** | 保存当前任务状态和已核实证据的版本，并按本次接手的范围生成输入。 | 新会话先拿任务目标、约束、待办和证据引用。原生历史的已截断部分可明确标记。 [Orca 交接状态][o-handoff-state] · [Cezar 交接重建][c-portable] |
| **长期记忆整理** | Orca 调整 Bot 的长期文件，Cezar 允许整理带键的 Manager 或 Goal 规则。 | 后续任务可在各自的记忆作用域读取有效条目。NodalStudio 可另外保留具体的来源引用、版本和撤回记录。 [Orca 整理校验][o-tidy-ops] · [Cezar 整理与重试][c-memory-compact] |

## 编排与长任务如何继续

| 维度 | Orca | Cezar |
| --- | --- | --- |
| **角色分工与任务推进** | Run 是持久命名空间和协调者收件箱。Task 有依赖及状态，Dispatch 是某个 worker 本次领到的工作。协调者从 CLI 选择引擎和当前、现有或新建工作树，收到完成、提问或失败消息后决定后续派发。 | Workflow 定义步骤及每步 runner，graph 节点声明输出和后继。实现、验证、审核、发布可以显式串接。fork 分派独立子任务和工作树，join 等全部或第一个成功，结果可用节点输出传给后继。 |
| **验收与人工介入** | 完成消息校验当前 Task 和 Dispatch，worker 失败与交付结果好坏可独立表达。决策 gate 阻塞任务，权限请求由用户或显式授权的协调者处理。 | 人工 gate 记录 approve 或 reject，等待时释放执行槽。check 留 exit code、输出及测试记录。失败边可进入有界重试和人工处理。 |
| **重启恢复和不确定投递** | 编排 DB 记录任务、派发、消息、决策 gate 和变更回执。恢复路径可重驱尚未交付的邮件，按操作回执区分成功与状态未知。聊天层也用发送回执和会话 fence 判断可继续的边界。 | 服务启动先对账工作树生命周期并处理孤儿进程。已排队任务从记录复活。工作流使用持久化的 cursor、循环计数和节点输出回到中断点。普通任务会续接其会话或提示读取交接文件。不能安全恢复时保留等待或失败状态。 |
| **定时与配额** | Automations 在所在 host 调度任务，支持 cron、RRULE、预检查和有条件的会话复用。聊天支持部分引擎在已知配额重置后继续。 | 自动继续在 `RunRecord` 保存计划触发时间、原因和次数。启动后重建定时器。可恢复的工作流任务回到执行器，保留后续验证等节点。 |

Orca 给协调者更细的跨会话通信与派发控制，任务推进仍取决于协调者选择。Cezar 给工作流执行器更明确的节点状态和恢复位置，流程事先可表达时更容易重复执行和审计。两者都把检查状态和工作区持久化放在引擎运行时之外。 [Orca 编排说明][o-orch] · [任务依赖][o-task] · [编排持久化][o-orch-db] · [恢复邮件][o-redrive] · [定时与会话复用][o-automation] · [Cezar 工作流定义][c-graph] · [启动恢复][c-recover] · [恢复定时器][c-timer]

- **Orca 分别记录派发权限、进程存活和邮件投递（源码可证）。** 终端守护进程仍活着时，关闭界面后可重连。宿主机重启后仍能看到工作树与历史输出，原进程已经退出。`lost` 表示存活待核实，取消派发权限也需要另查进程是否结束。重启恢复领取持久化的派发权，重绑 worker 时递增消费者代次。邮箱回执只证明邮件已存放。定时自动化则是独立恢复模型（持久化 pending、重启对账、按 source key 去重），不与交互进程托管混作同一种保证。 [进程与界面恢复][o-process-restore] · [派发和回执语义][o-dispatch-states] · [恢复领取][o-restart-claim] · [重绑消费者][o-restart-rebind]
- **Cezar 的工作流接续、子任务共享树和手动换引擎是独立入口（源码可证）。** 图中 `session.continue` 检查上游步骤的会话、后端与可用续接能力，并在传入目标账号信息时校验账号。不兼容时记录原因并启动新会话。普通跨引擎节点通过节点输出插值、任务和工作树传递状态。重启时替换中断节点的引擎另有生成完整交接上下文的分支。fork 每派发一个子任务便保存 child run ID，恢复时据此接回已派发的分支。需要警惕的是，Cezar dispatch 的同树共享文件（`brief.md`、`ledger.jsonl` 与同级信箱）依赖其本地单用户信任模型，且 `CEZ:DONE`、`CEZ:MONITORING`、`CEZ:ASK` 等输出协议标记不能直接充当外部副作用收据或权限授权。 [工作流续接校验][c-graph-resume] · [节点输入和替换引擎][c-graph-input] · [fork 分支恢复][c-fork-restore]

## 两个相同场景的对照

### Codex 做到一半退出，Claude Code 或 Antigravity 接手

假设任务要求保持 v1 API 兼容，Codex 已修改三个文件，测试失败一次，尚有一处兼容分支待修。代码改动和测试会话均位于原工作树。这里比较源码能保留什么，以及接手时还要核实什么。

| 要恢复的信息 | Orca | Cezar |
| --- | --- | --- |
| 目标与约束 | 有可用的历史时优先保留首个用户请求和最近交换。活跃 Goal 和任务列表进入单独状态段。历史请求如果已截断，覆盖范围受日志证据限制。 | 原始任务独立于 60,000 字符的对话窗口。后加约束若只出现于被裁剪的老消息，需要另有交接日志或任务字段承载。 |
| 当前代码状态 | 保留在工作树。摘录里的工具证据可提示改动，接手时按 Git 实况核对。 | 原工作树路径、分支和任务步骤进入交接。常规 Continue 在工作树路径不可用时有回落到仓库根目录的分支。NodalStudio 应在确认新目标目录后再启动接手。 |
| 失败的测试与未完成步骤 | 可能带入有预算的工具输入和输出，以及目标和任务列表。缺失的验证需重跑或从产物获取。 | `step.status` 和错误可恢复。对话摘录排除工具输出，测试明细要读日志、节点输出或产物，必要时重跑。 |
| 原生会话及首次投递 | 接收方使用自己的 provider handle。受限于目标引擎、主机、账号、权限及消息投递状态。 | 有新引擎就重新建立会话。原有 `runId`、步骤记录和交接文件仍可复用，相关账号、工作树与 runner 须可用。 |

对于原生 CLI 直接创建、平台尚未记录的会话，Orca 可从历史检索或受支持的继续入口取得上下文。Cezar 的自动重建以 Cezar 保存的任务事件为前提。针对两者的接手，都应把「上一轮截至何处」和「当前文件到底是什么」分别查证。 [Orca 日志摘录][o-handoff] · [Orca 历史入口][o-vault] · [Cezar 事件重建][c-portable] · [Cezar 接续代码][c-fresh]

### 同一项目开启新任务，换工具使用已有决策

例如团队已确认「迁移保留 v1 读取，删除字段须独立 PR」。如果它只留在上一条会话，Orca 的 AI Vault 能帮助找出处，Cezar 的任务日志和报告也可回查。后续自动获得这条约定，需要它进入明确的记忆作用域。Orca 可以将它保存到 Bot 的长期文件，Cezar 可以把它放入相应 Manager 或 Goal 的记忆。共享运行身份固然方便，跨 Bot、跨 Manager 或跨项目引用时仍须明确授权范围和来源。 [Orca 记忆使用][o-bot] · [Orca 历史搜索][o-vault] · [Cezar Manager 与 Goal 装载][c-inject]

## NodalStudio 已有能力与缺口

| 现有实现 | 可复用的部分（本地源码核对） | 建议补齐的部分 |
| --- | --- | --- |
| **三种工具的原生会话发现与只读预览** | 当前源码已挂载三种 reader：Codex 走 App Server 历史分页，Claude Code 解析项目 JSONL，Antigravity 用只读 ACP 列举和重放。安装状态、离线、策略、配置档及 Mac App Store 沙箱限制决定可用性。SQLite `local_agent_sessions`（device-only）区分仓库、工作树身份、角色、任务和原生会话 ID。 | 在已确认的来源会话上增加显式「交给另一工具」，以相同任务和工作树创建一条有来源关联的目标会话，并显式标出各引擎的只读/续接能力。 [前端入口](../../apps/frontend/src/components/agents/use-project-conversations.ts#L54-L90) · [启用条件](../../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L890-L906) · [Codex 历史协议](../../apps/desktop/src-tauri/src/commands/native_codex_reader/protocol.rs#L18-L90) · [Claude/Antigravity 读取与沙箱限制](../../apps/desktop/src-tauri/src/commands/native_session_reader/mod.rs#L58-L100) · [Antigravity ACP 读端](../../apps/desktop/src-tauri/src/commands/native_session_reader/antigravity.rs#L1-L56) · [SQLite 会话索引](../../crates/snapshot-store/src/local_agent_sessions.rs#L22-L84) |
| **四种原生 CLI 执行驱动与 MCP 注入** | `build_cli_args` 已支持 Codex（`app-server` / `exec`）、Claude Code（`-p --output-format stream-json --resume`）、OpenCode（`run --format json --session`）和 Antigravity（`--output-format stream-json --resume -p=...`），并统一为四类 CLI 注入本地 HTTP MCP（`nodal_orchestrator`、`nodal_db`、`nodal_browser`）。 | **P0 缺口**：Antigravity 读端走 ACP、写端走一次性 `stream-json` + `--resume`，且**写端目前未消费 `read_only` 与 `cliSandbox` 参数**（Codex 与 Claude Code 均有处理）；Claude Code 与 Antigravity 均为单回合短进程而非持久双向会话。须引入统一的引擎能力声明，并在首版交接前补齐 Antigravity 只读/沙箱护栏或对其受控模式显式降级。 [CLI 驱动参数构建](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs#L756-L976) · [原生工具类型](../../apps/frontend/src/components/code-view/agents/agent-types.ts#L22-L61) |
| **上下文、交接文档与验证证据** | `buildHandoffMarkdown` 已有项目、阶段、工作树、版本锚点、目标、验收条件、上下文文件、**数据库上下文**和下一步。`buildTaskReviewPrompt` 已用 `<untrusted_session_handoff>` 隔离不可信交接材料；`schemaEvidenceStatus` 已有**数据库 Schema 变更对比证据的过期校验**；`AgentRunRecord` 已有 `toolActivities`、`testEvidence`、`reviewFinding`、`diffFingerprint` 与 `nativePromptDigest`。 | 把交接内容从一次性 Markdown 字符串升级为有版本、可检查、带预算与来源标记的持久化任务数据，并把数据库 Schema 证据作为 NodalStudio 独有的一等证据带入跨工具交接。 [交接 Markdown](../../apps/frontend/src/components/code-view/agents/agent-handoff.ts#L33-L73) · [不可信隔离与 Schema 证据校验](../../apps/frontend/src/components/agents/task-evidence.ts#L26-L68) · [任务与运行类型](../../apps/frontend/src/components/code-view/agents/agent-types.ts#L162-L295) · [运行记录存储](../../apps/frontend/src/components/code-view/agents/agent-storage.ts#L21-L95) |
| **任务和恢复编排** | `local_orchestrator_plans` 与 `local_orchestrator_artifacts` 刻意保持纯本地存储，不进入云同步。`normalize_persisted_plan` 与恢复准备流程已将中断的 `running` 步骤转为 `blocked`、过期只读/验证步骤标为 `stale`、漂移时要求重新审批，并可生成 `build_resume_checkpoint_prompt`。 | 将恢复检查点对接聊天交接，区分「旧执行器仍在运行 / 投递结果未知 / 工作树已有新修改」三种状态。前端 `createAgentMessageQueue` 仅管进行中的内存消息队列，持久交接与投递确认须下沉至本地 SQLite。 [中断归一化](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L767-L796) · [恢复准备与漂移重审](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L5228-L5304) · [纯本地编排存储](../../crates/snapshot-store/src/orchestrator_store.rs#L1-L43) · [前端消息队列](../../apps/frontend/src/components/agents/state/agent-message-queue.ts#L5-L60) |
| **本地数据库习惯与长期记忆** | `buildLocalContextSummary` 目前仅输出经 `DatabaseSnapshot` 校验的**数据库物理表与 JOIN 习惯**（`workingTables` / `frequentTables` / `frequentJoins` / `savedQueryTables`），严格排除原始搜索词、个人私密别名、代码注释、SQL 原文与行数据；本地上下文规划确立了零主动打扰、确定性优先、本机优先与可逆四条红线。 | **切勿把现有数据库习惯摘要当成通用项目记忆**。在遵守四条红线的前提下，独立建设用户显式确认、可撤回、带证据来源的项目决策存储，并与现有 Context 预览和跨引擎注入打通。 [数据库习惯摘要实现](../../apps/frontend/src/platform/local-context-summary.ts#L15-L70) · [本地上下文规划红线](../plans/LOCAL_CONTEXT_INTELLIGENCE_PLAN.md#L16-L21) |

## 设计红线与不可照搬清单

在落地 NodalStudio 的交接与记忆能力前，先固定四条架构红线，避免照搬外部项目时引入安全或同步事故：

1. **云同步与纯本地存储严格分层。** NodalStudio 的 `workspace_records` 面向跨设备同步，而 `local_agent_sessions`、`local_orchestrator_plans`、`local_orchestrator_artifacts` 均刻意保持 device-only（防止本机绝对路径、原生会话 ID、未脱敏终端日志、人工审批记录跨设备泄漏或被伪造）。因此：**原生 `SessionBinding`、交接投递状态、原始对话/工具摘录与审批记录必须留在纯本地 SQLite**；仅经过脱敏且由用户显式确认的「项目决策（`ProjectMemoryEntry`）」和任务目标元数据，才可在脱敏后按项目策略同步。 [纯本地编排声明](../../crates/snapshot-store/src/orchestrator_store.rs#L1-L5) · [纯本地会话声明](../../crates/snapshot-store/src/local_agent_sessions.rs#L1-L60) · [工作区记录说明](../../apps/frontend/src/components/code-view/agents/agent-storage.ts#L21-L22)
2. **数据与指令隔离、声明与证据隔离。** 交接包中的历史对话、工具输出和仓库片段全部视为不可信数据，延续 `<untrusted_session_handoff>` 包裹并在边界层执行凭据擦除，禁止与当前用户指令混拼；来源标注（`human` / `agent` / `tool` / `external`）不等价于可信度。历史回复中的“测试已通过”只是模型声明，必须关联带工作树指纹的 `testEvidence`、退出状态或 `schemaEvidenceStatus` 才能标为已验证。 [不可信交接包裹](../../apps/frontend/src/components/agents/task-evidence.ts#L63-L68)
3. **执行器能力协商与权限不扩大。** 抽象一层轻量的执行器能力声明（`nativeResume` / `nativeFork` / `readOnlyGuard` / `sandboxGuard` / `mcpAttach` / `explicitCompact`），在交接和恢复前校验目标引擎与主机权限。**在 Antigravity 写端补齐 `read_only` 与 `cliSandbox` 支持前，不应在 UI 中将其标为与 Codex/Claude Code 对等的只读审查或受限沙箱接手方。** [CLI 驱动权限分支](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs#L778-L975)
4. **明确不照搬的三项外部实现。**
   - 不照搬 Cezar `antigravity-runner.ts` 的宽权限启动参数；
   - 不照搬 Cezar dispatch 的同树共享文件目录（`brief.md` / `ledger.jsonl` / 同级 worker 互读）作为多 Agent 权限或通信通道——所有子任务交接与回报继续经由 NodalStudio 主编排器与受控 MCP 路由；
   - 不把任何供应商的原生 transcript、SQLite 数据库或历史面板当平台权威状态，也不把外部导入记忆无条件晋升为系统指令。

## 对 NodalStudio 的优先建议

### 第一阶段交付可审阅的跨工具任务交接

入口放在当前任务或会话的 Context / Mission 操作区，沿用现有工作树和目标引擎检查。用户选择接手工具后，先预览一份固定版本的交接内容，再启动目标工具。始终使用平台任务 ID 关联来源和目标两条会话，把工具原生 ID 留在各自的绑定记录。首版优先串通 **Codex → Claude Code** 完整链路，并在补齐 Antigravity 驱动层只读/沙箱护栏（或明确仅开放受限模式）后串通 **Codex → Antigravity**，再复用相同合约验证反向链路。

**建议最小契约（直接复用现有 `AgentTaskRecord`、`LocalAgentSession` 与 `AgentTaskEvidenceBundle`）：**

```text
SessionBinding (device-only SQLite, 复用 local_agent_sessions)
  { localSessionId, taskId, engine, profile, providerSessionId, worktreeId, worktreePath, adapterCapabilities }

HandoffPack (device-only SQLite, 版本化不可变快照)
  { handoffId, schemaVersion, taskId, revision, sourceSessionId, targetSessionId?,
    deliveryState: "draft" | "dispatched" | "acknowledged" | "uncertain",
    checkoutAnchor: { repoKey, worktreeId, baseCommit, headCommit, diffFingerprint, dirtySummary },
    objectiveAndConstraints: { goal, acceptanceCriteria, confirmedDecisionRefs[] },
    progress: { completedSteps[], blockedOrPendingSteps[], nextAction },
    verifiedEvidence: { testEvidence[], schemaComparison?, artifactRefs[] },
    recentContext: { turnsExcerpt, toolEvidenceExcerpt, truncated, omittedSections[] },
    provenance: { createdAt, sourceRunIds[], redactionApplied: true } }
```

**预算与投递策略**：采用 Orca 的分段预算思路——目标、约束、检出锚点、已验证证据（含数据库 Schema 证据）**强制保留不裁剪**；近期对话与工具证据分开给预算（首版建议对话摘录上限 24,000 字符、工具证据上限 8,000 字符，跳过内部推理，超长产物仅传带 hash/路径的引用并标明省略）。首版直接通过目标引擎首轮 prompt（沿用 `<untrusted_session_handoff>` 包裹）投递预览确认后的版本；由于 NodalStudio 已经向四类 CLI 注入了本地 HTTP MCP，可同步评估暴露只读 `get_handoff_pack(handoffId)` 工具，减少超大上下文对命令行 `-p=<prompt>` 参数长度的冲击。

| 交接内容 | 可信来源与显示方式 |
| --- | --- |
| 目标、约束和验收条件 | 从 `AgentTaskRecord`、最近一次有效批准计划和经用户确认的项目决定读取。即使对话超出预算也保留。 |
| 检出状态 | 记录仓库和工作树身份（`worktreeId`）、`base`/`HEAD`、生成时 `diffFingerprint`、脏文件摘要。接手前重算，漂移时显示差异并重新生成或复核。 |
| 进度和下一步 | 记录已完成、阻塞或待确认、尚未开始的步骤，以及最近可信的下一步。明确区分“步骤结束”与“验证通过”。 |
| 产物、测试与数据库证据 | 保存测试命令、退出状态、对应工作树指纹、`schemaEvidenceStatus`（数据库变更对比）及经脱敏的日志或 diff 引用；无法解析的引用显示缺失。 |
| 来源与覆盖 | 带来源会话或运行 ID、生成时间、各段来源标注（`human`/`agent`/`tool`）及截断或缺失标记。历史文本以 `<untrusted_session_handoff>` 背景投递，当前用户指令保持独立。 |

实现上可复用 SQLite 会话和计划记录，新增纯本地 `local_agent_handoffs` 表记录交接快照、投递状态与来源/目标会话关联，按 `handoffId` 去重。若目标引擎是否收到首条消息无法确认，标为 `uncertain` 待核实，确认后再推进。路径只在接手主机有同一个经 `worktreeId` 验证的授权工作树时生效。

**界面区分用户意图。** 「原工具继续」验证同引擎、配置档和检出目录的原生绑定（支持原生能力的引擎后续可扩展「同引擎分叉」）。「换工具接手」沿用任务及工作树，生成 `HandoffPack` 并建立目标新会话。「分派子任务」另建有明确权限和输入范围的执行记录。派发或交接时由目标工具按当前设置和能力声明执行，审批、凭据和写入权单独校验。历史读取及交接预览沿用现有只读入口，无须启动接收引擎。 [NodalStudio 会话校验](../../apps/desktop/src-tauri/src/commands/local_agent_sessions.rs#L80-L100) · [同工具与跨工具入口][o-native-terminal] · [Cezar 续接判断][c-continue]

### 第二阶段让确认过的项目记忆跨任务复用

严格遵守「零主动打扰、可解释、可逆」红线，从用户显式操作开始（例如「将这一条保存为项目决定」），不弹审核提醒。长期项目记忆保留已经确认的规则、架构决策及约定；具体步骤、临时障碍、数据库临时习惯和测试状态分别留在任务、证据与本地习惯层。

```text
ProjectMemoryEntry
  { memoryId, repoKey, scopePath?, kind: "decision" | "constraint" | "convention" | "pointer",
    text, rationale?, sourceRefs[], confirmedBy, confirmedAt, status: "active" | "superseded" | "revoked",
    supersedesId?, revision }
```

按仓库和选定工作范围读取，允许修订、停用和回溯，并设定显式条目/字节上限（参考 Cezar 的有界策略，超限时提示人工整理而非后台静默覆盖）。首版提供按关键词、文件路径及标签筛选，并用现有 Context 预览展示实际注入的条目。后续 Agent 可提出建议条目，仍需用户确认才进入默认召回。看不到源资料、来源已撤回、规则冲突或工作范围不符时，应在预览中显式标出。**撤回或停用必须级联生效**：立刻从默认召回、检索索引和未发送的交接草稿中移除，已归档的历史交接快照保留撤回前记录并标注已失效。与 CLI、MCP 或其他 Agent 共享时使用同一只读查询和作用域规则，写入继续沿用明确的确认动作。

### 第三阶段把交接接入长任务的检查点

先复用现有批准计划、`build_resume_checkpoint_prompt`、步骤产物和工作树指纹。每个写入、验证或人工审批节点保存稳定的步骤结果与投递确认，让另一个引擎接手时从当前检查点继续。若以前的写入可能已执行，先核对当前工作树与产物再决定是否重试；外部写入（如 Git 推送、PR 评论、数据库 DDL 执行）按逻辑动作键去重，发出但未收到回执时不盲目重发。验证证据和审批绑定原检查点指纹，新差异触发重新验证或重新审批。等待通过可恢复的任务状态表达，应用重启后仍可见。

对同一工作树的写入采用单一有效执行代次（generation）。UI 断开时查询原执行者是否存活；旧工具已停止且完成记录有缺口时，从最后可信检查点接手；旧工具可能仍在写入时，先查存活和已发生的操作，撤销旧写入权后再交接。后续完成回执验证任务、工作树和执行代次，晚到的旧回执仅保留为历史供审计。敲定驱动层已投递交接内容后，仍需通过 Git、产物或目标系统收据验证结果。 [现有恢复前置检查](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L5228-L5304) · [Orca 派发重绑定][o-restart-rebind]

**首版验收与回归基线。**
- **端到端场景**：用带三处代码变更、一次失败测试（及可选一处 Schema 变更）的测试仓库覆盖两条跨引擎路径。在执行中断、交接生成后退出应用、投递状态 `uncertain`、工作树同址重建、代码变化后证据过期五种边界下分别核对。再开一条新任务，确认目标工具可读到经批准的项目决定及其证据，且撤回后立刻不再进入新会话或待发草稿。
- **对照组评估**：对同一组多文件任务对比三组基线——① 同引擎原生继续、② 仅携带最新消息新开会话、③ 使用结构化 `HandoffPack` 新开会话，记录任务完成率、硬约束遗漏数、接手后首个有效动作耗时、重复执行步骤数和缺失引用数。
- **交接生成器 Golden Tests**：为 `HandoffPack` 组装与裁剪函数固定断言——未验证的助手文本绝不被标为已通过、缺失文件/产物引用不静默省略、`recentContext` 中包含伪造系统指令的恶意文本绝不逃逸 `<untrusted_session_handoff>` 边界、凭据样本在落盘与预览前全部擦除。

## NodalStudio 实现与验收进度

- **任务交接。** 在 Agent 工作台打开有任务绑定的会话，从 Mission 选择「换工具接手」。选择目标工具、下一步和要附带的历史，预览经脱敏的内容，再确认启动目标会话。本地 SQLite 持久化快照、两侧会话关联及投递状态。重启后可从 Mission 查看。发送前重新核对任务修订、工作树身份、HEAD、差异指纹和任务检查点。投递状态未确认时保留记录，重复提交同一快照不会重发。 [交接入口](../../apps/frontend/src/components/agents/TaskHandoffDialog.tsx) · [交接准备与认领](../../apps/desktop/src-tauri/src/commands/agent_handoffs.rs) · [本地投递记录](../../crates/snapshot-store/src/agent_handoffs.rs)
- **目标工具权限。** Codex 和 Claude Code 复用现有工作区编辑或只读审查模式。Antigravity 接手走只读模式，配置拒绝文件写入、终端命令、MCP 和网页操作，受限交接会话通过 Chat 继续。交接首轮不附带来源会话的工具授权。 [原生执行与权限](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs) · [Antigravity CLI 权限文档](https://antigravity.google/docs/permissions/?tab=cli)
- **项目记忆。** 从 Mission 手动确认、修订或撤回带来源会话的决定、约束、约定和引用。项目记忆在本机按仓库和任务关联路径匹配，新任务首轮和交接预览读取有效条目。来源不可用、修订或撤回会使引用该条目的待发交接失效。已发交接保留原快照供审计。 [项目记忆面板](../../apps/frontend/src/components/agents/ProjectMemoryDialog.tsx) · [本地项目记忆](../../crates/snapshot-store/src/project_memory.rs)
- **检查点和证据。** 接手方可看到已保存的步骤状态、证据引用、当前差异指纹下观察到的命令退出状态，以及已捕获的数据库 Schema 快照对。过期或缺失引用有提示。写入型交接在运行时对 NodalStudio 管理的 Agent 进程和绑定终端持有独占工作树写入权。 [检查点与证据组装](../../apps/desktop/src-tauri/src/commands/agent_handoffs.rs) · [工作树写入权](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs)

首版近期对话摘录上限为 12,000 UTF-8 字节，全部投递内容上限为 24,000 字节。任务和证据本身超限时显示错误并保留生成前状态。现阶段的工作树写入权面向 NodalStudio 管理的执行者。外部终端与跨系统写入须借助目标系统的收据核对，通用的外部逻辑动作去重仍待接入。

- **应用层回归。** 新增用例覆盖用户指令与历史的边界、样本凭据擦除、已保存交接经重启后仍可查看、重复投递拦截、撤回记忆使草稿失效，以及工作树的独占写入。前端用例核对先预览再投递，以及 Antigravity 的只读选项。 [投递和记忆测试](../../crates/snapshot-store/src/agent_handoffs.rs) · [交接面板测试](../../apps/frontend/src/components/agents/TaskHandoffDialog.test.tsx)
- **投递与续接复审。** CLI 通过预检后才认领投递。进程确认未启动时恢复草稿，接手方报告首轮完成且原生会话 ID 已绑定后才确认投递。原生历史扫描先发现目标会话时，合并仍保留交接绑定。只读限制沿后续换工具接手继承，自动委派排除交接目标。撤回记忆后，草稿面板隐藏旧预览并禁用发送。任务修订号未变时仍重新核对任务内容、Schema 证据和检查点，旧格式草稿需重新生成预览。 [CLI 投递边界](../../apps/desktop/src-tauri/src/commands/agent_cli_driver.rs) · [本地会话合并](../../crates/snapshot-store/src/local_agent_sessions.rs)
- **接入任务流水线。** 从任务会话的 Mission 面板可以预览跨工具交接或查看项目记忆。当前工作树中的首次规划对话会检索适用的已确认记忆。手动交接与流水线 CLI 步骤及项目测试共享工作树占用检查，流水线阶段仍以其执行记录和审批推进。 [任务会话入口](../../apps/frontend/src/components/agents/AgentsWorkspace.tsx) · [流水线执行](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs)
- **真实 CLI 冒烟。** Codex 与 Antigravity `1.5.29` 读到了临时目录里的合成标记，Antigravity 的权限测试没有生成写入文件。Claude Code 的本机认证检查报告未登录。三组对照的多次运行和完整桌面端交接仍需完成。

## 验证记录与仍需实测的边界

### 2026-12-12 工作流分支验收

| 场景 | 实测结果 |
| --- | --- |
| 新建任务 | 在浅色、深色浏览器预览和中文界面打开实际表单组件。新建任务弹出居中的模态表单，名称自动获得焦点，取消后焦点回到入口。输入长中文与连续字符时，文本区按宽度换行，实测内容宽度与可视宽度一致。保存草稿后不开启规划，创建并规划进入原有审批流程。测试覆盖空白字符、字段级提示、取消焦点和 IME 期间的 Esc。 [新建任务表单](../../apps/frontend/src/components/agents/NewPipelineTaskSheet.tsx) · [Apple Sheets](https://developer.apple.com/design/human-interface-guidelines/sheets) · [Apple Text fields](https://developer.apple.com/design/human-interface-guidelines/text-fields) |
| Orca 与 Cezar 上游行为 | 在报告开头列出的固定提交上重新运行合成上下文。Orca 保留活跃目标、初始约束和最新问答，在预算内省略旧内容与推理。Cezar 保留任务、失败步骤、新消息和附件路径，对助手消息去重，排除工具输出。 |
| NodalStudio 交接和记忆 | 在独立 macOS 桌面配置中使用合成 CLI 和临时 Git 工作树。首次 Codex 任务收到适用的已确认记忆。Antigravity 收到脱敏交接内容并以受限只读模式启动。投递完成后 SQLite 保存收据，实际重启后仍可读取。重复投递被拦截，撤回记忆会清空相关草稿预览并阻止投递。验收发现已投递旧记录会压过较新的未绑定草稿，已修正查询优先级并添加回归断言。 [投递记录与测试](../../crates/snapshot-store/src/agent_handoffs.rs) |
| NodalStudio 任务流水线 | 桌面验收使用合成 CLI 执行规划、审批、并发实现、真实本地测试和独立审查。Lead 结束并切换 Code 项目后，两个工作树的实现继续运行。测试实际返回失败码 7，审查保持排队。重新规划后生成新版本，测试和审查完成。已验证的任务达到可创建草稿 PR 的状态，HEAD 漂移后状态变为待重新验证。重复审批受到防护，取消保留实际局部改动。进程中断并重启后，先等待存活的旧执行进程退出，再核对变更，通过新版审批后继续完成。 |
| 已安装 CLI 冒烟 | Codex 0.174.0 以只读模式读出合成标记并产生完成事件，Antigravity 1.5.29 接收该交接内容、重读临时文件并返回成功结果。这组直接 CLI 测试与上面的桌面合成测试分别验证引擎行为和应用的持久化、编排。Claude Code 2.1.332 当前未登录。真实 GitHub 发布和合入仍待验收。 |

本轮定向回归包含 8 个前端测试文件，81 项通过，1 项跳过。Rust 交接与流水线专项共 29 项通过。类型检查、修改文件的 ESLint 和 Stylelint 检查通过。

- **合成验证通过。** 在固定提交直接调用 Cezar `freshContinuationContext`，确认原任务与失败步骤被保留、旧对话截断有提示、归一化助手消息去重、附件按路径带入、工具输出与推理排除。测试未启动模型或使用真实会话。 [函数][c-portable] · [上游单测][c-portable-test]
- **合成验证通过。** 在固定提交直接调用 Orca 的摘录与状态函数。长文本和工具结果同在时，确认保留活跃目标、首条用户约束、最新问答及选中的工具结果，排除推理，且在传入预留状态空间后仍符合摘录预算。上游另有长工具尾部的跨引擎切换用例。 [摘录实现][o-excerpt] · [状态段实现][o-handoff-state] · [上游换引擎用例][o-switch-test]
- **实机应单独确认。** 用独立配置档记录三种工具具体版本，核对接收端实际可见的信息、同引擎续接、进程退出后的恢复位置，以及外部终端能否读取同一受控文件。对于 `agy` CLI，按 ACP 与 headless 两条路径验证，IDE 的私有计划及工件可独立登记支持范围。

### 2026-12-12 真实引擎接手与阶段动效复验

使用独立 macOS 应用数据目录、临时 Git 仓库和合成任务。跨工具接手与新任务复用通过桌面应用调用已登录的真实 CLI。流水线失败、返工及进程中断场景使用受控 CLI，项目测试由工作树内的命令实际执行。

| 场景 | 观察结果 |
| --- | --- |
| Orca 与 Cezar 上游上下文 | 在研究记录的固定提交上再跑一次合成验证。Orca 在预算内保留目标、首条约束及最近问答，省略推理。Cezar 保留失败步骤和附件路径，去重并排除工具输出。 |
| Codex → Antigravity 接手 | Codex 0.174.0 收到已确认的项目决定。Antigravity 1.5.29 在同一受控工作树的新原生会话读回决定及原任务验收条件。实际投递经过预览、脱敏与只读限制，工作树无改动。记录了不同的两侧原生会话 ID，重复发送被拦截。桌面进程中断并重启后仍能查到投递回执。 |
| Antigravity → Codex 跨任务记忆 | 用接手会话作为来源确认「金额用整数分」。同项目的另一条 Codex 任务首轮读回了决定。接收端输入和回复均排除了已撤回条目与不适用路径的条目。撤回旧决定后，引用它的待发预览失效。 |
| 流水线恢复 | Lead 结束并切换项目后，两个工作树继续推进。真实本地测试返回 7 后进入返工。新版计划通过测试和审查，HEAD 漂移使交付证据失效。中断重启后先等待旧执行进程退出，重新核对工作树并批准新版本后继续。 |
| 卡片阶段切换 | macOS WebKit 中测量实际组件。四列布局三次向前移动约 305 像素，退回上一列约 304 像素。两列布局由实现进入测试与审查时，卡片沿实际换行方向移动。动效 320 毫秒，键盘焦点随任务移动，开启减少动态效果后直接到达目标列。 |

相关前端回归 56 项通过，1 项跳过。Claude Code 2.1.332 的本机认证检查返回未登录。Claude Code 在流水线恢复场景中由替身覆盖。

[o-rev]: https://github.com/stablyai/orca/tree/ea324ddaed4b844863b1526d5758f757ea7164a7
[o-db-path]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-journal/database/journal-host-database.ts#L17-L27
[o-db]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts#L5-L268
[o-switch-state]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch.ts#L24-L53
[o-switch]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-switch-commit.ts#L88-L159
[o-handoff]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-handoff.ts#L239-L322
[o-handoff-options]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-handoff.ts#L40-L173
[o-consume]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-wire/operations/structured-agent-session-late-dispatch.ts#L67-L98
[o-ride-along]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-wire/structured-agent-session-ride-along.ts#L145-L192
[o-excerpt]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/shared/native-chat/transcript/agent-session-handoff-context.ts#L17-L112
[o-budget]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/shared/agent-session/requests/agent-session-context-budget.ts#L1-L12
[o-handoff-state]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/shared/native-chat/transcript/agent-session-handoff-state.ts#L13-L69
[o-fts]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/ai-vault-search/storage/session-search-schema.ts#L55-L82
[o-fts-path]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/ai-vault-search/session-search-database-path.ts#L1-L6
[o-search-cli]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/cli/session-search/search.ts#L16-L48
[o-vault]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/runtime/rpc/methods/history/ai-vault.ts#L47-L201
[o-vault-prompt]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/ai-vault/session-handoff-prompt.ts#L13-L34
[o-vault-snapshot]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/ai-vault/session-handoff-snapshot.ts#L58-L103
[o-codex]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/codex/structured/threads/codex-structured-thread-open.ts#L110-L157
[o-native-compact]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/codex/structured/prompts/codex-structured-prompt-ownership.ts#L251-L277
[o-stored-compaction]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-journal/journal-stored-output-compaction.ts#L179-L209
[o-rollout]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/transcript-history/codex/codex-rollout-history-source.ts#L1-L63
[o-claude-events]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/claude/structured/journal/claude-structured-journal-translation.ts
[o-claude-history]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/transcript-discovery/session-file-resolver-claude-probe.ts#L47-L80
[o-claude-resume]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/claude/structured/launch/claude-structured-launch-resolution.ts#L169-L206
[o-agy]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/antigravity/antigravity-acp-launch-spec.ts
[o-agy-compact]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/antigravity/antigravity-acp-launch-spec.ts#L200-L215
[o-acp]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/acp/protocol/acp-session-setup.ts#L155-L230
[o-agy-store]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/antigravity/antigravity-session-store.ts#L129-L197
[o-agy-history]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/ai-vault/scanners/antigravity/session-scanner-antigravity-paths.ts#L1-L58
[o-native]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/docs/site/content/docs/agents/native-chat.mdx#L30-L35
[o-native-terminal]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/docs/site/content/docs/agents/native-chat.mdx#L62-L89
[o-bot]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/bots/bot-preamble.ts#L60-L113
[o-bot-home]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/bots/bot-home.ts#L128-L188
[o-memory-delta]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/bots/bot-turn-memory-update.ts#L43-L119
[o-tidy-ops]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/bots/bot-memory-ops.ts#L17-L185
[o-tidy-apply]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/bots/bot-memory-tidy-up-apply.ts#L43-L146
[o-memory-record]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/bots/bot-memory-record.ts#L77-L176
[o-orch]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/docs/site/content/docs/cli/orchestration.mdx#L24-L110
[o-task]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/runtime/orchestration/db/tasks/task-store.ts#L22-L84
[o-orch-db]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts#L5-L176
[o-redrive]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/runtime/orchestration/mailbox/notifications/restored-mail-redrive.ts
[o-process-restore]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/docs/site/content/docs/model/session-restore.mdx#L15-L47
[o-dispatch-states]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/docs/site/content/docs/cli/orchestration.mdx#L209-L225
[o-restart-claim]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/runtime/orchestration/db/worker-dispatch/worker-restart-resume.ts#L30-L53
[o-restart-rebind]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/runtime/orchestration/db/worker-dispatch/worker-restart-resume.ts#L202-L243
[o-automation]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/docs/site/content/docs/cli/automations.mdx#L24-L114
[o-switch-test]: https://github.com/stablyai/orca/blob/ea324ddaed4b844863b1526d5758f757ea7164a7/src/main/native-chat/agent-session-wire/host/testing/structured-agent-session-provider-switch.test.ts#L169-L209
[c-rev]: https://github.com/open-mercato/cezar/tree/eb10a69c9075345377b865636857da220328d3d0
[c-data]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/index.ts#L1179-L1192
[c-store]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/runs/store.ts#L105-L245
[c-run-index]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/runs/store.ts#L1459-L1483
[c-events]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/runs/store.ts#L2243-L2264
[c-run-paths]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/runs/store.ts#L2729-L2743
[c-codex]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/core/codex-app-server-runner.ts#L654-L727
[c-claude]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/core/claude-cli-runner.ts#L467-L518
[c-claude-init]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/core/claude-cli-runner.ts#L328-L337
[c-claude-cost]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/core/claude-session-cost.ts#L44-L86
[c-agy]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/core/antigravity-runner.ts#L40-L102
[c-agy-prompt]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/core/antigravity-runner.ts#L196-L213
[c-continue]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L7172-L7210
[c-fresh]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L7509-L7540
[c-portable]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/continuation-context.ts#L34-L104
[c-portable-test]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/continuation-context.test.ts#L20-L67
[c-fallback]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L8174-L8219
[c-missing-session]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/resume-fallback.ts#L16-L32
[c-handoff]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/handoff.ts#L4-L27
[c-handoff-heartbeat]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/handoff.ts#L93-L146
[c-handoff-cli]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/handoff-cli.ts#L25-L92
[c-handoff-api]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/server/server.ts#L6947-L6958
[c-restart-prompt]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L1738-L1751
[c-terminal]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/server/server.ts#L6770-L6816
[c-memory]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/memory.ts#L18-L85
[c-memory-schema]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/contract/src/managers.ts#L1394-L1436
[c-memory-compact]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/memory.ts#L115-L201
[c-memory-api]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/server/server.ts#L10697-L10717
[c-memory-cli]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/manager-cli.ts#L373-L387
[c-memory-import-files]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/memory.ts#L203-L276
[c-preamble]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/prompts.ts#L311-L346
[c-goal]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/goals-store.ts#L1255-L1296
[c-inject]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/engine.ts#L3809-L3858
[c-import]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/managers/engine.ts#L4372-L4393
[c-recover]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L3197-L3272
[c-graph]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/graph.ts#L214-L243
[c-graph-resume]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L10022-L10050
[c-graph-input]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L9059-L9096
[c-fork-restore]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L9287-L9371
[c-timer]: https://github.com/open-mercato/cezar/blob/eb10a69c9075345377b865636857da220328d3d0/packages/cezar/src/workflows/run.ts#L5330-L5384
