# Nodal Studio 数据库 Agent 设计

**设计稿 · 2026-11-28（评审修订版）**

Query 提供一个能找表、查结构、解释关系和起草 SQL 的数据库助手。用户问「当前和订单相关的有哪些表」，助手先在当前快照里本地找到相关表，说明每张表为何入选，并能直接定位到表或字段。AI 画布把结构证据、SQL 草稿和查询结果呈现为可查看、可追问的卡片。用户明确要求查询数据时，先进入预览确认与 SQL 编辑器审阅流程，再把用户实际运行的结果放到画布中查看。

## 现有行为复现

使用保存于 2026-11-22 的 MySQL `flow` 结构快照（共 499 张表），在「仅结构」与默认「当前表（`currentTable`）」范围下直接回放本地上下文解析器，三轮典型对话复现如下：

| 轮次与输入 | 现有行为 |
| --- | --- |
| 第 1 轮：「当前和订单相关的有哪些表」 | 选中 `flow.orders`。因 Query 远程任务固定为 `draftSql` 且开启 `directSend`，下一步直接准备并发送 SQL 草稿请求。 |
| 第 2 轮：再次问「当前和订单相关的有哪些表」 | 按现有格式把历史问题与 `\n\nFollow-up request:\n` 拼接后重新检索，返回 `flow.coupon` 和 `flow.order_coupon`，理由均为 `Direct match · Table name: up`；同时触发「请选择一个数据集」。 |
| 第 3 轮：追问「那明细表呢」 | 中文整句未分词且词典缺少「明细」映射，无法沿用订单主题命中 `flow.orders_goods`；前两轮未产生 `SqlDraft` 的回答被「在下一条消息中继续」替换。 |

根因集中在四处：
1. 追问重新检索时把历史问题与内部英文标签一并送入检索，`Follow-up` 被拆出 `up` 并按无边界子串命中 `coupon`。
2. `discoverTables` 对整句中文不作分词，内置中英词典仅 17 组且缺少「明细」等常见业务词，表名权重还容易被多字段命中淹没；匹配理由为硬编码英文字符串。
3. SQL 上下文解析强制要求候选间存在已确认路径，找表也被当成多表 JOIN 校验，进而触发「请选择一个数据集」。
4. `QueryDraftPanel` 通过 `key` 重建组件、仅在组件内保存 `SqlDraft` 回答并开启 `directSend`，且 `QueryPage` 在 SQLite 下隐藏入口、切换页面卸载组件即丢失上下文。[查询对话](../../apps/frontend/src/components/query/QueryDraftPanel.tsx) · [SQL 上下文解析](../../apps/frontend/src/components/query/query-context.ts) · [本地表检索](../../apps/frontend/src/graph/business-discovery.ts)

## 用户任务与返回内容

| 用户问题 | 任务类型 | 默认答复（含阶段归属） |
| --- | --- | --- |
| 当前和订单相关的有哪些表？ | `find_tables`（本地） | 表卡片、结构化匹配依据和定位操作。先显示前 5 张核心候选，其余可展开。 |
| `orders_goods` 有哪些字段？ | `inspect_schema`（本地） | 表和字段的实际定义、主外键与约束、注释及来源。支持定位到表和具体字段。 |
| `orders` 和 `orders_goods` 怎么关联？ | `find_relationships`（本地） | 已确认路径及完整有序字段映射。缺少已确认路径时说明快照覆盖范围，把同名字段标为待核对线索，并提供「创建逻辑关系」入口。 |
| 找订单和明细表，看看能否关联 | `find_tables_and_relationships`（本地多步） | 先本地找表，再对解析出的目标对象查最多两跳路径（含平行外键）；缺路径时仍保留找到的表卡片。 |
| 列出上一个业务月已支付的订单 | `ontology_recipe`（本地确定性草稿） | 匹配已有已确认业务定义时，按其版本和时区生成确定性草稿，并在对话中留下对应轮次卡片（不再仅弹 Modal 旁路）。 |
| 按月份统计已支付订单 | `draft_sql`（通用 SQL 草稿） | 先生成发送预览由用户一键确认；缺影响结果的口径时先澄清。用户运行后，画布按返回数据展示趋势或原始表。（将已确认 Ontology 定义作为通用草稿口径依据在第二阶段接入原生上下文。） |

在上述三轮订单复现场景中，`flow.orders` 显示为按表名匹配的订单表候选，`flow.orders_goods` 显示为按订单主题与明细词匹配的订单商品明细候选，`flow.order_coupon` 列为订单优惠券相关候选。候选理由指向可验证的表名、字段、注释或已确认说明。只有有效的物理外键或已确认逻辑关系可标为「已确认关系」。在 `flow` 结构快照里，两跳内不存在 `orders` 与 `orders_goods` 的物理外键路径。

## 能力矩阵与入口边界

首版从桌面 Query 进入，将现有 [QueryPage.tsx](../../apps/frontend/src/components/query/QueryPage.tsx) 的单一 `canDraft` 拆分为 `canExploreLocally` 与 `canDraftSql` 两项独立能力：

| 运行环境 / 场景 | 本地找表 / 查结构 / 查关系 | AI 画布展示 SQL 运行结果 | Ontology 确定性配方 | 通用远程 SQL 草稿 |
| --- | --- | --- | --- | --- |
| 桌面端 · PostgreSQL / MySQL · 当前快照 · 已配在线模型 | 支持 | 支持（含多结果集） | 支持（符合引擎与版本校验） | 支持（预览后确认发送） |
| 桌面端 · PostgreSQL / MySQL · 当前快照 · 离线 / 未配模型 | 支持（零等待） | 支持 | 支持 | 不可用，提示配置模型，本地结果保留 |
| 桌面端 · SQLite · 当前快照 | 支持（解除现有 `canDraft` 屏蔽） | 支持（编辑器手写只读 SQL 可添加到画布） | 不支持 | 不支持；提问 SQL 草稿时本地给出明确能力提示，不调用 `prepare_discovery` |
| 桌面端 · 历史快照（`!latest`） | 支持（标注快照时间供查阅） | 不支持新运行 | 不支持 | 不支持（要求当前最新快照） |
| Web Viewer | 沿用现有浏览范围 | 不支持 | 不支持 | 不支持 |

## 编排、路由与本地工具

### 本地意图路由与主题继承

采用单一任务编排器，本地路由**零模型调用、不等待 `ontologyLoading`**，严格按以下优先级判定本轮任务：

1. **显式界面动作优先**：用户点击卡片上的「定位表」「定位字段」「查看字段」「查看关系」「用此上下文起草 SQL」或已手动固定对象范围，直接按动作分发，不重新猜测意图。
2. **显式 SQL / Ontology 配方判定**：仅当文本包含查询/统计/列表/汇总/筛选等 SQL 意图，且存在有效已确认定义时检查 Ontology。扩展 [matchingOntologyDefinitions](../../apps/frontend/src/platform/ontology-types.ts) 以覆盖「列出上一个业务月已支付的订单」「上月已支付订单」等自然表达，同时把「解释/查看某业务定义口径」区分到定义查阅而非直接生成查询。定义待复核时在轮次卡片展示复核入口。
3. **本机规则分类（中英双语）**：
   - 命中字段/列/结构询问（如「有哪些字段」「表结构」「columns/schema of」）且解析到目标表 → `inspect_schema`；若未锁定具体表但问某表是否含某字段（如「订单表里有没有支付状态字段」），先按表名解析目标表，命中则进 `inspect_schema` 并高亮字段，未唯一命中则回退 `find_tables`。
   - 同时命中找表与关联询问（如「找订单和明细表，看看能否关联」）→ `find_tables_and_relationships`（顺序执行找表 + 查关系两步本地工具）。
   - 命中关联/外键/JOIN 询问（如「怎么关联」「外键」「join/relationship between」）→ `find_relationships`。
   - 命中找表询问（如「有哪些表」「相关表」「which tables」「明细表呢」）→ `find_tables`。
   - 命中数据读取/统计/聚合/过滤/趋势/对比/SQL 起草意图（如「看看订单数据」「按月统计」「count/list/summarize」）→ `draft_sql`。
   - **意图不明时的兜底**：先执行本机找表展示带证据的候选卡片，再在卡片下方提供「查看表结构」「查看关系」「基于这些表起草 SQL」三个直接动作，不擅自触发远程请求。
4. **跨轮主题继承与重置（`activeTopic`）**：
   - 会话维护结构化 `activeTopic`（本轮识别出的核心业务词/概念，如 `订单`）和 `boundTables`（最近已解析或用户勾选的表引用）。
   - 仅当本轮文本出现明确承接信号（如「那…呢」「它的…」「还有哪些」「明细表呢」「子表呢」「关联表呢」）且未引入新业务主词时，才沿用 `activeTopic`，并在提问区/轮次头显式展示可一键清除的胶囊「沿用主题：订单 ×」。
   - 当本轮出现显式切换信号（如「再问支付表」「换个问题」「查一下用户表」）或识别出新的独立业务主词/表名时，重置 `activeTopic` 并重新检索。

```mermaid
flowchart LR
    A[用户当前提问 / 卡片动作] --> B[意图路由与结构化上下文绑定]
    B --> P[取任务允许集合 ∩ 当前有效权限]
    P --> C[本地查表 / 查结构 / 查关系 / 业务定义]
    C --> D[带依据的结构卡片]
    C --> E[缺失口径或范围受限时引导]
    C --> O[已确认 Ontology 确定性草稿]
    C --> F[生成远程 SQL 草稿预览]
    E --> B
    F --> S[用户核对并一键确认发送]
    S --> M[原生派发并校验 SQL 与引用]
    O --> H[打开 SQL 编辑器审阅]
    M --> H
    D --> V[AI 画布展示结构证据]
    H --> R[用户显式 Run]
    R --> Q[AI 画布按执行引用展示结果]
```

### 工具集与实现复用

| 工具 | 输入与输出 | 可复用实现与改造点 |
| --- | --- | --- |
| `find_tables` | 当前快照、本轮检索词、可选继承 `activeTopic`、可选域过滤 → 分页候选、结构化 `DiscoveryEvidence[]` | 改造 `discoverTables` 的分词、词典、打分与结构化理由；复用 `BusinessExplorer` 定位能力 |
| `inspect_schema` | 当前快照、已解析 `ObjectKey` → 字段定义、主外键、约束、注释、自引用外键与来源 | 复用已加载快照与证据查看组件；在 `App.tsx` 新增 `locateColumn(table, columnName)` |
| `find_relationships` | 两个 `ObjectKey`、最大跳数（默认 2）与上限（默认 8 条） → 唯一路径、多条有序路径、自关联说明或「未找到 + 同名字段线索」 | 复用 `knownRelationships` 边校验；新增 `findKnownPaths` 枚举并按跳数/边类型排序截断 |
| `resolve_ontology` | 业务概念与当前快照 → 已确认定义、版本、复核状态及确定性草稿 | 扩展 `matchingOntologyDefinitions`；遵循引擎版本与复核校验 |
| `draft_sql` | 本轮目标与澄清回答、已选对象、明确关系边 → 预览对象 → 校验后 SQL、假设或澄清项 | 复用 `prepare_discovery`、`run_discovery`、`sql_draft::validate_sql`；移除 `directSend` |

本地工具输入均使用结构化对象引用，输出严格区分「结构记录」「已确认团队说明」「名称/同名字段线索」。任何导航目标或证据引用都必须在绑定快照中可重新解析。

### 导航接线、多路径与工作流断点处理

1. **导航接线**：`App.tsx` 向 `QueryPage` 传入 `onLocateTable` 与新增的 `onLocateColumn(table, columnName)`（切换至 `explore` 模式、定位表、设置 `columnFocus` 并展开右侧检查器），替换现有 [QueryDraftPanel.tsx](../../apps/frontend/src/components/query/QueryDraftPanel.tsx#L155) 中的空 `onLocate={() => {}}`。
2. **多路径、平行外键与枢纽表防护**：
   - `findKnownPaths` 支持最多 2 跳路径枚举，按「1 跳物理外键 > 1 跳已确认逻辑关系 > 2 跳路径」确定性排序，默认上限 8 条并注明是否截断，防止 `users`/`tenant` 类枢纽表在 499 张表规模下引发路径爆炸。
   - 单表查结构/查关系时显式展示自引用外键（如 `parent_id -> id`），同时注明首版通用 SQL 草稿不支持同表自连接（[sql_draft.rs](../../crates/ai-context/src/sql_draft.rs#L255)）。
   - **平行外键与歧义连接约束**：同一对表存在多条关系（如账单地址与配送地址）时，查关系卡片全部展示供查看和讨论；首版通用 SQL 草稿**同时在前端校验与 Rust `build_context` 中拒绝**所选表间存在平行边或无唯一明确映射的请求，确保纵深防御。第二阶段在 `DiscoveryTask` 与 `sql_draft::validate_sql` 同步引入 `selectedRelationshipIds` 后，开放按指定边起草。
3. **从找表/查关系进入多表 SQL 草稿的两个关键出口**：
   - **缺已确认关系时（如 `flow.orders` 与 `flow.orders_goods`）**：关系卡片展示「两跳内无已确认路径」与「待核对线索（如同名字段 `order_id`）」，直接提供「创建/确认逻辑关系」动作；用户在现有关系流程确认后返回当前 Query 会话，自动刷新路径与起草可用性。
   - **受 `currentTable` 发送范围限制时**：当用户从找表卡片勾选 2–3 张表并点击起草 SQL，但当前来源设置为默认的 `currentTable` 时，不清空已选表，而在卡片内明确提示原因并提供两条出口：① 仅以某一张根表起草单表 SQL；② 点击「调整 AI 发送范围」跳转设置（`oneHop` / `domain`），调整后返回同一 Query 会话自动重新校验。

## 检索与排序规则

- **本地检索输入纯净化**：检索仅使用本轮用户文本与结构化状态（`activeTopic`、已选对象、域过滤），彻底剥离历史问答拼接、模型澄清文案和内部英文标签。
- **分词、词典与边界匹配**：
  - 英文标识符按 `_`、camelCase 和非字母数字边界切词，禁用无边界短子串匹配（消除 `up` 命中 `coupon`、`or` 命中 `orders` 类误召回）。
  - 中文支持短语/词元切分并扩展内置业务词典（补齐 `明细 -> detail/item/line/goods`、`优惠券 -> coupon`、`会员 -> member`、`购物车 -> cart`、`门店 -> store/shop`、`渠道 -> channel`、`金额 -> amount/price` 等常见词），同时支持直接命中表注释、字段注释和已确认说明中的中文短语。
- **分层排序与防字段淹没**：
  1. 完整限定名（`schema.table`）精确命中 > 完整表名精确命中；
  2. 表名词元 / 别名命中（含单复数 `order` ↔ `orders` 与中英映射）；
  3. 确认团队说明、表注释命中；
  4. 字段名 / 字段注释命中采用上限衰减（单表多列命中同一词不再线性叠加超过表名命中），从而移除 [query-context.ts](../../apps/frontend/src/components/query/query-context.ts#L27-L28) 中重复构造 `namesOnly` 快照的变通逻辑。
- **结构化理由与国际化**：`DiscoveryCandidate` 改为返回结构化 `DiscoveryEvidence[]`（含 `basis`、命中词、字段名与置信类别），由界面层按当前 `i18n` 语言格式化展示，替代 [business-discovery.ts](../../apps/frontend/src/graph/business-discovery.ts#L74) 中的硬编码英文 `reasons`。变更须同步回归 `BusinessExplorer` 与 `schema-search`。[全局结构搜索](../../apps/frontend/src/graph/schema-search.ts) · [业务找表入口](../../apps/frontend/src/components/BusinessExplorer.tsx)

## 核心契约、会话生命周期与并发控制

### 会话存储与组件解耦

将 Agent 会话与远程请求状态机统一上移至 App 层内存存储 `QueryAgentStore`（按 `sourceId` 隔离，独立于 `QueryPage` 组件树和 `localStorage` 持久化的 SQL 编辑器草稿），彻底替代 [QueryDraftPanel.tsx](../../apps/frontend/src/components/query/QueryDraftPanel.tsx#L44) 的 `key` 销毁重建机制和 [DiscoveryAssistant.tsx](../../apps/frontend/src/components/DiscoveryAssistant.tsx#L41-L55) 的组件内状态生命周期（`DiscoveryAssistant` 拆分为无状态预览/控制视图或由 Store 驱动）：

- **视图切换不丢状态**：点击「定位表」「定位字段」或临时打开其他标签页（同一 `sourceId` 且快照/设置未变）卸载 `QueryPage` 时，已完成轮次、已生成的预览以及同一代次内进行中的远程请求由 `QueryAgentStore` 托管保留，返回 Query 即恢复。
- **代次与失效规则**：同一来源切走再切回建立新 `workspaceGeneration`；当 `sourceId`、`snapshotId`/指纹、连接修订、AI 设置/隐私策略或所引用语义变化时，立即递增代次、调用 `cancel_discovery` 取消旧运行、使待发送预览失效，旧轮次仍作为历史只读回看（后续动作须在当前快照重新准备），晚到响应因代次或运行标识不匹配被丢弃。
- **同会话单飞并发规则**：同一来源会话最多存在一个活动远程阶段（`preparing` / `preview_ready` / `sending`）。用户在前一轮尚未完成时提交新提问，自动取消旧轮未完成的远程请求（旧轮标为「已取消/已由新提问取代」但保留其本地卡片），再启动新轮。

### 核心数据结构（首版最小契约）

```ts
export type AgentTaskKind =
  | "find_tables"
  | "inspect_schema"
  | "find_relationships"
  | "find_tables_and_relationships"
  | "ontology_recipe"
  | "draft_sql";

export type TurnStatus =
  | "retrieving"
  | "answered"
  | "needs_clarification"
  | "awaiting_action"
  | "cancelled"
  | "failed";

export type RemotePhase =
  | "idle"
  | "preparing"
  | "preview_ready"
  | "sending"
  | "done"
  | "cancelled"
  | "expired"
  | "failed";

export interface AgentTurn {
  turnId: string;
  attemptId: string;
  generation: number;
  sourceId: string;
  snapshotId: string;
  snapshotFingerprint: string;
  taskKind: AgentTaskKind;
  userText: string;
  inheritedTopic?: string;
  boundTables: ObjectKey[];
  status: TurnStatus;
  remote: {
    phase: RemotePhase;
    requestId?: string;
    preview?: DiscoveryPreview;
    errorCode?: string;
  };
  canvasSpec?: CanvasSpecV1;
  resultRefs: ExecutionResultRef[];
  trace: TurnDiagnosticStep[]; // 仅记录阶段、计数、耗时与原因码，不含自由文本/SQL/行数据
}

export interface AgentSession {
  sessionId: string;
  sourceId: string;
  generation: number;
  activeTopic?: string;
  pinnedContext?: { root: ObjectKey; tables: ObjectKey[]; domainId?: string };
  activeTurnId?: string;
  turns: AgentTurn[];
}
```

退出应用结束首版内存会话。运行诊断只记录标识、计数、耗时及原因码，省略问题原文、表和定义自由文本、SQL、请求正文、供应商原始错误、行数据和凭据。本机外发记录继续由现有机制记录发送尝试。

## 远程模型、澄清输入与执行权限

### 预览与发送交互（移除 `directSend`）

- **显式取消 `directSend`**：当前 [QueryDraftPanel.tsx](../../apps/frontend/src/components/query/QueryDraftPanel.tsx#L155) 的 `directSend` 会在提问后自动静默发送。本方案在 Query 全量移除 `directSend`，所有远程动作统一走「准备预览 → 用户点击发送 → 原生派发」三步。
- **一步确认体验**：对于明确的 `draft_sql` 轮次，保留 `autoPrepare = true` 自动准备预览（列出提供商、模型、目标地址、本轮发送文字与结构化证据），用户核对后点击一次「发送并生成 SQL」即派发；本地找表/查结构/查关系轮次不触发远程准备。同步更新 [QueryDraftPanel.test.tsx](../../apps/frontend/src/components/query/QueryDraftPanel.test.tsx)。

### 多轮 SQL 澄清的远程输入契约

严格区分「本地检索输入」与「远程 SQL 草稿输入」，解决多轮澄清追问时既不能丢失查询目标、又不能污染检索与模型上下文的问题：

- **扩词（`Expand`）**：只发送本轮用户文字和固定指令，不附带元数据或历史。
- **单轮/多轮 SQL 草稿（`DraftSql`）**：
  - 历史探索轮次、本地工具输出、模型澄清长文案、内部英文标签和摘要留在对话层，不进入远程请求。
  - 当用户在 SQL 草稿澄清后补充口径（如原目标「按月份统计已支付订单」，本轮回复「`status = 2`，按 `created_at` 统计」）：
    - **首版（复用现有 `DiscoveryTask.question`）**：前端将「当前 SQL 目标」与「用户已给出的澄清回答」合成为一份干净、无内部标签的「本轮待发送草稿要求」，在预览卡片中完整展示并允许用户发送前直接编辑（总长仍受原生 2,000 字符限制）。
    - **第二阶段（扩展原生协议）**：在 `DiscoveryTask` 新增受 `deny_unknown_fields` 校验的结构化字段 `goal`、`clarificationAnswers`、`selectedRelationshipIds` 和 `ontologyDefinitionRefs`，由 Rust 侧按固定模板构造请求并纳入签名。
- **范围与证据校验**：
  - `currentTable` 仅允许本轮确认的根表；`oneHop` 从该根表有效关系计算；`domain` 由用户明确选定单个业务域。找表候选本身不授予外发权限。
  - 已确认团队说明的完整依赖均须在发送范围内才可加入。**第二阶段接入 Ontology 定义作为通用 SQL 口径依据时**，同样须满足 `include_confirmed_semantics` 开启、定义引用的订单表与支付表均在当前 `SendScope` 内、且将定义版本纳入原生预览签名（定义变更即失效）。
  - 一次发送对应一个逻辑请求；重试前复验签名与权限，取消后停止后续尝试并丢弃晚到结果。数据库行、凭据和查询历史严禁出本机。[发送范围](../AI_DATABASE_UNDERSTANDING_STAGE_TWO.md) · [原生证据校验](../../crates/ai-context/src/discovery.rs) · [原生请求生命周期](../../apps/desktop/src-tauri/src/discovery.rs)

### SQL 草稿交接

- **首版**：沿用现有 `onUseSql` 进入 SQL 编辑器审阅确认弹层，并由编辑器显式保存发起轮次 `turnId` 与草稿引用；用户始终在编辑器中显式触发 `Run`（沿用只读校验与行数限制）。
- **第二阶段**：新增带来源凭据的 Agent 草稿交接（对比现有 [query-state.ts](../../apps/frontend/src/components/query/query-state.ts#L7-L11) 的 `DraftOrigin` 新增 `agentDraft` 变体），携带原生核验的来源与连接修订、快照指纹、表/关系证据、适用定义版本及 SQL 哈希。点击「打开 SQL 编辑器」时由原生层复验绑定；失效草稿仅可回看并提示重新准备；SQL 文本被改动后立即撤掉原草稿验证标记。[只读执行](../../apps/desktop/src-tauri/src/commands/query.rs)

## AI 画布与数据渲染

### Query 中的分析体验

现有 Query 中的「起草查询」标签页扩展为「AI 画布」，与「SQL 编辑器」共享当前来源与工作区。空会话保留欢迎页和示例问题；产生工件后，宽窗口并排显示对话与画布，窄窗口以「对话 / 画布」切换。画布默认展示当前轮次工件，点击历史消息可切换回看旧卡片，展开/收起与切图保持当前选中的结果集。

| 场景 | 画布默认呈现 | 用户动作 |
| --- | --- | --- |
| 找表、查字段 | 表或字段索引，展示限定名、类型与本地化匹配依据 | 定位到表/字段、查看字段、勾选对象继续提问或起草 SQL |
| 查关系 | 路径、边类型与完整有序映射；缺路径时展示同名字段线索 | 核对关系、创建/确认逻辑关系、打开模型视图 |
| 草稿待审阅 | SQL、口径、假设与待确认项，状态为「待运行」 | 打开 SQL 编辑器、补充澄清口径 |
| 运行得到单值、时间序列或类别 | 指标卡、折线图或柱状图（按数据形状自动决定），同时保留数据切换 | 查看精确原值、切换图表/数据、点击图点定位完整表对应原始行 |
| 宽表、明细、多结果集或图表条件不满足 | 小表预览和完整分页表入口；批量语句按「结果 1」「结果 2」保留顺序 | 切换结果集、在完整表格或编辑器中查看全部返回行 |

### 工件契约与引用化渲染

复用现有 [QueryDraftAnswer.tsx](../../apps/frontend/src/components/query/QueryDraftAnswer.tsx) 与 `json-render` 机制，将「按 SQL 文本匹配单次执行」升级为**引用化 `CanvasSpecV1` + 共享结果存储**：

```ts
export interface ExecutionResultRef {
  resultId: string;
  queryId: string;
  statementIndex: number; // 0-based，多语句批次保留顺序
  sourceId: string;
  snapshotId: string;
  connectionRevision?: string;
  origin: "agentDraft" | "agentDraftEdited" | "ontologyRecipe" | "manual";
  turnId?: string;
  executedSql: string;
  executedAt: string;
}

export interface CanvasBlock {
  blockId: string;
  kind:
    | "summary"
    | "table_list"
    | "schema_detail"
    | "relationship_paths"
    | "clarification"
    | "sql_draft"
    | "metric"
    | "chart"
    | "result_table";
  resultRef?: ExecutionResultRef;
  columnIndices?: number[]; // 引用结果集列序号，不在 spec 中复制完整行数据
  options?: { chartMode?: "line" | "bar"; activeStatementIndex?: number };
}

export interface CanvasSpecV1 {
  version: 1;
  turnId: string;
  blocks: CanvasBlock[];
}
```

- **图点定位原始行**：[result-presentation.ts](../../apps/frontend/src/components/query/result-presentation.ts) 的 `ChartPoint` 新增 `rowIndex: number`（在时间排序覆盖 `order` 后仍保留原行序号）。由于预览小表仅含前 12 行而图表最多含 60 个点，点击任意图点（尤其是第 13–60 行）时，直接打开同一 `resultId` 的完整分页表视图，并由 [QueryResultGrid.tsx](../../apps/frontend/src/components/query/QueryResultGrid.tsx) 新增的 `focusRowIndex` 属性自动跳转到对应页并高亮聚焦该行。
- **模型不控制渲染代码**：图表投影与布局完全由本机规则计算；后续即使引入展示建议，也仅接收目录允许的视图类型与可验证列序号，动作触发时均复验来源与引用。

### 数据绑定、改写归属、精度与内存淘汰

- **绑定与改写后归属**：SQL 开始执行时捕获来源、连接修订、快照和发起者，成功结果按 `queryId` + `statementIndex` 入库。经 AI 草稿打开编辑器执行时：
  - 未修改 SQL：保留草稿验证标记并自动关联到原轮次画布；
  - **用户微调/改写 SQL 后运行**：立即撤下原草稿验证标记，但仍以 `origin: "agentDraftEdited"` 自动回挂到原轮次画布，显式标注「已编辑 SQL 的运行结果」并支持查看实际执行的 SQL（符合日常微调 `LIMIT`/条件的高频工作流）；
  - 手写无关查询：默认留在 SQL 编辑器，可从结果栏显式点击「添加到 AI 画布」。相同 SQL 多次运行生成不同 `resultId`，互不覆盖。
- **图表安全与原值保留**：沿用现有规则（单行单列完整数值→指标卡；2–60 行可识别一致日/月序列→折线图；≤24 类别单维度单度量→柱状图）。超出安全精度的大整数/DECIMAL、截断单元格、NULL、重复标签或宽表均回退表格并注明原因；明确区分「返回零行」「返回数值 0」「部分结果（达到行数上限）」。
- **共享结果存储与 Pin 淘汰规则**：每次执行结果在内存 `QueryResultStore` 中仅存一份，按 `sourceId` 隔离，单来源设置默认上限（如最多保留 20 份结果或估算总占用 ≤ 32 MiB，单次执行仍受 Rust 侧 `DEFAULT_RESULT_BYTES` 限制）。超限时按 FIFO 优先释放最早且**未被 Pin** 的结果；**SQL 编辑器当前展示的 `session.output` 与画布当前正在查看的结果集强制 Pin，不得被后台淘汰**。结果释放后保留卡片摘要，重取数据须用户重新运行。行数据与图点值绝不写入持久化草稿、诊断或模型请求。
- **无障碍与稳定性**：图表、数据切换与结果集标签支持键盘焦点和读屏描述；分页、展开和切图不重置对话滚动位置，也不触发新的查询或模型调用。

## 开源 Agent 的可复用机制（方法论参考）

本方案的工程机制参考了 FrontierHarness Eval（固定任务 + 可执行判分器 + 按通过次数计成本）及公开开源 Agent 的架构实践：[榜单与评测方法](https://github.com/frontier-harness-eval/eval/blob/main/README.md) · [在线榜单](https://frontierharness.org/live/)

| 参考方向 | 借鉴机制与出处 | 在 Nodal Studio 中的落地 |
| --- | --- | --- |
| 轮次事件与宿主管控 | Codex CLI 轮次事件协议、Apache Maka Rust Host 权责与操作日志（[Codex](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/json/ServerNotification.json) · [Maka](https://github.com/apache/maka/blob/main/platform/README.md)） | UI 消费带 `turnId` 的事件；Rust 负责远程范围、签名与 SQL 校验；诊断仅留非敏感状态与原因码。 |
| 界面历史与模型输入分离 | Pi 会话重建、Oh My Pi 过期工具输出裁剪（[Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md) · [Oh My Pi](https://github.com/can1357/oh-my-pi/blob/main/docs/compaction.md)） | 对话卡片长期可读；模型输入按当前快照与已确认证据按需组装，不拼接历史标签与过期检索。 |
| 权限交集与显式确认 | OpenCode 权限规则、DSH 配置档、Grok Build、Cline Plan/Act、Kimi 确认面板（[OpenCode](https://opencode.ai/docs/permissions/) · [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/python-sdk.md) · [Cline](https://github.com/cline/cline/blob/main/docs/core-workflows/plan-and-act.mdx) · [Kimi](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/guides/interaction.md)） | 工具集 = 任务允许 ∩ 当前策略；预览与发送分离，编辑与执行分离。 |
| 长期知识确认与预算控制 | Hermes 记忆写入确认、mini-SWE-agent 步数/费用上限、ZCode/MiniMax 事件契约（[Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory#controlling-memory-writes-write_approval) · [mini-SWE-agent](https://github.com/SWE-agent/mini-swe-agent/blob/main/src/minisweagent/agents/default.py) · [MiniMax SDK](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/code-sdk/README.md)） | 仅用户确认且快照证据有效的业务定义/说明参与召回；同一内部契约驱动 UI 与离线评测。 |

## 实施顺序与验收

1. **阶段 1（本地 Agent 闭环 + AI 画布 + 安全收口）**：
   - 实现本地意图路由、结构化 `activeTopic` 继承、改进 `discoverTables`（分词/中文词典/分层打分/结构化本地化理由）及 `findKnownPaths` 多路径枚举（含平行外键与枢纽表截断）。
   - 上移 `QueryAgentStore`（含单飞并发控制、代次失效）与 `QueryResultStore`（含 Pin 淘汰），在 `QueryPage` 解耦 `canExploreLocally` / `canDraftSql`（开放 SQLite 本地探索与结果画布），移除 `directSend`（保留 `autoPrepare` 一步确认），补齐 `App.tsx` 的 `onLocateTable` / `onLocateColumn` 接线及 `currentTable`/缺外键工作流出口。
   - 在 Rust `build_context` 同步拒绝平行边歧义草稿；落地引用化 `CanvasSpecV1`、`ChartPoint.rowIndex` 与 `QueryResultGrid.focusRowIndex`、多结果集切换及编辑后 SQL 结果回挂；拓宽 `matchingOntologyDefinitions` 并纳入轮次卡片。
2. **阶段 2（原生协议增强 + 跨轮语义 + 画布交互深化）**：
   - 扩展 `DiscoveryTask` 结构化字段（`goal`、`clarificationAnswers`、`selectedRelationshipIds`、`ontologyDefinitionRefs`）及 `sql_draft::validate_sql` 指定边校验；将符合 `SendScope` 与 `include_confirmed_semantics` 的 Ontology 定义接入通用 `DraftSql` 与预览签名。
   - 落地带原生复验的 `agentDraft` 草稿交接凭据与一次性发送许可；支持画布选点/选行追问、图表列切换和基于同一结果的本地视图筛选。
3. **阶段 3（长会话负载与对比分析）**：
   - 基于长会话与大结果实测数据优化上下文裁剪和可选本地恢复（仅恢复已完成工件，未完成轮次标「已中断」且不恢复旧凭据）；支持同口径两次执行的并排对比；持续以固定题集追踪通过率与通过成本。

| 用例 | 通过条件 |
| --- | --- |
| 订单找表第 1 轮：「当前和订单相关的有哪些表」 | 路由为 `find_tables`，首批 5 张卡片含 `flow.orders` 和 `flow.orders_goods`，匹配依据按当前界面语言展示且可定位。 |
| 订单找表第 2 轮：重复原问 | 两张订单表仍在首批，第 1 轮可完整回看；`coupon` 不在首批且无 `up` 匹配理由。 |
| 订单找表第 3 轮：追问「那明细表呢」 | 显式展示「沿用主题：订单」，首批含 `orders_goods`，前两轮可回看；三轮均满足零远程准备、零发送、零 DB 执行。 |
| 复合提问：「找订单和明细表，看看能否关联」 | 记录找表与查关系两步本地过程；缺路径时保留两张表、同名字段线索及「创建逻辑关系」入口；遇平行外键全部展示，且前端与 Rust 首版均拒绝歧义 JOIN 草稿。 |
| 同名表、复合关系、自引用 FK 与中英等价问 | 保留限定名，完整有序映射，单表展示自引用外键；中英文均召回预期对象，匹配依据本地化。 |
| 定位表/定位字段、切库与 `A → B → A` | 定位表/字段后返回原来源保留旧轮与已备预览；切库不混用轮次；进行中提问提交新轮取消旧请求；重开页面不自动发送。 |
| SQLite 与历史快照能力边界 | SQLite 可用本地找表/查结构/查关系并将手写查询结果加入画布，问 SQL 草稿给出本地提示且零远程准备；历史快照标注时间仅供本地查阅。 |
| `currentTable` 范围下多表起草出口 | 勾选 2 张表起草时保留勾选，明确提示范围限制并提供「单表起草」或「调整设置并返回」出口。 |
| 多轮 SQL 澄清追问 | 澄清后仅回复口径时，预览明确展示「SQL 目标 + 用户澄清回答」供编辑并一键发送，不含内部标签或模型长文。 |
| Ontology 配方与跨月统计 | 「列出上一个业务月已支付的订单」命中有效定义走确定性配方并生成对话轮次，不因 `ontologyLoading` 阻塞本地找表；「按月份统计已支付订单」走通用草稿。 |
| 未配模型、越权、权限变化、重试取消 | 本地结果可用；伪造引用无导航；过期/越权预览零发送；重试后取消阻止后续尝试，已发正文严格等于预览。 |
| 画布执行前后、编辑 SQL 运行与多结果集 | 草稿态显示「待运行」；未改 SQL 保留验证标记，改写 SQL 后撤下标记但结果仍以「已编辑 SQL」回挂该轮；批量 `orders` + `orders_goods` 两语句正确切换「结果 1」「结果 2」，部分失败保留成功结果。 |
| 60 点图表定位第 25 行、精度与淘汰 Pin | 点击超过 12 行的图点自动跳转完整分页表并高亮对应 `rowIndex`；不补月、不合并重复标签、精确区分零行/零值/部分结果；触发内存淘汰时不释放编辑器或画布当前 Pin 的结果。 |
| 画布隐私与无障碍 | 切库/释放/伪造引用显示对应状态；键盘可切图、切结果集并读出图点原值；远程 HTTP 正文不含任何数据行或图点值。 |
| 第二阶段：草稿复验、指定边、Ontology 上下文与选点追问 | 连接/快照/映射/定义版本变化阻止交接；指定边校验通过；Ontology 定义受 `SendScope` 约束；选点追问与本地筛选共用同一 `resultId` 且可还原。 |

### 评测方法与遥测改造

- **CI 固定合成输入**：为每道题提供版本化快照（含 `orders`、`orders_goods`、`coupon`、`order_coupon`、5+ 干扰表，以及同名 schema、缺关系、复合关系、自引用与平行外键变体）、必含/禁含对象、预期意图、终态与边界调用次数。三轮订单找表逐轮判分；真实 `flow` 快照用于本机复验并记录指纹与非敏感状态。
- **在边界判分**：前端回归校验 `prepareDiscovery`、`runDiscovery`、`executeReadonlyQuery` 与定位回调；原生测试用环回 HTTP 校验每次 POST 的目标、次数和正文严格等于预览。[现有 Query 回归](../../apps/frontend/src/components/query/QueryDraftPanel.test.tsx) · [原生请求契约测试](../../apps/desktop/src-tauri/src/discovery_tests.rs)
- **遥测采集范围补充**：当前 [discovery.rs](../../apps/desktop/src-tauri/src/discovery.rs) 的 `DiscoveryResult` 与 `send_request` 尚未返回 OpenAI-compatible 响应的 `usage` token 与重试次数 `attempt`。为支撑分组成本评测，需在原生层扩展非敏感执行统计字段（`httpAttempts`、`promptTokens`、`completionTokens`、`durationMs`），严禁写入任何提示词、回复正文或原始供应商错误。
- **分组报告与发布门槛**：按本地/远程与任务类型分别报告前五召回率、不必要澄清率、通过率、p95 耗时及按通过次数计供应商成本（总费用 ÷ 通过次数，基础设施故障单列）。首版发布门槛：合成三轮找表 100% 通过，越权发送、无效引用导航、跨来源写入与自动执行 SQL 均为零。
