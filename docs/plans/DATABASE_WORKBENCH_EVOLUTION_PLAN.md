# NodalStudio 数据库工作台演进方案（Database Workbench Evolution）

**版本**：v2（r1 评审修订版）  
**更新日期**：2026-12-02  
**状态**：设计已定稿，待切分支按里程碑实施（评审记录与追踪见 [DATABASE_WORKBENCH_EVOLUTION_REVIEW.md](./DATABASE_WORKBENCH_EVOLUTION_REVIEW.md)）  
**目标分支**：`feat/db-workbench-evolution`  
**定位升级**：从“只读 Schema 查看器”演进为 **「默认安全、写前可见（Safe-Write by Default）」的现代数据库与工程工作台**。

---

## 0. 已拍板的核心架构决策

1. **顶栏与 Ontology 定位**：顶栏收敛为 **5 个正交一级模式**（模型 · 数据库 · 代码 · 终端 · 智能体，`⌘1`–`⌘5`）；**本体（Ontology）** 归入 **模型（Model）** 作为子视图，同时在 SQL 编辑器保留「使用已确认口径」快捷按钮与深链兼容。
2. **多 Tab 连接归属模型**：采用 **按连接隔离 Tab 栈（Per-Source Tab Stack）**——每个数据源独立记忆一组打开的 Tab，切换左侧连接时自动切换对应 Tab 栈，避免生产库（PROD）与开发/测试库 Tab 混排造成误操作。
3. **分阶段交付节奏**：将原 M1 拆分为 **M1a（安全基座）** 与 **M1b（导航与多 Tab 工作台）**，按 **M1a → M1b → M2 → M3 → M4** 推进（若生产 Event 运维需求更紧急，允许按 **M1a → M2 → M1b → M3 → M4** 提前交付 M2）。

---

## 1. 顶层信息架构重构（导航与多标签工作台）

### 1.1 顶栏收敛：6 模式 → 5 正交一级模式

将原先职责高度重叠的 **「数据库（Database）」** 与 **「查询（Query）」** 合并为统一的 **「数据库（Database）」多标签工作台**；将 **「本体（Ontology）」** 归位到 **「模型（Model）」** 模式中。

```mermaid
flowchart TB
  TopBar["顶栏 5 个一级模式 (⌘1–⌘5)"]
  TopBar --> Model["模型 (Model)\n架构认知与治理"]
  TopBar --> Database["数据库 (Database)\n合并原 Database + Query"]
  TopBar --> Code["代码 (Code)"]
  TopBar --> Terminal["终端 (Terminal)"]
  TopBar --> Agents["智能体 (Agents)"]

  Model --> ModelER["ER 关系图 / 结构体检"]
  Model --> ModelOntology["本体定义 (Ontology)"]
  Model --> ModelChanges["变更审查 & 快照 Diff"]

  Database --> LeftTree["统一左侧栏\n连接 + 环境标 + 已保存查询 + 对象树"]
  Database --> RightTabs["右侧多标签工作区 (按连接隔离 Tab 栈)"]
  RightTabs --> TabTable["表数据 Tab\n浏览 + 行级编辑"]
  RightTabs --> TabObject["对象设计器 Tab\nEvent 编辑器 / 视图 / 函数 / 触发器"]
  RightTabs --> TabSql["SQL 编辑器 Tab (支持多开)\n只读 / 受控读写模式"]
  RightTabs --> TabAi["AI 数据画布 Tab\n找表 / 查关系 / 起草 SQL"]
```

### 1.2 模式边界与迁移清单

| 维度 | 改造前 | 改造后 |
| --- | --- | --- |
| **顶栏导航** | 模型 · 数据库 · 查询 · 代码 · 终端 · 智能体（`⌘1`–`⌘6`） | **模型 · 数据库 · 代码 · 终端 · 智能体**（`⌘1`–`⌘5`） |
| **Ontology 入口** | 嵌套在 `Query` 的子 Tab 中 | 迁入 **模型（Model）** 顶部轻量切换：`ER 模型 \| 本体`（SQL 编辑器保留「使用已确认口径」快捷按钮与深链兼容） |
| **Database 左侧栏** | 点击表在当前页打开，点击新建/已保存查询强制跳转到 `Query` 模式 | 留在同一个「数据库」工作台内，**在右侧 Tab Bar 中打开或激活对应标签页** |
| **Query 编辑器** | 全局仅 1 个活动 SQL 编辑器 | 支持**多 SQL Tab 并行**（新建查询、已保存查询、项目 SQL、从表/Event/Agent 传入的 SQL 各自成 Tab，各自保留 `origin`） |
| **QuickQueryDock** | 为弥补 `Database` 不能写 SQL 而做的悬浮窗 | 合并后职责被多 SQL Tab 覆盖，在 M1b 末尾移除，减少交互与状态维护成本 |
| **跨模式联动** | `Agents` / `Code` / `GlobalSearch` 分别跳转 `database` 或 `query` | 全部统一路由到 `database` 并指定打开目标 Tab（`openTableTab` / `openObjectTab` / `openSqlTab` / `openAiCanvasTab`） |

### 1.3 状态管理、Tab 生命周期与平台契约

- **独立状态 Store**：[`App.tsx`](../../apps/frontend/src/App.tsx) 已达 2,477 行，参考 `TerminalWorkspace` 的 `terminal-store.ts` 模式，抽离独立的 **`database-workbench-store.ts`**（Zustand `createStore`）管理按 `sourceId` 隔离的 Tab 栈、激活项、脏标记与最近关闭栈，避免高频 Tab/编辑交互触发整个工作区重渲染。
- **Tab 生命周期契约**：
  - **Preview vs Pinned**：单击对象树中的表/对象复用当前 Preview Tab（斜体标题）；双击树节点、双击 Tab 标题、或开始编辑后自动 Pin 固定；新建 SQL Tab / 已保存查询 / 项目 SQL 默认直接 Pin。
  - **去重激活**：点击已打开的表、对象或已保存查询直接激活已有 Tab；新建空白 SQL Tab 总是新开。
  - **脏状态保护**：关闭含未保存 SQL 草稿、未提交表行改动、或未保存 Event 修改的 Tab 时弹确认框；支持右键菜单「关闭其他 / 关闭右侧」及 `⌘⇧T` 恢复最近关闭的 Tab。
  - **快捷键与原生菜单对齐**：同步更新 [`desktop_menu.rs`](../../apps/desktop/src-tauri/src/desktop_menu.rs) 与 [`command-shortcuts.ts`](../../apps/frontend/src/components/command-shortcuts.ts)——`⌘W` 关闭当前活动 Tab，`⌘T` 菜单文案泛化为 `"New Tab"`（Terminal 模式新开终端 Tab，Database 模式新开 SQL Tab），`⌘1`–`⌘5`、Command Palette 与中英文 i18n 一并同步。
- **旧草稿迁移与 `projectHandoff` 隔离**：
  - 首次加载时自动将旧单草稿 `nodalstudio.query-draft.v1:<sourceId>` 及 SQLite `workspace_records` 中的 `query_draft` 无缝迁移为该连接的第 1 个 SQL Tab，确保升级不丢未保存 SQL。
  - 每个 SQL Tab 独立保存 `origin`（`project` / `ontology` / `saved`）；从 `Code` 模式打开的 `projectHandoff` 标签页继续执行 `handoff.database()` 目标库校验，不允许被其他 Tab 串改。
- **双端平台与 Web Viewer 降级**：
  - 所有新增后端能力必须同步扩展 `NodalStudioPlatform`（`tauri-platform.ts` 与 `web-platform.ts`），严禁组件直接调 `invoke()`。
  - 同步更新 [`capabilities.ts`](../../apps/frontend/src/platform/capabilities.ts) 能力矩阵；Web Viewer 分享模式下的「数据库」工作台只保留结构与对象只读浏览，彻底隐藏读写模式切换、Event 编辑与表数据写入入口。

---

## 2. 安全基座：Safe-Write by Default（连接分级、统一后端守卫与审计）

### 2.1 连接环境分级与保护锁

面向生产库（如 `RDS Flow Prod`）日常运维，在 `DataSourceProfile`（[`crates/schema-model/src/lib.rs`](../../crates/schema-model/src/lib.rs)）中引入向后兼容的可选字段：

```rust
#[serde(default, skip_serializing_if = "Option::is_none")]
pub environment: Option<ConnectionEnvironment>, // "production" | "staging" | "development"
#[serde(default, skip_serializing_if = "std::ops::Not::not")]
pub read_only_lock: bool,
```

- **Server 连接父子继承与缓存一致性**：在 [`database_server.rs`](../../apps/desktop/src-tauri/src/database_server.rs) 中，从 Server 打开或更新子库时继承父 Server 的 `environment` 与 `read_only_lock`（子库未显式覆写时随父同步），并将这两个字段纳入打开子库的缓存复用判定条件，防止修改父 Server 为 PROD / 只读锁后子库继续命中旧缓存。
- **连接同步包边界**：[`PortableConnection`](../../apps/desktop/src-tauri/src/connection_sync.rs) 使用 `#[serde(deny_unknown_fields)]`；本期 `environment` 与 `read_only_lock` 作为**本机安全护栏配置**保存在本地 SQLite `data_sources`，不改变现有加密连接同步包格式（避免破坏跨版本导入兼容；后续如需要同步再统一升 `BUNDLE_VERSION`）。
- **视觉警示策略**：标记为 `production` 的连接在侧栏连接卡片、工作台顶栏、Tab 栏环境条和执行确认弹窗显示醒目红色 **PROD** 标识；开启 `readOnlyLock` 时显示锁图标并禁用全部写入入口。

### 2.2 统一后端写守卫（Backend Write Guard）

前端禁用只是交互提示，**Rust 后端必须成为唯一权威防线**。在桌面端抽离公共写前守卫，复用 [`schema_ddl.rs`](../../apps/desktop/src-tauri/src/schema_ddl.rs#L28-L36) 的连接指纹校验（`matches_target`: `source_id + database_type + host + port + database + username + profile_updated_at`）并叠加 `read_only_lock` 强校验：

- 任何写入命令若检测到 `profile.read_only_lock == true` 或连接指纹已变化，立即拒绝执行。
- 统一覆盖全部 **7 个写入入口**：
  1. `execute_write_sql`（M3 新增）
  2. `execute_mysql_event_ddl`（M2 新增）
  3. `save_network_table_changes`（M4 新增）
  4. `execute_network_ddl`（现有）
  5. `execute_sqlite_ddl`（现有）
  6. `save_sqlite_table`（现有）
  7. `create_server_database`（现有）

### 2.3 操作闭环、本地审计与隐私红线

所有写操作遵循 **「预览最终 SQL → 风险等级判定 → 用户显式确认 → 事务/受控执行 → 结果与本地审计」** 闭环，同时严格遵守 [`CLAUDE.md`](../../CLAUDE.md) 隐私不变量：

- **本地审计存储**（`LOCAL_SCHEMA_VERSION` 迁移新增纯本地 `write_audit_log` 表或扩展 `query_history`，**严禁**纳入 `sync-engine`、Cloud 发布、Git 导出或 AI 上下文）：
  - **读写 SQL**：记录 `source_id`、`mode`（`read`/`write`）、`risk_level`、`sql_text`（用户显式编写）、`rows_affected`、`duration_ms`、`status`、`executed_at`。
  - **MySQL Event DDL**：记录 `source_id`、`action`（`create`/`alter`/`set_status`/`drop`）、对象名、生成的 DDL、耗时与结果。
  - **表数据行级编辑**：**仅记录结构化摘要**（`schema.table`、增/改/删计数 `+N / ~M / -K`、`rows_affected`、耗时、状态），**绝不持久化包含真实业务行值的明文 SQL**（与现有 `table_browse` 跳过历史记录的原则一致）。
- 同步更新 [`CLAUDE.md`](../../CLAUDE.md) 与 [`docs/CAPABILITIES.md`](../CAPABILITIES.md) 中关于受控写模式的契约描述。

---

## 3. 核心能力设计（精准覆盖 3 大高频刚需）

### 模块 A：MySQL 事件（Event）完整管理（对标 Navicat 结构）

解决现有 [`ObjectDocument.tsx`](../../apps/frontend/src/components/ObjectDocument.tsx) 全只读、元数据被拼成注释、[`programs.rs`](../../crates/mysql-adapter/src/programs.rs#L21-L75) 缺少结构化字段以及属性页误显「触发器状态」的问题。

#### 1. 后端结构化采集与快照 Diff 兼容
- 在 `ProgramDefinition` 中新增向后兼容可选字段：
  ```rust
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub event_meta: Option<MySqlEventMetadata>,
  ```
- `MySqlEventMetadata` 包含：
  - `definer: String`
  - `status: "ENABLED" | "DISABLED" | "SLAVESIDE_DISABLED"`
  - `on_completion: "PRESERVE" | "NOT PRESERVE"`
  - `schedule_type: "ONE TIME" | "RECURRING"`
  - `execute_at: Option<String>`
  - `interval_value: Option<String>`（查询采用 `CAST(INTERVAL_VALUE AS CHAR)` 兼容各版本 MySQL/MariaDB）
  - `interval_field: Option<String>`（支持 MySQL 全量周期单位：`YEAR`, `QUARTER`, `MONTH`, `DAY`, `HOUR`, `MINUTE`, `WEEK`, `SECOND` 及复合单位）
  - `starts: Option<String>` / `ends: Option<String>`
  - `time_zone: String`
  - `comment: String`
  - **`body: Option<String>`**（严守 `ProgramDefinition` 契约：权限不足时 `EVENT_DEFINITION` 为 `NULL` 必须保留 `None`，绝不转为 `""`）
- `mysql-adapter/src/programs.rs` 从 `information_schema.EVENTS` 补充查询 `EVENT_TYPE`、`EVENT_COMMENT`，并保留原有 `definition` 兼容字段。
- **避免升级虚假 Diff**：在 [`crates/schema-diff/src/lib.rs`](../../crates/schema-diff/src/lib.rs) 的 `diff_programs` 中，当同一 Event 的 `before.event_meta.is_none()` 且 `after.event_meta.is_some()` 时，按公共字段（`definition`、`owner`、`enabled`）做归一化比对，避免升级后首次刷新把所有未变更的旧 Event 误报为 `AlterProgram`。

#### 2. 事件设计器 UI（4 核心 Tab + 依赖对象）
1. **顶部状态与权限提示条**：
   - 查询并展示当前实例 `@@GLOBAL.event_scheduler` 状态；当为 `OFF` 或 `DISABLED` 时显示醒目警示（提示即便启用事件也不会自动调度）。
   - 当 `body` 为 `None`（当前账号无权限读取事件正文）时，明确提示原因，禁用正文保存，仅保留只读查看与单独启停（`ENABLE` / `DISABLE`）。
2. **定义（Definition）**：
   - 可编辑 CodeMirror MySQL SQL 编辑器（语法高亮、查找、换行、格式化），原生支持含 `BEGIN ... END` 的复合语句体。
   - 底部结构化配置栏：
     - `定义者（Definer）`：支持留空 / 选择 **`CURRENT_USER`（默认不生成 `DEFINER` 子句）**，规避云 RDS 账号无 `SUPER`/`SET_USER_ID` 权限报错 `1227`；编辑他人创建的事件时给出友好提示与一键切 `CURRENT_USER` 选项。
     - `状态（Status）` 下拉：`ENABLE` / `DISABLE` / `DISABLE ON SLAVE`。
     - `完成时（On Completion）` 下拉：`PRESERVE` / `NOT PRESERVE`。
3. **调度（Schedule）**：
   - 单选 **定时一次（AT）**：日期时间输入 + 可选 `+ INTERVAL <N> <UNIT>` 偏移。
   - 单选 **周期重复（EVERY）**：`<数值>` + `<单位下拉>`；开关控制 `STARTS` 与 `ENDS`（及可选 Interval 偏移）。
   - 展示并锁定/可选当前事件 `TIME_ZONE`（编辑已有事件时默认保持原事件时区，避免偏移）。
4. **属性与备注（Properties & Comment）**：
   - 备注（`COMMENT`）可编辑文本框 + 只读元信息（完整名称——一期编辑态名称只读，暂不做 `RENAME TO`、数据库、语言、事件状态）。
   - **完整修复文案 bug**：修正 [`zh-CN.ts`](../../apps/frontend/src/i18n/messages/zh-CN.ts#L257) / [`en.ts`](../../apps/frontend/src/i18n/messages/en.ts#L255) 中 `objects.enabled` 误显示「触发器状态」的问题（按对象类型区分），并在 [`ObjectDocument.tsx`](../../apps/frontend/src/components/ObjectDocument.tsx#L93) 补全 MySQL Event 状态枚举 `ENABLED` / `DISABLED` / `SLAVESIDE_DISABLED` 的双语映射。
5. **SQL 预览（SQL Preview）**：
   - 确定性渲染将要执行的会话时区对齐语句（如 `SET SESSION time_zone = '+08:00';`）与完整 `CREATE EVENT` / `ALTER EVENT` 语句（含反引号与字面量安全转义）；支持复制或发送到新 SQL Tab。
6. **依赖对象（Dependencies）**：保留现有依赖跳转视图。

#### 3. 快捷操作与后端执行（避开 Prepared Statement 1295 & 时区漂移）
- **对象树入口**（[`SchemaTree.tsx`](../../apps/frontend/src/components/SchemaTree.tsx)）：
  - 「事件」分组行显示 `event_scheduler` 状态指示 + `+ 新建事件` 按钮。
  - 每个事件行展示状态小圆点（启用=绿 / 停用=灰），右键/更多菜单提供：`打开设计器`、`立即启用 (ENABLE)`、`立即停用 (DISABLE)`、`复制 DDL`、`删除事件 (DROP EVENT)`。
- **后端命令（`execute_mysql_event_ddl`）**：
  - 走统一后端写守卫（`read_only_lock` + `matches_target` + `snapshot_capture_gate` 单飞锁 + 超时保护）。
  - 仅接受结构化 `MySqlEventSpec`（`create` / `alter` / `set_status` / `drop`），由 Rust 后端校验目标库归属并确定性生成单条 DDL。
  - **协议安全**：MySQL 禁止对 `CREATE/ALTER/DROP EVENT` 使用 Prepared Statement（返回 `1295 ER_UNSUPPORTED_PS`），因此后端必须在独占连接上使用**非 Prepared 文本协议（`sqlx::raw_sql`）**发送单条语句。
  - **时区防漂移**：执行 `create` / `alter` 前，在同一独占连接上先执行经校验的 `SET SESSION time_zone = '<event_time_zone>'`；执行完成后直接 `detach()` 销毁连接不归还连接池，确保不污染其他查询会话。
  - 执行成功后自动刷新快照并返回 `DdlReceipt`。

---

### 模块 B：受控 SQL 执行引擎（支持 DML / 扩展 DDL / 管理语句）

打破 [`guard.rs`](../../crates/query-engine/src/guard.rs) 与 [`schema_ddl.rs`](../../crates/query-engine/src/schema_ddl.rs) 仅限 `SELECT` 和部分 `TABLE/INDEX DDL` 的限制，同时适配多 Tab 并发场景。

#### 1. 并发模型拆分（解除多 Tab 阻塞）
- 当前 [`commands/query.rs`](../../apps/desktop/src-tauri/src/commands/query.rs#L74-L86) 的 `active_queries` 对同一 `source_id` 强制单并发，会导致慢查询卡死表数据翻页与其他 SQL Tab。
- 改造为：
  - **只读与表浏览**：每 `source_id` 允许有界并发（如最多 4 个并发查询），每个 `query_id` 独立跟踪与取消；
  - **写操作（读写 SQL / DDL / 行编辑）**：按 `source_id` 走独占写锁（并与 `snapshot_capture_gate` 协调），避免并发写冲突。

#### 2. SQL 编辑器显式模式切换
- 每个 SQL Tab 工具栏提供清晰的执行模式开关：
  - **只读模式（默认）**：走 `READ ONLY` 事务路径，保持严格白名单（在现有 `SELECT / WITH` 基础上，谨慎放行无副作用诊断语句：`SHOW`、`DESCRIBE`、`EXPLAIN`（排除带写语义的 `EXPLAIN ANALYZE`））。
  - **读写模式（Write）**：允许执行 DML、扩展 DDL 及诊断/管理语句；若连接开启 `readOnlyLock` 则前后端双重禁止并给出明确提示。

#### 3. Fail-Closed 风险分级与安全护栏（Rust 后端权威校验）
M3 启动前先补齐 `sqlparser 0.62.0` 的语法覆盖矩阵测试。后端按 **Fail-Closed（默认偏严）** 原则统一分级：

| 风险级别 | 覆盖语句类型 | 交互与保护策略 |
| --- | --- | --- |
| **安全只读（Safe）** | AST 明确识别的 `SELECT`, `WITH ... SELECT`, `SHOW`, `DESCRIBE`, 非写 `EXPLAIN` | 直接执行，返回结果网格 |
| **中危变更（Medium）** | AST 明确识别的带 `WHERE` 的 `UPDATE`/`DELETE`、`INSERT`、`REPLACE`、`CREATE`/`ALTER`（表/索引/视图/事件/触发器/函数/存储过程）、`CALL` | 弹出简洁确认框（显示连接名、环境徽章、SQL 预览、事务语义说明）后执行 |
| **高危变更（High）** | **无 `WHERE` 的 `UPDATE`/`DELETE`**、`DROP *`、`TRUNCATE`、跨库写操作、以及 **所有 `sqlparser` 无法完全解析的语句** | **强警示确认框**（生产库要求输入库名或对象名确认），绝不静默降级为安全只读 |

#### 4. 执行体验与批处理事务语义
- **结果回显**：DML/DDL 清晰展示 **受影响行数（`rowsAffected`）**、执行耗时、服务器 Notice/Warning；PostgreSQL 带 `RETURNING` 的 DML 直接展示返回行网格。
- **多语句与批处理（诚实事务语义）**：
  - 支持框选执行（`⌘Enter` / `⌘R`）、光标所在语句执行（`⇧⌘R`）以及批量脚本顺序执行；
  - 服务端按方言词法拆句并逐句定级，整批确认框取最高风险级别；
  - **纯 DML 批量脚本**：支持单事务包裹，可选「遇错全量回滚」；
  - **含 DDL 的 MySQL 脚本**：MySQL DDL 会隐式提交（Implicit Commit），UI 显式禁用“遇错全量回滚”并提示「出错时仅中止后续语句，已执行的 MySQL DDL 无法自动回滚」（PostgreSQL 事务内 DDL 保持可回滚说明）。
- **DDL 后自动刷新快照**：检测到执行成功的语句包含 DDL 时，后台静默触发快照刷新，对象树与 ER 模型即时同步。

---

### 模块 C：MySQL / PostgreSQL 表数据行级编辑

复用并泛化已在 SQLite 验证成熟的 [`SqliteTableWorkspace.tsx`](../../apps/frontend/src/components/SqliteTableWorkspace.tsx) 交互范式，并针对网络库有损读源与类型差异做完整防护。

#### 1. 可编辑判定与排除范围
- **允许编辑**：存在**主键（Primary Key）**或**全部列均为 `NOT NULL` 的唯一键**的普通表，且当前行所有键列值均未截断、非 `Binary`。
- **保持只读并清晰提示原因**：无主键/无非空唯一键表、视图、外部表（`tableKind === "foreign"`）、PostgreSQL 继承表（`includesInheritedRows`）、以及开启了 `readOnlyLock` 的连接。
- **不可原地编辑列**：`generated` 生成列、`Binary/BLOB/BYTEA/GEOMETRY` 二进制列以及被 64 KiB 上限截断（`truncated: true`）的单元格禁止网格原地覆盖；对大文本/JSON 列提供「按主键单独加载未截断完整值（受 `MAX_CELL_BYTES` 等有界限制）」后再在右侧抽屉编辑，彻底杜绝静默截断生产数据。

#### 2. 方言感知空安全乐观锁与并发防护
- **空安全原值比较**：生成 `UPDATE` / `DELETE` 时，`WHERE` 条件匹配主键 + 被修改列原值，**严禁对可空原值使用普通 `=`**：
  - MySQL 使用空安全相等 **`<=>`**；
  - PostgreSQL 使用 **`IS NOT DISTINCT FROM`**；
  - PostgreSQL `json`（无 `=` 运算符）使用 **`col::text IS NOT DISTINCT FROM $n`**；
  - `FLOAT` / `DOUBLE` / `REAL` 等非精确浮点列按原值文本策略谨慎比对，避免二进制舍入引发虚假冲突。
- **实时结构校验与逐条断言**：提交事务内先校验目标表主键与涉及列与当前实时表结构一致（防止快照陈旧），单批限制沿用 **`CHANGE_LIMIT = 100`**；逐条断言 `rows_affected == 1`，若不等于 1 则**立即回滚整批事务**并提示刷新。

#### 3. 前端编辑工作流与后端统一接口
- **前端**：在 `TableDataPreview` 升级为统一表格工作区，复用 `TableDataSplit` 抽屉编辑（支持设 `NULL`、空字符串、恢复原值、大文本/JSON 展开编辑）、`+ 新增行`、`标记删除行`、`批量撤销`、变更行色标高亮与待提交计数。点击 **「预览 SQL 并保存」** 弹窗展示与绑定逻辑同源的可读 SQL 预览及变更统计（+N / ~M / -K）。
- **后端（新增 `crates/query-engine/src/table_mutations.rs` + Tauri 命令 `save_network_table_changes`）**：
  - 经过统一后端写守卫（`read_only_lock` + `matches_target`）；
  - 接收结构化 `TableRowChange`（`insert` / `update` / `delete`）及列元信息，按 MySQL / PostgreSQL 方言参数化绑定执行（正确处理整型、浮点、DECIMAL 精确文本、布尔、时间戳、JSON/JSONB、NULL），并写入结构化脱敏本地审计摘要。

---

## 4. 分阶段实施路线与验证计划

按 **5 个可独立合入、低回归风险的里程碑** 推进：

| Milestone | 核心交付 | 验收标准 |
| --- | --- | --- |
| **M1a：安全基座与统一后端守卫** | ① `DataSourceProfile` 增加 `environment` / `read_only_lock` 及连接表单编辑；② `database_server.rs` 父子继承与缓存失效；③ 抽离统一后端写守卫覆盖现有写入口；④ 侧栏/顶栏 PROD 警示与只读锁 UI；⑤ 落地本地审计表（`LOCAL_SCHEMA_VERSION` 迁移）。 | 标记 PROD 的连接全程醒目警示；开启只读锁后前后端彻底阻断现有所有写命令；改父 Server 配置子库即时生效；现有全部单测零回归。 |
| **M1b：工作台合并与多标签架构** | ① 顶栏收敛为 5 模式（`⌘1`–`⌘5`），`Ontology` 迁入「模型」；② 抽离 `database-workbench-store.ts` 实现按连接隔离的多 Tab 容器（Preview/Pin/脏拦截/快捷键/原生菜单）；③ 旧 `query_draft` 无缝迁移与 `projectHandoff` 隔离；④ 统一全站深链并移除 `QuickQueryDock`；⑤ 更新 `web-platform.ts` 与 `capabilities.ts`。 | 同一工作台可并行打开表 + 对象 + 多 SQL Tab + AI 画布且切换连接互不串库；旧 SQL 草稿零丢失；Web Viewer 降级编译与展示正常。 |
| **M2：MySQL Event 完整管理** | ① `schema-model`（`body: Option<String>`）与 `mysql-adapter` 采集 Event 元数据 + `schema-diff` 升级兼容；② 新增 `execute_mysql_event_ddl`（非 prepared 文本协议 + `SET SESSION time_zone` 防漂移 + 独占连接销毁）；③ 4-Tab 事件设计器 + `event_scheduler` 警示 + RDS `CURRENT_USER` 友好处理 + 树快捷启停；④ 修复「触发器状态」文案与 Event 状态双语映射。 | Docker/真实 MySQL 上完整验证 Event 查看、新建、编辑定时/正文、启停、删除；验证无 1295 报错、不漂移时区、老快照刷新无虚假 Diff、`body=NULL` 禁保存。 |
| **M3：受控读写 SQL 执行** | ① 拆分 `active_queries` 并发模型（多只读并发 + 写独占）；② `sqlparser 0.62` 覆盖测试与 Fail-Closed AST 风险分级；③ SQL Tab 只读/读写切换、确认弹窗（高危无 `WHERE` 强确认）、MySQL DDL 隐式提交提示；④ 返回 `rowsAffected` / `RETURNING` / DDL 自动刷新快照与本地审计。 | 慢查询不阻塞表翻页和其他只读 Tab；读写模式可执行 DML/扩展 DDL/`SHOW`/`EXPLAIN`；无 `WHERE` 的 `DELETE` 与无法解析语句触发高危强确认；只读锁完全阻断写入。 |
| **M4：MySQL / PG 表数据行级编辑** | ① 统一网络表行编辑草稿模型与 UI（复用 `TableDataSplit`，保护截断/`Binary`/`generated` 列与大文本单行完整读取）；② 新增 `save_network_table_changes` 参数化单事务提交、空安全乐观锁（`<=>` / `IS NOT DISTINCT FROM` / PG `json::text`）、实时结构校验与 `rows_affected == 1` 回滚；③ SQL 预览确认与脱敏本地审计。 | 有主键 MySQL/PG 表支持增删改并单事务提交；无主键/视图/外部表/PG 继承表保持只读提示；`NULL` 与 `json` 列编辑正常；并发冲突整批回滚且不记录明文行数据进审计。 |

### 验证门禁（对齐 CI 要求）

- **Rust 端**：
  ```bash
  cargo fmt --check
  cargo clippy --workspace --all-targets -- -D warnings
  cargo clippy -p nodalstudio-desktop --all-targets --features mac-app-store -- -D warnings
  cargo clippy -p nodalstudio-desktop --all-targets --features updater-smoke-test -- -D warnings
  cargo test --workspace
  ```
- **前端与 Web Viewer**：
  ```bash
  pnpm typecheck
  pnpm lint
  pnpm --filter @nodalstudio/frontend test
  pnpm build:web
  ```
- **实库集成测试（Docker MySQL & PostgreSQL）**：
  - 使用 `infrastructure/docker-compose.mysql.yml` 与 `infrastructure/docker-compose.test.yml` 覆盖：Event CRUD（验证非 prepared 协议与 `TIME_ZONE` 保持）、升级快照 Diff 兼容性、受控读写 SQL 风险拦截、表行编辑的 `NULL`/`JSON`/并发冲突回滚。
- **桌面端实机验收**：启动 `pnpm dev:desktop`，连接本地/测试 MySQL 与 PostgreSQL 实例逐项验收 M1a–M4。
