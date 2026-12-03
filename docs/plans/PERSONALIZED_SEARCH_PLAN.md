# NodalStudio 零打扰本地适应与个性化检索方案

**状态**　P0、P1、P1.5 已通过本地自动化验收和 macOS ARM64 隔离实机复测。P2 等待批量冷启动需求复盘\
**覆盖范围**　数据库与模型顶栏搜索（`database` / `explore`）、服务端多库切换、代码快开、命令面板、表数据筛选、关联表选择、业务发现与问数、SQL 自动补全（独立专项）

---

## 核心初心与四条红线

让 NodalStudio 随着日常使用自然变得更顺手——系统顺带记住你本来就在做的事，在你本来就要做选择的地方把最贴合的选项排在最前，**全程零打扰**。

所有相关设计必须严格遵守四条红线：

1. **只从日常操作里顺带学习，不向用户索要反馈**：仅提取结构化使用信号（打开对象、常用筛选列、已执行 SQL 中的表/列引用等），绝不为了收集数据增加额外确认步骤。
2. **只在已有选择列表里无感生效，零主动打断式 UI**：**零主动弹窗、零改词 Toast、零顶栏红点、零引导气泡、零后台定时推送建议**。用户不关心时，完全感知不到它的存在。
3. **不破坏确定性与肌肉记忆**：精确匹配与前缀匹配档位永远高于历史热度；绝不重排目录树、表树、画布布局、`DataSourcePicker` 主连接菜单、表筛选原始列序或安全审查清单。
4. **隐私最小化、严格隔离、可一键清空**：搜索原文、SQL 原文、筛选值（`value`/`end`）、行数据与凭据绝不进入学习存储；严格区分「重置 L1 习惯」与「管理 L2 个人别名」；Web 模式关闭持久化且绝不降级写入 `localStorage`。

---

## 1. 全产品适用矩阵与明确禁区

### 1.1 适用场景与交互约束

| 模块 | 切入点 | 静默信号 | 零打扰生效方式与护栏 |
| --- | --- | --- | --- |
| **数据库与模型搜索** | [GlobalSearch.tsx](../../apps/frontend/src/components/GlobalSearch.tsx)（`database` / `explore` 共享） | 表访问 Frecency；用户主动保存的个人别名 | 空输入可展示当前库 Top 5 常用表（支持右键单条移除）；有输入时严格分档并在同档内按 Frecency 微调；别名命中在结果行与底部说明区轻标 `别名 · 词` |
| **服务端多库切换** | [ConnectionPanel.tsx](../../apps/frontend/src/components/ConnectionPanel.tsx)（`SearchSelect variant="database"`）、[DatabaseServerBrowser.tsx](../../apps/frontend/src/components/DatabaseServerBrowser.tsx) | 本服务器下各数据库访问 Frecency | 长列表切库时常用库在同档内自然靠前（**不动 `DataSourcePicker` 主连接顺序**） |
| **代码快开** | [CodeQuickOpen.tsx](../../apps/frontend/src/components/code-view/CodeQuickOpen.tsx) | 按仓库隔离的文件访问 Frecency | 将连续浮点 `rank` 拆为 `(tier, tieBreaker, frecency)` 离散元组，并与现有 `recent` 列表明确去重分工 |
| **表数据筛选** | [TableFilterEditor.tsx](../../apps/frontend/src/components/TableFilterEditor.tsx)（覆盖 [TableDataPreview.tsx](../../apps/frontend/src/components/TableDataPreview.tsx) 与 [SqliteTableWorkspace.tsx](../../apps/frontend/src/components/SqliteTableWorkspace.tsx)） | 某表高频筛选列名（**严禁存储筛选值 `value` / `end`**） | 采用原生 `<optgroup label="常用列">`（3–5 列）置顶 + 下方 `<optgroup label="全部列">` 保留原表顺序，绝不篡改默认列 `columns[0]` 与 `unchanged` 判定；表排序/列宽沿用既有 [table-data-preferences.ts](../../apps/frontend/src/platform/table-data-preferences.ts) 不重复建设 |
| **全局命令面板** | [CommandPalette.tsx](../../apps/frontend/src/components/CommandPalette.tsx) | 高频命令 Frecency | 空输入时保持既有 `view / structure / settings` 三组原序稳定，仅顶部增设显式「最近使用（最多 3 条）」；有输入时先补齐「精确 → 前缀 → 包含」分档，再在同档内微调 |
| **业务发现与问数** | [DiscoveryAssistant.tsx](../../apps/frontend/src/components/DiscoveryAssistant.tsx)、[QueryDraftPanel.tsx](../../apps/frontend/src/components/query/QueryDraftPanel.tsx) | 个人已保存别名与表热度（**仅限纯本地召回**） | 严禁将个人别名或热度拼入远端 LLM 请求体；若某次选表依赖个人别名命中，当次强制回退人工预览确认（绕过 `autoSendApproved`）并明示「别名未发送给模型」 |
| **关联表选择** | [RelationshipTargetPicker.tsx](../../apps/frontend/src/components/relationships/RelationshipTargetPicker.tsx) | 当前表常共现/相邻打开的目标表 | 补齐 `useMemo` 预索引与提前截断，在同档内提权高相关目标表 |
| **SQL 自动补全（P1.5 独立专项）** | [SqlEditor.tsx](../../apps/frontend/src/components/query/SqlEditor.tsx) | Rust 后端从用户已执行 SQL 异步提取的表频次、`JOIN` 表共现对与字段偏好（排除 `tableBrowse: true`） | 先缓存补全数组并用 CodeMirror `compareCompletions` 仅在同分时决胜（绝不越过 `FuzzyMatcher` 档位）；后续补齐 SQL 光标上下文补全（`FROM`/`JOIN`/`WHERE`/`alias.`）再开启共现与列偏好 |

### 1.2 明确移出与禁区清单

- **移出终端命令历史**：[terminal-command-history.ts](../../apps/frontend/src/components/terminal/terminal-command-history.ts) 当前仅为 xterm OSC-133 缓冲区行号导航器，无命令采集与历史检索 UI；抓取终端命令原文落盘极易泄露 `PGPASSWORD=`、Token、SSH 凭据，移出本方案。
- **严禁重排主连接菜单**：[DataSourcePicker.tsx](../../apps/frontend/src/components/DataSourcePicker.tsx) 为无搜索框静态菜单且 `ArrowDown` 聚焦首项，静默把生产库顶到首位会造成生产误切风险，严禁重排主列表。
- **严禁重排空间记忆结构**：左侧表树（`SchemaTree`）、代码目录树（`CodeDirectoryTree`）、已保存画布布局位置永久稳定。
- **严禁弱化安全护栏与客观审查**：全局只读锁、生产环境确认、写 SQL 确认弹窗、DDL Preflight 与 Schema Diff 列表绝不受个人习惯影响。
- **Agent 工作台仅做轻量状态记忆**：静默记住项目上次选用的模型连接、引擎与角色预设，绝不隐式改写或自动注入 Prompt 偏好。

---

## 2. 统一存储与作用域架构

对齐 [UNIFIED_STORAGE_AND_SYNC_PLAN.md](./UNIFIED_STORAGE_AND_SYNC_PLAN.md) 的分层模型，同时规避单连接锁竞争、跨设备路径失效与同步冲突。

### 2.1 可移植作用域键（`scope_key`）

直接复用 `semantic_model::knowledge::source_identity` 会引入三重缺陷（SQLite 哈希本机绝对路径违背 L2 同步红线；网络库遗漏 SSH 跳板机导致 dev/prod 同走 `127.0.0.1:3306` 串库碰撞；包含 `username` 导致切只读/读写账号别名丢失）。因此定义带命名空间前缀的专用归一化函数：

- **网络库（MySQL / PostgreSQL）**：`db:v1:{sha256(database_type, lower(host), port, database, ssh_host_port_if_any)}`
  - **剔除 `username`**，**纳入 SSH 隧道 `(ssh.host, ssh.port)`**，保留服务端返回的库名大小写，隔离名称仅大小写不同的数据库；
  - 必须基于具体数据库子 profile（`!profile.database.is_empty()`），父 server profile 不作为表级 `scope_key`（多库列表自身按 `server:v1:{sha256(database_type, lower(host), port, ssh_host_port_if_any)}` 隔离）。
- **SQLite**：
  - **L1（本机统计）**：按规范化路径哈希 `db:sqlite-local:{sha256(canonical_path)}` 隔离本机同名文件；
  - **L2（`search_alias` 同步层）**：绝不使用本机绝对路径，复用 `connection_sync.origin_id`（参考 `PortableModelTarget`）作为 `db:sqlite:{origin_id}`（未绑定同步前暂用本地 `source.id`，绑定同步时对齐）。
- **代码仓库**：`repo:v1:{repo_key}`；**全局命令面板**：`global:v1:commands`。

### 2.2 L1 纯本机静默信号（独立本机 SQLite 文件）

由于主库 `LocalSnapshotStore`（[lib.rs](../../crates/snapshot-store/src/lib.rs)）采用 `.max_connections(1)` 单连接池，且承载 `save_capture`、`apply_sync_transaction` 与 `VACUUM INTO` 升级备份，L1 信号**严禁写入主库**，改由独立文件 **`app_cache_dir/local-adaptation.sqlite3`** 承载：

- **连接与容错**：独立 `SqlitePool`，启用 `WAL`、`synchronous = NORMAL`、`busy_timeout = 3000`；属于可重建缓存，损坏或写盘失败时静默降级或重建，绝不阻塞前台或膨胀升级备份。
- **表结构与硬上限**（惰性指数衰减 `score = score * exp(-lambda * dt) + delta` 并限幅，前端每 2–5 秒或满 20 条事件合并单事务 flush；抽样淘汰超过 **180 天**及超出每范围上限的低分长尾）：
  1. `adapt_frecency(scope_key, entity_kind, entity_key, score, hit_count, last_used_ms)` — 单 `(scope_key, entity_kind)` 上限 **2,000 行**；
  2. `adapt_table_cooccurrence(scope_key, table_a, table_b, score, last_used_ms)` — 强制 `table_a < table_b`，单 `scope_key` 上限 **1,500 对**；
  3. `adapt_column_affinity(scope_key, table_key, column_name, usage_kind, score, last_used_ms)` — 单 `(scope_key, table_key, usage_kind)` 上限 **64 列**；
  4. `adapt_alias_disambig(scope_key, normalized_alias, table_key, score, last_used_ms)` — 单 `scope_key` 上限 **1,000 行**。
- **噪音过滤**：同一搜索/操作会话去重；忽略悬停、默认选中与未点击离开；SQL 提取仅在用户主动执行的查询成功后触发，严格排除 `tableBrowse: true` 的预览/探查查询。

### 2.3 L2 个人业务别名（复用 `workspace_records` 边表模型）

个人别名落库既有 `workspace_records`（[workspace_records.rs](../../apps/desktop/src-tauri/src/commands/workspace_records.rs)），采用**「一条 `(alias, table)` 映射一行」的边表模型**而非单行数组：

- `entity_type = "search_alias"`
- `record_key = "{sha256_16(normalized_alias)}:{sha256_16(canonical_table_key)}"`
  - 固定 ASCII hex + `:`，彻底规避 [entity_codec.rs](../../apps/desktop/src-tauri/src/connection_sync/entity_codec.rs) 的 `|` 实体 ID 分隔符冲突；
  - 双设备同时给同一个词绑定不同表时生成不同 `record_key`，**零冲突自动并集合并**，不会触发 `KeepBoth` 产生 `-copy-` 脏键；
  - 每条映射独立支持软删除（`deleted_at`）与 `enabled` 开关，消除本地并发编辑丢更新。
- `payload_json`：`{ "alias": "达人商品", "normalizedAlias": "达人商品", "tableKey": "public.kol_goods", "enabled": true, "sourceDisplayName": "flow-dev" }`（`sourceDisplayName` 仅用于复制列表展示，不参与唯一键）。
- **专用命令与同步闭环**：
  - 通过专用 Rust 命令读写 `search_alias`（不暴露前端裸调通用 `upsert_workspace_record`），P1 锁定 `visibility = "personal"`、强制按 `workspace_id` 过滤读写，校验单条长度（≤ 24 字符、禁换行/控制字符）与单库条数上限；
  - 后续开放同步时，同步补齐 `ALLOWED_WORKSPACE_ENTITY_TYPES`、前端 `WorkspaceEntityType`、`rehydrateWorkspaceRecordsFromSqlite` 刷新事件，以及 `crates/sync-engine/src/sanitize.rs` 出入站清洗。

### 2.4 生命周期、只读锁与模式边界

- **删除数据源联动清理**：同步更新 `delete_source_data` 与 `clear_regenerable_cache`，删除敏感连接时物理清理关联的 L1 信号与（可选/确认后清理）L2 `search_alias`，避免孤儿数据残留或重连后意外复活。
- **历史快照与 `!latest` 短路**：显式将 `historyPreview` 与 `QueryDraftPanel` 的 `!latest` 透传到检索与适应引擎，历史模式下完全跳过偏好读写。
- **只读锁边界**：`readOnlyLock` 生产库下**允许**添加/编辑个人别名（属纯本地检索辅助，不触碰远端库），不随团队 `TableKnowledgeForm` 一并锁死。
- **离线与 Web 模式**：Desktop `privacy.offline_mode` 下 L1/L2 本地能力完整可用，仅阻断 P2 远端 AI；Web 模式关闭 L1/L2 持久化，绝不回退写入明文 `localStorage`。
- **切库竞态防护**：切换 `scope_key` 瞬间同步切换本地缓存指针并校验异步响应归属，防止上一库的别名闪现到新库。

---

## 3. 核心检索性能与交互细节

### 3.1 严格五档排序与 5ms 性能保障

为消除“前缀与包含混档”的矛盾并守住千表万列快照下 **p95 额外开销 ≤ 5 ms** 的预算，[schema-search.ts](../../apps/frontend/src/graph/schema-search.ts) 与 [business-discovery.ts](../../apps/frontend/src/graph/business-discovery.ts) 做两项关键改造：

1. **严格五档分档（同档内按 Frecency / 消歧计数微调，绝不跨档）**：
   - **档 0**：精确限定表名或精确表名；
   - **档 1**：用户确认的精确个人别名；
   - **档 2**：表名前缀匹配 / 个人别名前缀匹配；
   - **档 3**：表名包含匹配 / 个人别名包含匹配；
   - **档 4**：字段名匹配与既有业务语义发现（注释、`confirmedNote`、业务域、内置词典）。
   - 输入统一做轻量归一化（去首尾空白、折叠空白、全半角与大小写归一化）；仅当 **档 0–3 合并去重后仍不足 `limit`** 时，才进入档 4 扫描，兼顾别名不被字段截断与热路径短路。
2. **一次性内存索引 `SnapshotSearchIndex`**：
   - 按 `snapshot` 与 `semantics` 缓存预构建索引（`WeakMap` / `useMemo`）：预计算每张表与每列的 `lowerName`、`lowerQualified`、`identifierTokens`、`stems`、`lowerComment`，并用 `Map<tableId, DomainGroup[]>` 与 `Map<tableId, ConfirmedNote[]>` 消除现有 `discoverTables` 中的 `O(K×T)` / `O(T×D)` 嵌套扫描和反复 `JSON.stringify`，避免千表万列下每次按键触发 30–150ms 卡顿。

### 3.2 修复误绑风险的被动式个人别名交互

- **规避 `GlobalSearch` 底部按钮误绑 Bug**：[GlobalSearch.tsx](../../apps/frontend/src/components/GlobalSearch.tsx) 列表项绑定了 `onPointerMove -> setActive(index)`，把「记住这个叫法」放到底部操作栏会导致鼠标下移扫过其他行时静默绑错表且挤占 300px 窄面板。改为：
  1. 仅当输入词**非表名精确/前缀命中且未登记**时，在当前选中行右侧提供轻量行内图标按钮（明确提示目标表名，支持右键菜单触发），绝不在精确查表时闪烁；
  2. 点击后做**原位状态反馈**（如行内变为「已记为 `kol_goods` 别名 · 撤销」持续至面板关闭），**零 Toast 且可即时撤销**；
  3. **空结果入口**：在空状态面板展示「将『当前词』关联到一张表…」按钮，点击后打开独立轻量选表弹层（支持按表名/字段/注释搜索），不硬塞进受 `usePopupPointerFocus`/`onBlur` 限制的下拉框内。
- **跨连接 / 同服务器跨库安全复制**：支持跨连接及同服务器跨库（如 `shop_dev → shop_prod`）复制别名。导入前对照目标快照校验表是否存在并展示可勾选预览列表（目标为 `production` 时显式提示环境差异）；默认冲突策略为**跳过目标库已有别名（绝不静默覆盖）**。
- **设置页收敛**：归入既有 `general` 或 `privacy` 分类下（不新增第 17 个顶层设置类目），清晰拆分为「本地习惯适应（开关 + 重置 L1 排序，不删别名）」与「个人别名管理（L2 增删改停用与复制）」。

### 3.3 SQL 结构提取（Rust）与补全接入（P1.5 独立专项）

- **Rust 端解析**：在 [commands/query.rs](../../apps/desktop/src-tauri/src/commands/query.rs) 成功执行用户 SQL 后异步触发（排除 `tableBrowse: true`），复用 `sqlparser`（按 `DatabaseType` 选用对应方言）并泛化 [code_view/analysis.rs](../../apps/desktop/src-tauri/src/code_view/analysis.rs) 的 `Resolver`。提取规则从简保准：解析失败静默丢弃；跳过 CTE、派生表与歧义未限定列；仅对能唯一映射到当前快照真实表的关系记录权重；`JOIN` 共现仅在同一 `Select.from` 作用域内成对记录。
- **前端 `SqlEditor` 分两步**：
  1. 按 `snapshot` 预构建缓存补全候选数组（消除每次触发全量 `flatMap`），通过 CodeMirror `Compartment` 动态注入偏好（避免重建 `EditorView` 丢光标/Undo 栈），并用 **CodeMirror 只在匹配分数相同时调用的 `compareCompletions` 按 Frecency 决胜**，100% 守住前缀匹配红线；
  2. 独立补齐轻量 SQL 光标上下文分析器（`FROM` / `JOIN` / `WHERE` / `ORDER BY` / `alias.`），再启用表共现与列偏好排序。

### 3.4 按需纯手动 AI 批量别名草稿（P2）

放弃后台定时整理与待审队列。仅当用户主动打开「选表生成别名草稿」时触发，且**严禁直调 `agent_models.rs::send_agent_chat_completion`**：

- **复用完整安全传输管道**：完全沿用 [table_understanding.rs](../../apps/desktop/src-tauri/src/table_understanding.rs) 的服务端 `prepare → preview → run` 状态机与传输护栏（校验数据源级 `OrganizationPolicy` 的 `ai.enabled` / `ai.include_comments` / `offline_mode`、`reqwest::redirect::Policy::none()`、拦截 URL 凭据/query/fragment、128 KiB 响应上限、5 分钟过期与请求体指纹校验）；若复用多模型连接选择，须将上述护栏下沉为共享传输层。
- **Prompt Injection 防护与强校验**：系统提示词声明表名与注释均为不可信数据；后端用 `deny_unknown_fields` 严格校验 JSON（限定目标表必须在本次勾选集合内、每表 ≤ 3 条、每条 ≤ 24 字符、无换行与控制字符）；预览草稿列表**默认全部不勾选**，由用户审阅勾选后直接写入 `workspace_records`，关闭页面即清空，无后台留存。

---

## 4. 代码落点总览

| 层 | 落点与改动摘要 |
| --- | --- |
| **L1 本机适应库** | 新增独立 SQLite 引擎（`app_cache_dir/local-adaptation.sqlite3`、WAL、上限与 180 天惰性淘汰）及 Tauri 批量读写/清空命令；联动 [storage.rs](../../apps/desktop/src-tauri/src/commands/storage.rs) 与 `delete_source_data`（并顺带将 `lib.rs` 硬编码的 `PRAGMA user_version` 改为使用 `LOCAL_SCHEMA_VERSION`）。 |
| **L2 个人别名与作用域** | 新增可移植 `scope_key` 函数与专用 `search_alias` Rust 命令（边表建模、工作区过滤、长度校验），写入 [workspace_records.rs](../../apps/desktop/src-tauri/src/commands/workspace_records.rs)；预留同步白名单、rehydration 事件与 `sync-engine/src/sanitize.rs` 清洗。 |
| **检索索引与排序** | 在 [schema-search.ts](../../apps/frontend/src/graph/schema-search.ts) 与 [business-discovery.ts](../../apps/frontend/src/graph/business-discovery.ts) 引入 `SnapshotSearchIndex` 与严格五档排序；接入 [GlobalSearch.tsx](../../apps/frontend/src/components/GlobalSearch.tsx)、[ConnectionPanel.tsx](../../apps/frontend/src/components/ConnectionPanel.tsx)（多库 `SearchSelect`）、[DatabaseServerBrowser.tsx](../../apps/frontend/src/components/DatabaseServerBrowser.tsx)、[CodeQuickOpen.tsx](../../apps/frontend/src/components/code-view/CodeQuickOpen.tsx)、[CommandPalette.tsx](../../apps/frontend/src/components/CommandPalette.tsx)、[TableFilterEditor.tsx](../../apps/frontend/src/components/TableFilterEditor.tsx)、[RelationshipTargetPicker.tsx](../../apps/frontend/src/components/relationships/RelationshipTargetPicker.tsx)。 |
| **AI 问数与 P1.5 SQL** | 在 [query-context.ts](../../apps/frontend/src/components/query/query-context.ts) / [QueryDraftPanel.tsx](../../apps/frontend/src/components/query/QueryDraftPanel.tsx) / [DiscoveryAssistant.tsx](../../apps/frontend/src/components/DiscoveryAssistant.tsx) 施加本地召回边界与预览回退护栏；在 [commands/query.rs](../../apps/desktop/src-tauri/src/commands/query.rs) 与 [SqlEditor.tsx](../../apps/frontend/src/components/query/SqlEditor.tsx) 落地 P1.5 SQL 提取与上下文补全。 |
| **P2 按需 AI 草稿** | 复用 [table_understanding.rs](../../apps/desktop/src-tauri/src/table_understanding.rs) 的安全 Prepared Preview 管道与 [agent_models.rs](../../apps/desktop/src-tauri/src/commands/agent_models.rs) 的密钥管理。 |

---

## 5. 分阶段交付与验收门槛

| 阶段 | 交付范围 | 验收标准 |
| --- | --- | --- |
| **P0 · 零打扰静默适应底座** | 独立 L1 SQLite 引擎 + 内存缓存 + 设置页独立开关与清 L1 入口；`SnapshotSearchIndex` 与五档排序；接入 `GlobalSearch`（含空输入 Top 5 常用表与单条移除）、服务端多库切换器、`CodeQuickOpen` 离散分档、`TableFilterEditor` `<optgroup>` 常用列、`CommandPalette` 顶部 3 条最近使用 | 千表万列快照下 p95 额外开销 ≤ 5 ms；精确匹配与前缀匹配名次 100% 保留；`DataSourcePicker`、目录树与画布零重排；`TableFilterEditor` 默认列与筛选值零污染；关闭或重置 L1 后立即恢复原序；**全流程零主动弹窗、零 Toast、零红点**。 |
| **P1 · 被动式个人别名与问数护栏** | 可移植 `scope_key` + `workspace_records` 边表建模 + 专用 Rust 命令；`GlobalSearch` 行内按需「记住」与原位撤销、空结果选表弹层、表右键/设置页管理、跨连接/跨库预览复制（默认跳过冲突）；`DiscoveryAssistant` / `QueryDraftPanel` 纯本地加权与预览回退护栏；`historyPreview` / `readOnlyLock` / Web 模式 / `delete_source_data` 全闭环 | 输入「达人商品」或「达人」在 `database` 与 `explore` 一致命中且无指针误绑；SSH 同本地端口 dev/prod 不串库；SQLite 别名不依赖绝对路径；相同词绑定不同表时产生可并存的边键，实际跨设备传输随同步阶段验收；`readOnlyLock` 下可编辑个人别名；问数命中个人别名时绝不外发别名且强制人工预览；删源无孤儿残留。 |
| **P1.5 · SQL 补全与结构亲和专项** | Rust `sqlparser` 异步提取（排除 `tableBrowse: true`）；`SqlEditor` 补全数组缓存 + `Compartment` + `compareCompletions` 同分微调；上下文感知补全与 `JOIN` / 列偏好排序；`RelationshipTargetPicker` 共现加权 | 复杂 CTE/别名/多语句 SQL 无误提取污染；CodeMirror 前缀排序红线 100% 守住；偏好刷新不重建 `EditorView`、不丢光标与 Undo 栈。 |
| **P2 · 按需手动 AI 批量别名草稿** | 仅在 P0/P1 复盘确认存在批量冷启动诉求后再启动：走 `table_understanding` 同款安全 Prepared Preview 管道，草稿默认不勾选、当场采纳写入 | 验证离线模式、数据源级 `OrganizationPolicy`、`ai.include_comments=false`、重定向阻断、指纹失配、恶意表注释 Prompt Injection 拦截与中途取消；无定时任务与待审角标。 |

## 6. 2026-12-04 实施验收

| 阶段 | 本地验收结果 |
| --- | --- |
| P0 | 1,200 表、14,400 列、500 条个人别名，预热后对照同一索引的普通搜索。300 组配对采样的个性化额外开销 p95 为 **0.680 ms**，总耗时 p95 为 **4.249 ms**。覆盖精确表名、别名、前缀、包含、字段、注释和无匹配。SQLite 测试覆盖 WAL、批次去重、持久化、容量淘汰、关闭与重置后的写入保护。 |
| P1 | 交互测试覆盖行内保存和撤销、切库时隔离上一库别名。存储测试覆盖 SSH 跳板机、库名大小写、SQLite 便携身份、一对多边并存、工作区隔离与删源清理。问数测试覆盖已启用自动发送时仍停在人工预览，并在发送前检查请求正文和当前问题字段。 |
| P1.5 | SQL 提取测试覆盖真实表及列、同语句 JOIN、CTE 遮蔽、派生表、歧义列、字面值和跨语句隔离。补全测试覆盖 FROM、JOIN、ORDER BY、限定别名、注释和 CodeMirror 光标及撤销栈的保留。 |

- 前端回归通过 1,543 项，Rust 相关包回归通过 374 项。TypeScript、ESLint、Stylelint、Clippy 和前端构建、桌面编译均通过。桌面回归将模拟服务的回环地址设为直连。
- 本节基准使用 macOS 上的 Node/Vitest 和合成模型。签名测试包的桌面验收见 §7。
- 个人别名目前保存在本机个人工作区。已验证同一词绑定不同表时两条边可并存，以及 SQLite 便携身份变化后的本机迁移。跨设备传输按 §2.3 留到开放同步时验收。
- P2 的启动条件仍是 P0/P1 复盘确认批量冷启动需求。

复跑性能验收使用 `NODAL_SEARCH_BENCH=1 pnpm --filter @nodalstudio/frontend test src/graph/schema-search.test.ts --reporter=verbose`。


## 7. 2026-12-04 macOS 隔离实机验收

测试包为 1.7.10 Debug ARM64，Bundle ID 为 `com.claycosmos.nodalstudio.search-acceptance`。在 macOS 27.3 的原生 Tauri 窗口和 WebKit 中操作。样本包括两份 SQLite 文件、一个仅监听回环的 MySQL 实例及其两个库、一个本机模型模拟器和一个合成代码目录。正式应用的数据不参与测试。

| 阶段 | 实机结果 |
| --- | --- |
| P0 | 顶栏键盘顺序实测为精确表名、前缀、包含。空查询显示常用表，键盘菜单移除单条后高亮更新。代码快开打开精确文件，重启后命令面板仍显示最近命令和原分组。分别打开 MySQL 的 `search_dev`、`search_prod`，缓存记录两库访问。SQLite 初始筛选列为 `id`，应用 `status` 筛选后，常用列在完整列列表上方。关闭 L1 后最近命令消失，重置后四个统计表共 0 行，个人别名仍有 4 条。 |
| P1 | 全局与连接只读锁开启时可保存、撤销别名。空结果独立选表可保存，中文前缀可召回。切换 SQLite 或 MySQL 数据源时，目标库不会显示来源库别名。旧快照绕过别名，回到最新模型后恢复。MySQL 跨库复制显示目标限定表名和生产环境提示，默认未勾选，复制 1 条后再次预览会跳过冲突。 |
| P1.5 | SQLite JOIN 从 SQL 编辑器真实执行并返回合成记录。L1 缓存只出现命中的表对、表和列，筛选字面值没有进入缓存。输入 `g.t` 时，WebKit 中补全列表提供 `total`，接受后得到 `g."total"`。 |

### 实机发现并修复

- **别名保存后高亮漂移。** 结果重排后按表身份保留选中项。复测从非首行保存后，高亮跟随该表，回车定位同一张表。
- **人工预览的可编辑文本与请求正文不一致。** 预览编辑框改为显示已脱敏的准备文本。最终包开启 Auto-send，提交含个人别名的问题后仍停在人工预览，回环服务的请求数保持不变。人工确认后服务收到脱敏正文，界面收到 SQL 草稿。重新绑定最终包的合成钥匙串条目后复测通过。
- **MySQL 跨库复制按来源库名匹配。** 预览与写入现在都将来源 MySQL 库名映射为目标库名，保留具体表名并以目标表身份生成别名键。实测从 `search_dev.kol_goods` 复制至 `search_prod.kol_goods`，重复复制被禁用。

改动相关前端测试 98 项通过、可选性能用例 1 项跳过。新增和相关 Rust 别名测试 2 项通过，TypeScript、改动文件 ESLint、Clippy 及签名校验通过。实机结果覆盖上述样本，未复测真实 SSH 跳板、跨设备同步或其他架构。§6 的 p95 数据来自 Node 基准。

本地压缩包为 `target/personalized-search-macos/Nodal Studio Search Test-arm64.zip`。应用使用 ad-hoc 签名，ZIP 完整性校验通过。SHA-256 为 `3edb359c718d4399ad328e7728db7a80eea5879790233e4bc8015c8c64a10051`。
