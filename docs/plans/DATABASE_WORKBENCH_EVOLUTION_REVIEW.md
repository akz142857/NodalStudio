# NodalStudio 数据库工作台演进方案：技术评审记录

**日期**：2026-12-02  
**评审对象**：[DATABASE_WORKBENCH_EVOLUTION_PLAN.md](./DATABASE_WORKBENCH_EVOLUTION_PLAN.md)  
**轮次**：r0（初版方案）→ r1（代码库对照评审与方案修订）  
**评审视角**：架构一致性与兼容性、数据库协议与数据完整性、安全与隐私边界、前端交互与交付节奏。  
**当前状态**：全部 **12 项评审发现（P0 × 4、P1 × 5、P2 × 3）均已修订入方案 v2**；所有项当前状态为「设计已处理，工程待验证」。

---

## 1. 结论与闭环追踪摘要

| ID | 级别 | 模块 | 核心问题摘要 | r1 修订处理与落点 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **R01** | **P0** | M2 / 数据模型 | `ProgramDefinition.event_meta` 会改变快照指纹并引发全量虚假 Schema Diff；且 `body: String` 在无权限（`EVENT_DEFINITION IS NULL`）时会清空生产事件体 | 方案 §3A.1：`body` 改为 `Option<String>`，为 `None` 时禁用正文保存；`diff_programs` 对 `None -> Some` 做归一化兼容比对 | 设计已处理，工程待验证 |
| **R02** | **P0** | M2 / MySQL 协议 | `CREATE/ALTER/DROP EVENT` 不能走 MySQL Prepared Statement（报错 `1295 ER_UNSUPPORTED_PS`）；且 `ALTER EVENT` 若不显式对齐 `@@session.time_zone` 会静默漂移生产调度时区 | 方案 §3A.3：`execute_mysql_event_ddl` 改用结构化生成 + 非 prepared `sqlx::raw_sql`，执行前在独占连接 `SET SESSION time_zone` 并在结束后 `detach()` 销毁 | 设计已处理，工程待验证 |
| **R03** | **P0** | M1 + M3 / 安全与并发 | `active_queries` 按 `source_id` 单飞锁会阻塞多 Tab 并发；`sqlparser 0.62` 对 MySQL 复合 DDL/管理语句有解析盲区；`readOnlyLock` + `matches_target` + Server 子库继承需下沉为统一后端写守卫 | 方案 §2.1–2.2、§3B.1、§3B.3：拆分只读有界并发与写独占锁；确立 Fail-Closed（不可解析语句强归高危）；统一后端写守卫覆盖全部 7 个写入口并补全 `database_server.rs` 继承与缓存失效 | 设计已处理，工程待验证 |
| **R04** | **P0** | M4 / 数据完整性 | 直接基于有损的 `QueryCell`（64 KiB 截断 / Binary 丢内容 / `f64` 浮点）编辑和做 `WHERE col = old` 乐观锁会导致数据静默截断、NULL 比较恒假或 PG `json` 运算符报错 | 方案 §3C.1–3C.2：禁止原地覆写 `truncated`/`Binary`/`generated` 列并按主键加载完整单行值；改用空安全比较（`<=>` / `IS NOT DISTINCT FROM` / PG `json::text`）+ 实时结构校验 + 100 行上限 | 设计已处理，工程待验证 |
| **R05** | **P1** | M1 / 状态与同步 | `App.tsx` 已达 2,477 行需抽离独立 Store；缺「Tab 按连接隔离 vs 跨连接共存」定义；旧单草稿迁移及 `PortableConnection`（`deny_unknown_fields`）同步兼容性未定义 | 方案 §0、§1.3、§2.1：抽离 `database-workbench-store.ts`；拍板按连接隔离 Tab 栈；补齐旧 `query_draft` 自动迁移；明确新安全字段仅本地保存不改 `PortableConnection` | 设计已处理，工程待验证 |
| **R06** | **P1** | M1 / 交互与平台 | 缺 Tab 生命周期契约（Preview/Pin/脏状态关闭拦截）、原生菜单 `Cmd+T`/`Cmd+W` 适配、`projectHandoff` 多 Tab 隔离、以及 `web-platform.ts` 与 `capabilities.ts` 降级边界 | 方案 §1.3：补全 Preview/Pin/去重/脏关闭拦截契约、泛化 `Cmd+T` 为 `"New Tab"`、每 Tab 独立 `origin`、明确扩展 `NodalStudioPlatform` 与 Web Viewer 只读降级 | 设计已处理，工程待验证 |
| **R07** | **P1** | M2 / MySQL Event 运维 | 缺 `@@GLOBAL.event_scheduler` 状态提示、RDS 无 `SUPER/SET_USER_ID` 时 `DEFINER` 报错处理、以及事件状态本地化映射（现有 `ObjectDocument.tsx` 仅映射 PG 触发器状态） | 方案 §3A.1–3A.2：展示 `event_scheduler` 警示；支持默认 `CURRENT_USER`；明确一期编辑态名称只读；补齐 `ENABLED/DISABLED/SLAVESIDE_DISABLED` 双语映射与 `CAST(INTERVAL_VALUE AS CHAR)` | 设计已处理，工程待验证 |
| **R08** | **P1** | M3 / 批处理事务 | MySQL DDL 会隐式提交（Implicit Commit），批量脚本“遇错回滚”无法回滚已执行 DDL；方案需诚实约束批处理事务语义 | 方案 §3B.4：区分纯 DML 批量回滚与含 DDL MySQL 脚本（禁用全量回滚并显式提示隐式提交语义） | 设计已处理，工程待验证 |
| **R09** | **P1** | 全局 / 审计与隐私 | 第 2 节承诺了「审计记录」闭环但 M1–M4 未落地；行编辑 SQL 含明文业务数据，严禁持久化进同步存储或暴露给 AI / Cloud / Git | 方案 §2.3：落地纯本地审计表（`LOCAL_SCHEMA_VERSION` 迁移），严禁同步/导出/AI 上下文；行编辑只记结构化脱敏摘要，不存明文行值 SQL；同步更新 `CLAUDE.md` 与 `CAPABILITIES.md` | 设计已处理，工程待验证 |
| **R10** | **P2** | 排期节奏 | M1 范围偏重，建议拆分为 **M1a（安全基座）** 与 **M1b（导航与多 Tab 工作台）** 降低回归面 | 方案 §0、§4：正式拆分为 M1a → M1b → M2 → M3 → M4 五阶段里程碑 | 设计已处理，工程待验证 |
| **R11** | **P2** | 验证计划 | 补齐 CI 必需检查项（`cargo fmt`、MAS / updater feature clippy、`pnpm build:web` 及真实 Docker MySQL/PG 集成测试）；修正包过滤名 `@nodalstudio/frontend` | 方案 §4：补全完整 CI 门禁命令与 Docker 实库集成验收场景 | 设计已处理，工程待验证 |
| **R12** | **P2** | 待确认项建议 | 对方案 §5 的 2 个待确认问题给出明确推荐结论 | 方案 §0：拍板 Ontology 归入「模型（Model）」、按 M1a → M1b → M2 → M3 → M4 执行（保留 M2 视紧迫度前置于 M1b 的弹性） | 设计已处理，工程待验证 |

---

## 2. P0 发现详述（已修订入方案 v2）

### R01 · `ProgramDefinition.event_meta` 的快照指纹污染与 `NULL` 事件体清空风险

- **代码证据**：
  - `crates/schema-model/src/lib.rs:212-234`：`DatabaseSnapshot::canonicalize()` 将 `schemas`（含 `programs: Vec<ProgramDefinition>`）完整序列化后计算 SHA-256 指纹。
  - `crates/schema-diff/src/lib.rs:165-180`：`diff_programs` 直接按 `*old == *value` 比较 `ProgramDefinition`。
  - `crates/schema-model/src/lib.rs:592`：`ProgramDefinition` 显式约束 `"NULL definition means unavailable, never empty SQL"`；`crates/mysql-adapter/src/programs.rs:52` 也正是以 `Option<String>` 读取 `EVENT_DEFINITION`。
- **风险分析**：
  1. **升级虚假 Diff**：老快照里的 Event 均无 `event_meta`（`None`）。升级后首次刷新任意含 Event 的 MySQL 库，即使库结构零变化，也会因 `event_meta: Some(...)` 产生全新指纹，并把所有 Event 报成 `AlterProgram (Medium)`，污染变更历史与审查视图。
  2. **无权限覆盖清空事故**：当连接账号不是 Event 的 Definer 且缺少 `EVENT`/高权限时，MySQL `information_schema.EVENTS.EVENT_DEFINITION` 返回 `NULL`。若 `MySqlEventMetadata.body` 定义为非可选 `String` 并兜底为空串 `""`，用户在设计器里仅调整时间或状态并保存，就会破坏生产事件逻辑。
- **修订结论**：已修订方案 §3A.1——`body` 改为 `Option<String>`（`None` 时禁用正文保存），并在 `diff_programs` 增加 `None -> Some` 归一化兼容比对。

---

### R02 · MySQL Event 执行的两大协议/运行时致命坑（Error 1295 与 Time Zone 漂移）

- **代码证据**：
  - `crates/query-engine/src/schema_ddl.rs:201-205`：现有 `execute_mysql_ddl` 使用 `sqlx::query(AssertSqlSafe(sql)).execute(&mut *conn)`，在 `sqlx` MySQL 驱动中默认走**二进制 Prepared Statement 协议**。
  - `crates/mysql-adapter/src/programs.rs:26-29`：采集了 `EXECUTE_AT`、`STARTS`、`ENDS`、`TIME_ZONE`。
- **风险分析**：
  1. **Prepared Statement 协议直接报错（Error 1295）**：MySQL 服务端禁止 `CREATE EVENT`、`ALTER EVENT`、`DROP EVENT` 在 Prepared Statement 协议下执行，直接返回 `1295 (ER_UNSUPPORTED_PS)`。
  2. **静默时区漂移事故**：MySQL Event 继承执行 `CREATE/ALTER EVENT` 时的**会话 `@@session.time_zone`**。如果原事件在 `+08:00` 下创建而连接会话默认 `UTC`，直接执行 `ALTER EVENT` 会静默篡改事件时区导致生产定时偏移。
- **修订结论**：已修订方案 §3A.3——`execute_mysql_event_ddl` 由后端从结构化 `MySqlEventSpec` 生成单条 DDL，走非 Prepared 文本协议 `sqlx::raw_sql`，执行前先 `SET SESSION time_zone = '<event_time_zone>'` 并在执行完毕后 `detach()` 销毁连接。

---

### R03 · 并发槽位阻塞、AST 解析盲区与后端统一安全守卫

- **代码证据**：
  - `apps/desktop/src-tauri/src/commands/query.rs:74-86`：`state.active_queries` 对同一 `source_id` 强制单并发，且 `execute_table_preview_query` 与 `execute_readonly_query` 共享同一把锁。
  - `apps/desktop/src-tauri/src/schema_ddl.rs:28-36`：`matches_target` 连接指纹校验目前仅用于 `execute_network_ddl`。
  - `apps/desktop/src-tauri/src/database_server.rs:360-405`：从 Server 连接打开子库时缓存复用判断未包含新安全字段。
  - `Cargo.toml:38`：当前依赖 `sqlparser = "0.62.0"`。
- **风险分析**：
  1. 多 Tab 工作台下，慢查询会直接阻塞表数据翻页与其他 SQL Tab。
  2. `sqlparser 0.62` 对 MySQL 复合 `BEGIN...END` / 部分管理语句存在解析盲区，若处理不当会导致合法语句被误拒或高危拦截被绕过。
  3. `readOnlyLock` 与 `matches_target` 必须成为所有写命令的统一后端防线，且父 Server 配置变更须同步失效子库缓存。
- **修订结论**：已修订方案 §2.1–2.2、§3B.1、§3B.3——拆分有界只读并发与写独占锁；明确 Fail-Closed 风险分级（不可解析语句强归 High）；抽出统一后端写守卫覆盖全部 7 个写入口并补全 `database_server.rs` 继承与缓存条件。

---

### R04 · 网络表行编辑的有损读源、截断覆盖与类型乐观锁陷阱

- **代码证据**：
  - `crates/query-engine/src/mysql_value.rs:29-68` 与 `crates/query-engine/src/value.rs:37-75`：`QueryCell` 对超过 64 KiB 文本/JSON 做截断（`truncated: true`）、丢弃二进制内容、并将浮点转为 `f64`。
  - `apps/frontend/src/components/TableDataPreview.tsx:68,184`：已排除 `tableKind === "foreign"` 及 PG `includesInheritedRows`。
- **风险分析**：
  1. 直接编辑截断单元格会静默截断生产数据。
  2. `WHERE col = old_val` 在原值为 `NULL` 时恒为 `UNKNOWN`，PG `json` 类型无 `=` 运算符，浮点列易误报并发冲突。
- **修订结论**：已修订方案 §3C.1–3C.2——禁止原地覆写 `truncated`/`Binary`/`generated` 列，大文本按主键单独读取完整值；乐观锁改用空安全比较（MySQL `<=>` / PG `IS NOT DISTINCT FROM` / PG `json::text`），并增加事务内实时结构校验与 `CHANGE_LIMIT = 100`。

---

## 3. P1 / P2 修订要点说明

- **R05（状态与同步）**：抽离 `database-workbench-store.ts`，拍板按连接隔离 Tab 栈，补充旧 `query_draft` 无缝迁移，明确 `environment` / `read_only_lock` 仅本地保存不改动带 `deny_unknown_fields` 的 `PortableConnection`（方案 §0、§1.3、§2.1）。
- **R06（交互与平台契约）**：补齐 Preview/Pin/去重/脏拦截生命周期、泛化 `Cmd+T` 为 `"New Tab"`、每 SQL Tab 独立 `origin`（保护 `projectHandoff`），并明确双端 `NodalStudioPlatform` 与 Web Viewer 只读降级（方案 §1.3）。
- **R07（MySQL Event 运维）**：增加 `@@GLOBAL.event_scheduler` 状态警示、RDS `CURRENT_USER` 默认支持、编辑态名称只读声明、`CAST(INTERVAL_VALUE AS CHAR)` 兼容查询及双语状态映射（方案 §3A.1–3A.2）。
- **R08（批处理事务）**：诚实区分纯 DML 单事务回滚与含 DDL MySQL 脚本的隐式提交行为（方案 §3B.4）。
- **R09（审计与隐私）**：明确本地审计存储及行编辑脱敏摘要原则，严守 `CLAUDE.md` 不泄露应用行数据给 AI/Cloud/Git 的红线（方案 §2.3）。
- **R10–R12（节奏、门禁与决策）**：拆分为 M1a / M1b / M2 / M3 / M4，补齐全部 CI 验证门禁与 Docker 实库集成测试，明确 2 项待确认项定稿结论（方案 §0、§4）。

---

## 4. 核对的代码证据清单

- `crates/schema-model/src/lib.rs`：`DataSourceProfile`（L96–117）、`DatabaseSnapshot::canonicalize`（L212–234）、`ProgramDefinition`（L592–604）
- `crates/schema-diff/src/lib.rs`：`diff_programs`（L148–193）
- `crates/mysql-adapter/src/programs.rs`：`load_events`（L21–75）
- `crates/query-engine/src/schema_ddl.rs`：`validate` / `execute_mysql_ddl`（L74–220）
- `crates/query-engine/src/guard.rs`：`validate_read_only_postgres` / `validate_read_only_mysql`（L16–150）
- `crates/query-engine/src/mysql_value.rs`、`crates/query-engine/src/value.rs`：`QueryCell` 截断、二进制与浮点编码
- `apps/desktop/src-tauri/src/commands/query.rs`：`active_queries` 单源互斥锁（L74–86）、`table_browse` 不入历史（L143–146）
- `apps/desktop/src-tauri/src/schema_ddl.rs`：`matches_target`（L28–36）
- `apps/desktop/src-tauri/src/database_server.rs`：Server 子库继承与缓存复用判断（L360–405）
- `apps/desktop/src-tauri/src/connection_sync.rs`：`PortableConnection` 的 `deny_unknown_fields`（L88–99）
- `apps/desktop/src-tauri/src/desktop_menu.rs`：`Cmd+T` / `Cmd+W` 原生菜单路由（L38–83）
- `apps/frontend/src/App.tsx`、[`query-state.ts`](../../apps/frontend/src/components/query/query-state.ts)、[`ObjectDocument.tsx`](../../apps/frontend/src/components/ObjectDocument.tsx)、[`TableDataPreview.tsx`](../../apps/frontend/src/components/TableDataPreview.tsx)、[`capabilities.ts`](../../apps/frontend/src/platform/capabilities.ts)
- `apps/frontend/src/i18n/messages/zh-CN.ts:257` & `en.ts:255`：`objects.enabled` 误标「触发器状态」
