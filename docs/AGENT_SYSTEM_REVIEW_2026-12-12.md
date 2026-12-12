# Nodal Studio 智能体系统审查与整改

2026-12-12 · PR #30 · `codex/agent-task-pipeline-upgrade` · 审查基线 `a0ebc1243dc240347331df1e613a13b1b3dac802`

## 结论

Nodal Studio 的优势是能把代码、数据库结构、任务工作树和多个引擎的执行证据放在同一个桌面工作区。用户判断能否交付时，最需要知道谁在执行、眼前的结果对应哪份代码、此刻需要自己做什么。审查以[任务流水线计划](plans/AGENT_TASK_PIPELINE_UPGRADE_PLAN.md)和实际代码为依据。

**最高风险是过期证据看起来仍然有效。** 原有指纹会漏掉部分未跟踪文件，界面也可能把前一次尝试的结果展示在重试后的步骤上。两处都已修改。交付仍依赖 Git 观察能力、真实引擎的行为，以及用户对项目测试环境的信任。建议完成文末原生验收后再发布。

**吞吐收益集中在历史读取。** 三轮 20,000 事件压力测试中，读取看板所需存储数据的 P95 提升 101.3 至 109.3 倍，最终复测为 101.4 倍。1,000 条事件约 5.5 至 5.9 倍。首屏、模型推理和从建任务到交付的总耗时没有 100 倍的证据。保留审批、回收、旧记录读取和审计路径。新增代码主要用于查询、边界检查、回归测试与可重复基准，没有为了行数目标删除能力。

审查覆盖 Agents 工作区、Code 任务入口、项目记忆与交接、数据库上下文、MCP 编排、本机 CLI、SQLite 队列、验收和草稿入口。以下列出审查中识别的性质和反例。未穷举所有环境，未对整个程序做形式化验证。

## 第二阶段整改对照

| 使用场景 | 现在的行为 | 核对入口 |
| --- | --- | --- |
| 校验与恢复 | 工作树扫描失败会标明条目数、字节数、读取失败或 Git 异常。任务详情支持重新检查，校验失败时不显示验收成功，不允许批准或发起返工。非 Git 目录改为递归读取文件内容，处理链接文本，排除 .git、node_modules、target 和 .DS_Store。超过 1,024 项或 32 MiB 即停止。 | [扫描](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/fingerprint.rs) · [验收条件](../apps/frontend/src/components/agents/pipeline-progress.ts#L20) · [任务详情](../apps/frontend/src/components/agents/MissionPipeline.tsx) |
| 查看工位与用量 | 待审批、中断、失败、阻塞优先。累计用量包含历史计划和重试，排除本地测试。超长数值移到下一行，避免挤掉引擎名。 | [工位](../apps/frontend/src/components/agents/ProjectPipelineOverview.tsx) · [用量](../apps/frontend/src/components/agents/PipelineTokenUsage.tsx) |
| 恢复会话 | 新执行结果记录请求续用的步骤，以及最多六条摘要的来源。界面显示步骤、引擎、计划版本和尝试次数。会话请求不等于厂商已成功续接。旧记录缺少来源时不猜测。会话内报告须匹配计划和步骤。 | [连续执行](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/continuity.rs) · [会话](../apps/frontend/src/components/agents/PipelineTaskConversation.tsx) |
| 看板数据与返工 | 看板结果只传显示字段。原生会话 ID、命令和原始报告不随看板轮询返回。打开会话仍由后端按 runId 重新校验。返工只附计划、提交、步骤结论和 CI 检查摘要，去掉完整日志、改动路径清单和 CI 链接。不同引擎间只传结果摘要，本地测试仍可带脱敏的日志尾段。 | [投影](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/projection.rs) · [Lead 请求](../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L3060) |
| 选模型与失败反馈 | 优先读取本机 Codex 缓存可见项、推理档和快速模式。缓存无效回退到配置或内置列表。显示来源和缺失提示。区分模型不可用、限流和连接失败，不自动换模型。 | [目录与限制](../apps/desktop/src-tauri/src/commands/agent_tools.rs#L504) · [模型选择](../apps/frontend/src/components/agents/model-picker/AgentCapabilityPicker.tsx) |
| 权限与记忆 | 交接及审批说明只读与 MCP 权限边界，记忆界面解释撤销时机。测试配置提示执行权限，启动时剔除常见密钥变量、SSH 代理及部分 Git 覆盖项。 | [测试进程](../apps/desktop/src-tauri/src/commands/agent_cli_driver/pipeline_test.rs#L27) · [项目记忆](../apps/frontend/src/components/agents/ProjectMemoryDialog.tsx) |

## 一、按风险排序的发现

### P0 · 可能产生错误验收或绑定到错误任务

| 编号 | 原行为和反例 | 本轮修改及可核对的证据 |
| --- | --- | --- |
| A1 | 按名称排好 65 个未跟踪文件，只修改最后一个文件的内容，Git 状态和路径保持不变。原实现只采样前 64 个。单个 524,289 字节文件等长改写也只留下相同长度。带首尾空格的名字会被 trim，符号链接还会读到目标。 | [指纹实现](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/fingerprint.rs#L157) 使用 NUL 分隔、精确路径、流式读取及链接文本。未跟踪项超过 1,024 个、普通文件内容合计超过 32 MiB、名字无法解析或内容无法完整读取时返回 `unavailable`。拒绝在此状态启动专员或完成只读验收。[回归](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L6042)覆盖第 65 个、同长度大文件、超限、换行、空格和外部链接目标。 |
| A2 | 计划 v1 的同一步骤从尝试 a 换到 b。项目快照已更新，验收查询仍缓存 a 的成功。仅核对计划与版本会把 a 的结论标在 b 上。另一例为 HEAD 与 diff 未变，分支名改变。 | [后端验收](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/delivery.rs#L134) 校验批准版本并返回每一步的 runId。[任务详情](../apps/frontend/src/components/agents/pipeline-progress.ts#L20) 比较步骤集合、当前尝试、状态，拒绝重复步骤，打开草稿前重查分支、完整提交和指纹。原有[提交前复核](../apps/frontend/src/components/code-view/github/CodeDraftPrModal.tsx#L240)保留。旧逻辑可能打开错误的预览，未观察到实际误发布。 |
| A3 | 同一仓库存在同键的个人记录和团队记录。原查询按更新时间遍历全部记录，旧的团队行可先命中。表的唯一键包含 workspace_id。 | [个人任务查询](../crates/snapshot-store/src/workspace_records.rs#L126) 按完整唯一键取一行，排除 tombstone。运行要求 open，查看历史与交接保留已解决任务。与本地任务写入默认值和 [merge 更新](../crates/snapshot-store/src/pipeline_store.rs#L430)一致。此反例来自合成数据库，未证明当前 UI 能创建冲突。未来团队执行需显式传递工作区身份。 |

### P1 · 上下文、权限与跨视图一致性

| 编号 | 观察 | 决策 |
| --- | --- | --- |
| B1 | 同一角色与引擎在新计划里由写入改为只读时，原来的 provider 会话依然可能被自动续用。命令行另有沙箱约束，不能据此认定实际越权。 | [连续执行](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/continuity.rs#L112) 要求 writes 完全相同。跨权限保留受限结果摘要，隔离原生会话。查询限制在同仓库、任务、路径和工作树身份。最多六条摘要，找到可续会话且摘要已满即停止解析。 |
| B2 | `src/../other` 原本能匹配 `src` 的前缀。另一条路径是先查询有效来源，再由另一个事务删除来源，最后替换原决定。新记录不可检索，旧记录却已失效。 | [前端适用范围](../apps/frontend/src/platform/project-memory.ts)与[后端](../apps/desktop/src-tauri/src/commands/project_memory.rs#L21)同步检查路径分量。全项目范围保持原义。写事务内先[重查来源](../crates/snapshot-store/src/project_memory.rs#L59)，再替换、计费、插入。旧决定与新决定同时提交或回滚。 |
| B3 | 返工时 refetch 失败仍可能读到先前的 data。交接 JSON 的自由文本可以包含与外层分隔符同形的标签。 | 返工请求遇错停止，详情提供“重新加载”。[发给 Lead 的材料](../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L3060)转义尖括号，保持 JSON 可解码。分隔与转义只限定格式，无法证明模型一定忽略文本中的指令。 |
| B4 | 数据库正文预算只有 1 时，原截断标记本身已占 15 个 UTF-16 单元。NaN 让比较失效。 | [上下文编译器](../apps/frontend/src/components/agents/agent-db-context.ts#L182) 规范化长度，公用截断函数，标记过长时省略，避免在新截断点留下孤立高代理项。预算只约束编译正文，未包括外层 XML、文件引用、会话历史或模型 tokenizer。 |
| B5 | 主页、任务详情和工位各自订阅同一项目。原来的冷读每页事件都重查全项目，甚至可能在 runs 查询之后读到新提交的事件。 | [工作区](../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L879)持有单个项目订阅并向子视图传递查询。保留后台进度与 5 秒轮询。[读事务](../crates/snapshot-store/src/pipeline_store.rs#L973)统一计划、尝试和事件。设置仍单独读取。按任务、提交和工作树分别缩小验收与续会查询。 |
| B6 | 活动列表过滤掉已持久化的暂停、恢复和迟到结果，用户难以判断一次取消之后发生了什么。 | [活动记录](../apps/frontend/src/components/agents/PipelineActivity.tsx)新增中英文状态。迟到结果只告知未采纳，原始详情保留在存储。IPC 省去启动检查点、工作树内部身份和事件详情，执行配置与租约仍不传输。第二阶段已将 resultJson 改为按需返回字段，见下方对照。 |

### P2 · 桌面交互与可访问性

在既有 macOS 隔离预览中查看了 CartDemo 的任务看板与工位页。看板显示 3/3 个步骤完成。工位显示 3 行，右侧报告 2/2，Codex 315,176 加 Gemini 23,660 等于 338,836。本地测试不消耗模型 Token，这一口径正确。原预览的三个工位行都以同一个任务名开头，且用户需要自行分辨用量和上下文。现以步骤为主标题，任务作为次级跳转，本地测试统一使用当前界面语言，单独注明引擎未报告当前会话的上下文占用。预览为已有构建，随后设备锁屏。随后已在重编后的原生窗口复核主要路径，见下文。

| 维度 | 代码观察与验收点 |
| --- | --- |
| 结构与状态 | [工作区](../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L878)按项目切换重置过滤器。[详情](../apps/frontend/src/components/agents/PipelineDetail.tsx)用仓库、任务、计划和版本限定选项卡与展开状态。按同一组键重新挂载详情，切换版本时重置历史展开状态。 |
| 几何与阅读顺序 | [详情](../apps/frontend/src/components/agents/pipeline-detail.css)在 890px 改变栏数，550px 以下压缩。[监视页](../apps/frontend/src/components/agents/pipeline-monitor.css#L232)在 810、650 和工位 470px 改变排列。窄屏现按工位、用量、动态排列。浏览器自动检查覆盖长中文、放大、首个标签可聚焦性和横向溢出，边界见下文。 |
| 键盘、焦点、菜单 | 预览的工作区切换提示为 ⌘1–5，智能体小队为 ⌘J。[详情标签](../apps/frontend/src/components/agents/PipelineDetail.tsx#L130)支持方向键及 Home/End，避开组合输入。[模态框](../apps/frontend/src/design-system/ModalSurface.tsx)处理焦点恢复。右键入口涉及[角色](../apps/frontend/src/components/agents/AgentsWorkspace.tsx#L4783)、[会话](../apps/frontend/src/components/agents/ConversationList.tsx#L234)、[消息队列](../apps/frontend/src/components/agents/AgentMessageQueue.tsx#L117)。仍需实机验证中文输入法候选框、终端选区、内层快捷键和 VoiceOver 的播报顺序。 |
| 反馈与图标 | [卡片移动](../apps/frontend/src/components/agents/PipelineLanes.tsx#L30)先读布局再执行动画，考虑减少动态效果与焦点。[用量](../apps/frontend/src/components/agents/PipelineTokenUsage.tsx)按 runId 去重，计入重试，区分 0、未报告和进行中。环图有对应文字。无报告时区分尚无数据、已结束未上报、报告数值异常。引擎没有提供的具体缺报原因仍未知。过滤器只影响工位。 |
| 可维护性 | 工作区、编排器和 CLI 驱动三个文件合计约两万行，包含大量测试。已拆出工作树指纹、看板结果投影和验收判定。后续仍可分离连接生命周期与视图。保留一处调度写入权，避免把后台任务绑定到组件卸载。拆分的验收条件是每个项目一个订阅、切换视图不中断执行、所有旧数据可读。 |


## 二、隐式不变量和证明边界

### 可执行模型

[Z3 模型](evidence/agents/review-2026-12-12/invariants.smt2) 使用量词自由的整数线性算术与布尔逻辑。[求解记录](evidence/agents/review-2026-12-12/z3.txt)可按查询编号核对。P 查询把违反性质的条件加入模型，UNSAT 表示在给定前提下不存在这样的赋值。C 查询寻找见证，SAT 表示条件可以同时成立。模型手工提取了守卫和状态转移，未自动翻译 Rust、SQL、React 或外部进程。部分性质直接由守卫推出，主要价值在于明确依赖哪些条件。回归测试另行检查实际实现。

| 查询 | 要证明的性质或被推翻的假设 | 结论、前提与实现 |
| --- | --- | --- |
| P1 | 只要已有活动行占用同一路径，读写或写写就不能再领取 | UNSAT。对任一冲突行成立，假设写事务串行，活动包含未恢复中断。相同 planId 还会额外串行。[claim](../crates/snapshot-store/src/pipeline_store.rs#L491)比较路径字符串，未证明路径别名等价。 |
| P2 | 领取时已用容量小于限制，领取后最多等于限制 | UNSAT。整数 `used < cap ⇒ used + 1 ≤ cap`，可分别代入项目和引擎。降低配置不会驱逐在跑进程。 |
| P3 | 落库为 completed 的结果必须来自 running、租约未到期、令牌匹配且未取消的记录 | UNSAT。[finish](../crates/snapshot-store/src/pipeline_store.rs#L716) 的 CAS 和 CASE 联合约束。以事务内取到的时间为准，外部时钟跳变与实际进程结束时刻不在模型内。 |
| P4 | 同一交接草稿在未释放时不能连续两次成功预留 | UNSAT。第一次成功使 draft 变成 uncertain，第二次不再满足前置条件。[预留与释放](../crates/snapshot-store/src/agent_handoffs.rs#L178)只在确认未启动时恢复草稿，无法证明远端恰好收到一次。 |
| P5 | 活跃项目记忆不超过 40 条，正文合计不超过 6,144 字节 | UNSAT。空库为基例。替换时先扣旧记录，再检查剩余额度，撤销不增量。正文使用 UTF-8 实际长度，标签与提示词封装另计。[写事务](../crates/snapshot-store/src/project_memory.rs#L59)。 |
| P6 | 两次任务的读写类型不同，禁止自动恢复旧原生会话 | UNSAT。仅覆盖读写类型这一维，其他资格检查作为一个前提。真实恢复另查状态、角色、引擎、profile、cwd、会话 ID 与任务范围。 |
| P7 | 草稿预览要求批准版本、尝试、分支有效，有写入时须独立通过，要求本地测试时须 passed 且退出码为 0 | UNSAT。把后端验收和前端预览守卫合取，前提是取到真实、同一时刻的验证结果。[delivery](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/delivery.rs#L134)。不包含远端提交后的变化。 |
| P8、P9 | 在只有新增事件的条件下，合并两个尾部窗口再取尾部，与全量取尾部等价 | 两项 UNSAT。以同项目内比一行更新的行数 r 为秩。旧行保留当且仅当 `r + 新增数 < k`。新增行保留当且仅当 `r < k`。两类互斥且覆盖所有行，sequence 唯一并升序。k 在运行时取 200。 |
| P10 | 规范化的正文预算 B 内，前缀加截断标记长度不超过 B | UNSAT。标记长度在 0 与 15 之间选择，可再退一个 UTF-16 单元以保护字符边界。仅证明上界。 |
| P11 | 即使传入成功阶段，缺少有效工作树指纹也不能显示通过 | UNSAT。显示守卫还要求完整步骤集和最新尝试。缺失指纹用 unavailable 哨兵或 issue 表达。 |
| P12、P13 | 逐项累计非负 u64 的数学整数上界，重复行和本地测试不增加总额 | 两项 UNSAT。空集为基例，已有 n 行时总和不超过 n × (2⁶⁴−1)。将去重作为输入条件，未证明序列化正确性。超界和精度另有组件测试。 |

| 见证 | 具体赋值或操作次序 | 处理 |
| --- | --- | --- |
| C1 | 领取时 paused=false，启动时 paused=true | SAT。暂停只影响下一次领取。已领取步骤要走取消路径。保留现有语义。 |
| C2 | 查询来源存在，进事务时来源消失，正在替换一条 8 字节决定 | SAT。写事务内复查使此操作失败，原决定保持活跃。 |
| C3 | 其他检查均真，oldWrites=true，newWrites=false | SAT。新增一致性条件，两个方向均有回归。 |
| C4 | HEAD 与 diff 不变，branchSame=false | SAT。复核分支，避免把旧验收移到另一个同提交分支。 |
| C5 | 某条旧事件的秩为 200，删除一条更新的事件后秩变为 199 | SAT。缓存本来不含它。[客户端](../apps/frontend/src/components/agents/use-project-pipeline.ts)在缓存中有计划版本被级联清理且新增不足 200 时，从 0 重取最新窗口一次。任意手工删行和文件级数据库回滚仍在假设之外。 |
| C6 | B=1，原实现单独追加 15 单元标记 | SAT。去除放不下的标记，新增 0、小正数、负数及 NaN 测试。 |
| C7 | 成功阶段、当前尝试与完整步骤同时成立，但指纹为 unavailable | SAT。用于模拟不一致的 IPC 负载。未观察到当前后端实际发出此组合。新增组件侧防守。 |

### 其他系统性质

| 编号 | 隐式约束 | 证据、反例或尚缺的前提 |
| --- | --- | --- |
| I01 | 未获授权的项目不可借用其他仓库的会话 | [本机会话](../apps/desktop/src-tauri/src/commands/local_agent_sessions.rs#L374)校验执行环境。真实工作树可以共享仓库范围，独立 clone 应隔离。已有同路径重建、独立 clone 和只读历史测试。 |
| I02 | 任务修订、路径、工作树身份应在计划审批至启动间保持绑定 | [领取后检查](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline.rs#L192)和 [task_binding](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline.rs#L323)。只比较路径不足以识别删后重建。最后一次检查到进程启动之间仍可能有外部修改。 |
| I03 | 计划不得含未知依赖或环，前驱必须是最新一次成功 | [DAG 校验](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L2835)按入度消去。有限有向图消去后若剩余结点全有前驱，沿前驱回走必重复，故含环。领取 SQL 对每个依赖按 attempt 降序取第一条，缺失也阻塞。未证明最终一定可运行。 |
| I04 | 同一次审批只能改变一条待审批记录 | decision_id 唯一，更新时要求 awaiting_approval、仓库和已批准版本相符。第一次更新退出原状态，下一次无匹配。拒绝审批、取消和恢复不能等价处理。 |
| I05 | 修订计划不能清零任务启动预算 | [start](../crates/snapshot-store/src/pipeline_store.rs#L570) 跨计划按仓库和 taskId 数 started_at_ms，事务内检查再更新。仅约束仍被保留的行。清理旧计划后不能把它解释成终身累计。 |
| I06 | 中断的写入必须继续占用工作树，迟到结果不得恢复为成功 | [回收](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline.rs#L1124)复核进程与启动指纹。租约过期、取消胜出、后继不启动已有 SQL 测试。不能自动保证进程树外的副作用撤销。 |
| I07 | 专员不能同时充当自己代码的独立批准者 | [独立性](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L2899)排除本轮写入角色和历史写入角色。相同模型、相同用户下的不同角色 ID 仍可通过，故不能宣称不同模型或独立人员审查。 |
| I08 | 任务完成、验收通过、远端合并是不同事实 | [进度判定](../apps/frontend/src/components/agents/pipeline-progress.ts)在无验收时仅显示步骤完成。合并入口再次读取 handoff，落库还检查任务 revision、仓库、PR 号、计划版本。数据库本身不能独立证实 GitHub 远端状态。 |
| I09 | 撤销记忆阻止尚未预留的交接 | [claim_agent_handoff](../crates/snapshot-store/src/agent_handoffs.rs#L178)同一 SQL 检查所有引用。反例是先预留成功再撤销，此时已生成的外部上下文无法追溯销毁。 |
| I10 | 同一 Token 报告只汇总一次 | [用量组件](../apps/frontend/src/components/agents/PipelineTokenUsage.tsx)按 runId 去重，本地测试排除，重试单计。缺报不填 0。IPC 用十进制字符串传递 u64，前端用 BigInt 累加。旧版数值仅在安全整数范围内接受，百分比使用浮点近似。若引擎把累计值作为每次增量，仍会重复计数。 |
| I11 | 只有显式选择的数据库对象和工具可用于本轮 | 上下文编译保留对象键，MCP 独立校验范围，桌面有数据库名称隐藏、浏览器 token 隔离及只读能力测试。正文截断不会自动缩小工具授权，提示词不能替代权限检查。 |
| I12 | 同任务所见计划和执行记录来自同一 SQLite 快照 | [pipeline_snapshot](../crates/snapshot-store/src/pipeline_store.rs#L973)在同一事务读取三类数据。Git、handoff、设置各有采样时间，跨系统原子性无法由这条事务推出。 |
| I13 | 未跟踪文件内容变化应使先前验收失效 | A1 已消除已知采样盲点。64 位截断摘要的取值有限，输入集合更大，鸽巢原理排除了无碰撞证明。已纳入 Unix 可执行位。忽略文件、子模块内部改动、并发修改、其他文件模式以及非 Git 排除目录仍需另行建模。 |
| I14 | 本机测试的结果必须可归因到配置命令 | [测试执行器](../apps/desktop/src-tauri/src/commands/agent_cli_driver/pipeline_test.rs#L25)直接传 program 和参数，指定工作树，限制日志尾部并处理超时。结果能证明命令的退出状态，无法证明测试覆盖充分、脚本可信或未产生外部副作用。 |


## 三、性能与复现实验

macOS arm64，Rust 1.95 工具链，未优化 test profile，内存 SQLite，同一 SQLx 连接池，使用合成数据。两种实现交替先后次序，预热两轮后计时。事件实验取 20 组，任务实验取 50 组，P50 和 P95 用向上取整的样本秩。原路径在同一测试二进制内调用保留的查询复现。测量包括取行及解码，不含 Tauri 序列化、前端渲染、Git、网络或模型响应。

| 读取场景 | 原 P50 / P95，毫秒 | 改后 P50 / P95，毫秒 | P95 加速 |
| --- | ---: | ---: | ---: |
| 50 任务，按 ID 取一条 | 0.364 / 0.414 | 0.053 / 0.061 | 6.8× |
| 1,000 任务，按 ID 取一条 | 6.255 / 7.164 | 0.088 / 0.142 | 50.5× |
| 1,000 事件，第一轮 | 18.542 / 18.983 | 3.220 / 3.430 | 5.5× |
| 1,000 事件，第二轮 | 19.816 / 20.100 | 3.416 / 3.552 | 5.7× |
| 20,000 事件，第一轮 | 381.167 / 413.086 | 3.824 / 4.078 | 101.3× |
| 20,000 事件，第二轮 | 401.555 / 440.697 | 3.949 / 4.031 | 109.3× |
| 1,000 事件，最终复测 | 20.470 / 21.568 | 3.477 / 3.662 | 5.9× |
| 20,000 事件，最终复测 | 444.048 / 511.499 | 4.211 / 5.043 | 101.4× |
| 50 任务，最终复测 | 0.392 / 0.426 | 0.058 / 0.068 | 6.3× |
| 1,000 任务，最终复测 | 7.219 / 8.023 | 0.090 / 0.232 | 34.6× |

[事件基准](../crates/snapshot-store/src/pipeline_store.rs)固定 50 个计划、每计划 4 个步骤，每个计划约 2 KiB 配置，每次结果约 512 字节。事件独立合成，20,000 是压力工作量，不代表普通仓库或实际调度器必然产生的事件数。最早两轮在进一步省略事件 detail 之前执行。表中最后一轮为第一阶段存储代码复测。后续看板增加了按字段投影结果的工作，未计入存储基准。[任务基准](../crates/snapshot-store/src/workspace_records.rs)含约 1 KiB 任务正文，逐轮比较返回内容。

从空游标读取 N 条时，旧查询次数为 `floor(N/200)+1`，每页都附带计划和运行列表。20,000 条会调用 101 次。现在每次正常刷新只调用一次，删除导致缓存失效时最多额外一次。事件接口提供升序最新窗口，完整审计继续使用 `list_pipeline_events`。前后端需一起部署。每次刷新仍读取全部计划摘要和尝试，复杂度未降到常数。跨项目事件稀疏时的排序开销仍需用磁盘数据库衡量。

**独立首屏对照** 使用已有 Vitest 4.1.10、jsdom、20 次热挂载。空列表 P95 从 27.5 到 32.3 ms，1,000 条摘要从 26.4 到 28.9 ms，相关历史从 20.4 到 21.5 ms。长对话 200 轮列表从 40.2 到 26.7 ms，历史从 22.4 到 17.9 ms。单轮结果存在波动，且测的不是原生首帧。要区分空列表退化和噪声，应在固定机器上交替运行两个构建并记录原生首帧、IPC 字节、峰值内存和闲置唤醒。没有由这些数据推出“整机加速”。

### 新增工作树扫描实验

[工作树基准](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/fingerprint.rs#L293)创建临时 Git 仓库和空提交。每组先取得一次预期指纹，再测 20 次完整校验并检查其稳定性。P50、P95 分别取升序第 10、第 19 个样本，包含 Git 子进程和读取内容的时间，不含智能体启动或模型等待。

| 工作量 | 同时有构建和测试时的 P50 / P95 | 单独运行基准的 P50 / P95 |
| --- | ---: | ---: |
| 空工作树 | 96.88 / 162.78 ms | 53.41 / 63.71 ms |
| 1,000 个未跟踪文件，每个 8 KiB | 1,065.37 / 1,275.80 ms | 421.25 / 459.31 ms |

这是开发构建的合成压力样本。后一次在本轮其他检查结束后执行，未锁定系统负载。两组不构成不同算法的性能对比。扫描成本随文件数和内容增加，任务详情每次刷新验收证据都可能支付此成本。生产环境可继续测量文件事件合并与后台刷新，但交付、恢复和写入前仍须读取当时的真实工作树。不能用旧指纹替代这些检查。

## 四、验证记录与交付条件

| 范围 | 最终结果 |
| --- | --- |
| 桌面 Rust 库 | 579 通过，20 忽略（含单独执行的计时实验）。含指纹、验收、权限、CLI 和中断恢复测试。 |
| SQLite 存储库 | 96 通过，2 个计时基准默认忽略，已单独执行。新增[磁盘重开测试](../crates/snapshot-store/src/pipeline_store.rs#L1646)，拒绝 v1 后提交 v2，重开数据库。旧审批无法放行 v2，重新批准并完成实现后只允许领取 v2 审查。 |
| 前端 | 242 个测试文件全部通过，2,089 项通过，2 项跳过。jsdom 有缺少 Canvas getContext 的提示，未验证像素级绘制。 |
| 浏览器复测 | 84 组几何检查通过。使用无头 Chrome、独立临时配置、合成任务和真实 React 组件。 |
| 限制构建 | mac-app-store 功能开关下 cargo check --lib 通过。 |
| 静态检查 | pnpm typecheck、ESLint、Stylelint、pnpm build、两个改动包的 Clippy（警告按错误处理）和 git diff --check 均通过。 |
| 模型与基准 | Z3 5.3.3，共 13 个 UNSAT、7 个 SAT。[基准结果记录](evidence/agents/review-2026-12-12/measurements.txt)。 |

[布局检查脚本](evidence/agents/review-2026-12-12/check-layout.mjs)与[场景](evidence/agents/review-2026-12-12/layout.tsx)覆盖两种语言、21 种容器宽度（320 至 1,200 CSS px）以及 CSS zoom 1 和 2。初测发现超长用量挤掉引擎名，修复后检查首个待审批行、侧栏次序、行内操作可见宽度、引擎名宽度、页面水平溢出、详情栏数和首个标签可聚焦性。脚本在仓库根目录运行，默认使用 macOS Chrome，可通过 CHROME_BIN 指定本机 Chromium 兼容程序。无头环境有显示器和 GPU 提示，检查使用 DOM 几何，不评价截图、对比度、系统缩放或辅助功能播报。

首次运行全套桌面库时本机 HTTP 模拟服务超时，单项直连通过后以相同环境重跑全套通过。一次前端全量运行与活动文案修改重叠，列表计数得到 3 而预期 4。独立重跑和最终固定代码全量重跑均通过。未将第一次失败视为通过。第二阶段还复现了工作区懒加载超过测试默认等待时间的问题。改为等待动态导入完成，保留对可见性、切走和返回的断言。工作区和任务详情定向复测共 60 项通过。真实 Codex、Antigravity 等需要模型访问的集成用例仍按项目配置忽略。

**回归稳定性。** 一轮全量通过后，重复全量运行与其他构建重叠，终端、画布和代码审查 3 个测试文件共 8 项出现计时超限或等待元素失败。以单进程重跑这 3 个文件，195 项中 193 项通过，仍有两项未等到 review.sql。其他本轮构建结束后独立重跑 CodeReviewWorkspace.test.tsx，62 项全部通过。未修改这三个文件或延长断言时间。尚未排除高负载下的时序问题。生产构建提示部分分块超过 500 kB，本次产物的 AgentsWorkspace JS 约 413 kB，gzip 约 115 kB。

**构建目录。** 复测时主检出与本工作树共用了 Cargo 产物。一次直接运行的旧二进制匹配到零项，随后重编又出现当前源文件存在但链接库缺少流水线模块的错误。这两次均排除。使用 cargo test --config 'profile.test.package.snapshot-store.debug=1' 为存储库生成另一份测试产物，重新编译这两个包后复核全套测试和扫描基准。长期建议每个工作树使用自己的 target 目录，尤其不要把不同分支的同名包同时编进同一个目录。

仓库根目录复现，需已安装工具链、项目依赖、Z3 和 Cargo 缓存。带代理的机器只对本机测试地址设置旁路。计时实验应在没有并行构建时分别执行。

```sh
NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1 cargo test --offline -p snapshot-store -p nodalstudio-desktop --lib
cargo clippy --offline -p snapshot-store -p nodalstudio-desktop --lib --tests --no-deps -- -D warnings
cargo test --offline -p snapshot-store --lib benchmark_pipeline_window -- --ignored --nocapture
cargo test --offline -p snapshot-store --lib benchmark_agent_task_binding -- --ignored --nocapture
cargo check --offline -p nodalstudio-desktop --lib --features mac-app-store
cargo test --offline -p nodalstudio-desktop --lib benchmark_workspace_scan -- --ignored --nocapture
node docs/evidence/agents/review-2026-12-12/check-layout.mjs
z3 docs/evidence/agents/review-2026-12-12/invariants.smt2 | diff -u docs/evidence/agents/review-2026-12-12/z3.txt -
cd apps/frontend
pnpm typecheck
pnpm lint
pnpm build
pnpm exec vitest run --maxWorkers=5
pnpm exec vitest run --maxWorkers=1 src/components/code-view/CodeReviewWorkspace.test.tsx
NODAL_BENCH_NATIVE_UI=1 pnpm exec vitest run AgentsWorkspace.native-sessions.test.tsx -t 'measures warm first screen'
```

### macOS 原生窗口复验（2026-12-12）

从 PR #30 工作树编译独立的 Nodal Studio Upgrade QA，内嵌生产前端，用临时应用标识和原 CartDemo 预览的 SQLite 副本。使用真实工作树和此前已完成的三步执行记录。本轮没有重发模型请求，数字均来自历史报告。

| 操作 | 观察 |
| --- | --- |
| 选择 CartDemo、切换到工位与活动记录、展开近期活动 | 3/3 完成，展开后从计划提交到终审共 10 条事件。Codex 315,176（93.02%），Gemini 23,660（6.98%），合计 338,836。只筛选 Codex 后仅显示终审，项目合计保持不变，清除后恢复三行。 |
| 打开任务、切换验收与活动、查看本地改动 | 查看测试 PASS、退出码 0 和审查 APPROVE。实际在示例工作树重跑两项 Python 测试均通过。代码视图定位到任务分支唯一改动 cart.py，显示 return sum(prices)。⌘2 返回保留活动标签，Esc 关闭设置后焦点回到触发按钮。 |
| 查看终审会话和模型列表 | 从步骤定位到独立只读终审，点击左侧会话打开抽屉，保留任务详情。CLI 显示只读，刷新 Codex 本机模型缓存未改变所选模型。 |
| 临时添加 32 MiB 加 1 字节文件 | 全局忽略规则命中的 .tmp 文件没有改变 Git 校验。改用 Git 可见的未跟踪文件后，显示“需要重新验收”、32 MiB 上限和“重新加载”。超限时重新加载仍不能通过，清理后恢复验收通过。 |
| 在预览副本加入待审批的第二次只读尝试并点击拒绝 | 看板降至 2/3，待审批计数为 1，历史尝试单列，可见只读与 MCP 提示。拒绝后显示执行已取消，活动为 declined，启动时间和租约均为空。清理模拟行及其事件后数据库完整性检查通过。 |
| 退出并重启 | 已修复直接进入「智能体」时需要重选项目的问题。「智能体」和「代码」共用上次项目 ID，等本地偏好加载完成后再恢复。独立 macOS 测试版连续三次退出并重启，依次自动打开 CartDemo、置顶的 AlphaDemo、非置顶的 CartDemo。购物车任务仍显示已完成 3/3 步。此项未验证运行中外部进程恢复。 |

### 已验证的范围与剩余风险

1. **工作树。** Git 分别读取 HEAD、status 和 diff。改动后立即还原或跨采样并发修改可能不可见。非 Git 内容摘要与旧元数据采样不兼容，旧结果可能需要重新验收。Git 模式的 32 MiB 与 1,024 项上限针对未跟踪文件，不限制所有已跟踪 diff 的输出大小。
2. **本地权限。** 环境变量过滤和模式脱敏都不能覆盖任意私有信息。项目脚本仍可用当前用户权限操作本机。交接后撤销记忆不会删除已发送内容。实际 MCP 工具权限和 CLI 隔离仍依赖运行环境。
3. **引擎。** 读取本机目录不保证账号可用，诊断依赖 CLI 返回的错误文本。未调用外部引擎验证账号权益、实际计费、续接成功或远端回收。本轮未通过 Nodal Studio 向外部模型发起真实任务。
4. **原生发布验收。** 本轮 macOS 上验证了 Rust 库、前端构建、真实浏览器几何及 mac-app-store 功能开关下的编译。本次 macOS 原生复验覆盖历史任务、拒绝模拟重试和干净重启。仍需另测新任务从规划到交付的真实引擎执行、中途取消和进程恢复、分支改名后的再次验收，以及 Windows 上的完整流程。需另验中文输入法、VoiceOver、系统缩放和真实分发包。未进行签名、发布或推送。

### 追加验证 · L4 自主完成

这里的 L4 是 Nodal Studio 的产品分级。新用户默认选择 L4，保留此前保存的 L1–L3。工具栏控制后续规划，历史任务的授权和取消记录不会被改写。前台 Lead 负责在当前回合中选择授权范围内的方案，后台由本地队列处理执行、验证和返工。运行后台任务时需保持桌面应用运行。

| 场景 | 规则与验证 |
| --- | --- |
| 本地测试失败或审查明确要求修改 | [返工判定](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp/pipeline/rework.rs)核对当前任务版本、已批准快照、工件及指纹。仅在所有检查都依赖同一最终实现步骤时重新派发。保留此前的实现结果，废弃该步骤及全部检查的旧结论，按依赖重新测试、审查。 |
| 重复回调、取消与暂停 | [队列事务](../crates/snapshot-store/src/pipeline_store.rs)同时保存失败结果、计划及新尝试。相同租约的迟到结果不能再创建一轮返工。取消先落库时，失败结果不能触发重试。暂停阻止领取后续步骤，已领取的步骤可继续完成。 |
| 无法自行处理 | 同版计划最多自动返工两轮，仍受原有执行预算约束。缺少明确结论、授权失效、只读工位修改工作树、无法确定责任步骤或达到限制时，保留原始证据供用户判断。提交、推送、合并等操作仍按各自授权执行。 |
| 主动取消后重启 | [任务详情](../apps/frontend/src/components/agents/MissionPipeline.tsx)二次确认取消，默认焦点在保留步骤。重启前检查原进程和工作树，若写入后内容已变更则要求重新核对。被拒绝或被替代的步骤不能通过重启绕过审批。 |
| 会话抽屉 | 打开、收回保留当前内容直到过渡结束。点击工作流收回并执行目标操作。切换工位、弹出菜单及模态框操作不应触发误关。 |

集成测试使用内存 SQLite 和模拟审查结论，覆盖返工后的调度顺序、缓存刷新、审批快照不变、任务版本变化及只读违规。测试不证明外部模型一定能解决缺陷。

### 回滚与兼容

保留原始计划、事件和工件，不重写历史。新增的复合索引可留在数据库中。回滚应同时还原前端和桌面后端，避免旧版分页循环与新版尾部窗口、旧版 handoff 与新版 runId 校验混用。对验收边界的修复不建议单独回退。
