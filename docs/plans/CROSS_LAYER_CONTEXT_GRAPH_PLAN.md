# NodalStudio 跨层上下文图谱与 MCP 演进方案（近 / 中 / 远期）

**状态**　Phase 1（`feat/cross-layer-context-graph-p1`）、Phase 2（`feat/cross-layer-context-graph-p2`）与 Phase 3（`feat/cross-layer-context-graph-p3`）均已完成实现与多角色安全/代码评审验收  
**灵感来源**　参考 [cloudspannerecosystem/spannercg](https://github.com/cloudspannerecosystem/spannercg) 的代码图谱 MCP 与 Blast Radius 思路，结合 NodalStudio 本地优先与多模式协作架构做本土化演进  
**关联文档**
- [FIVE_MODE_PRODUCT_REVIEW_2026-12-13.md](../../FIVE_MODE_PRODUCT_REVIEW_2026-12-13.md)
- [LOCAL_CONTEXT_INTELLIGENCE_PLAN.md](./LOCAL_CONTEXT_INTELLIGENCE_PLAN.md)
- [CLAUDE.md](../../CLAUDE.md)

---

## 一、背景与核心定位

### 1.1 为什么借鉴 SpannerCG，又不照搬 SpannerCG

SpannerCG 验证了 AI 编程时代的一个关键判断：**给 Coding Agent 提供结构化的图查询 MCP 工具（符号、调用链、影响半径），比让 Agent 反复 `grep` 和通读源码能大幅降低 Token 消耗与工具调用轮次。**

但 SpannerCG 的重心在「云端集中托管 + 纯代码符号图」，它对数据库真实 Schema、隐式逻辑外键、业务域说明、高频 SQL `JOIN` 路径一无所知。

NodalStudio 的独特优势在于**天然同时掌握 `Code + Model(Schema/Semantics) + Database(SavedQuery/Usage) + Agents + Docs`**，并且已经具备扎实的底座：
- `crates/schema-model`、`crates/schema-diff`、`crates/semantic-model`、`crates/extension-model`（已定义 `CodeLineageLink` 与 `LineageConfidence`）
- `apps/desktop/src-tauri/src/commands/agent_orchestrator_db_tools.rs`（已实现凭证隔离的只读 `/mcp-db/{db_context_id}` 与 3 个基础工具：`nodal_db_find_tables`、`nodal_db_inspect_table`、`nodal_db_find_relationships`）
- `apps/desktop/src-tauri/src/code_view/table_links.rs`（已实现纯内存、不落盘源码的代码/SQL ↔ 数据库表关联扫描）
- `apps/desktop/src-tauri/src/local_adaptation.rs`（已在独立 WAL SQLite 中沉淀表热度与真实 SQL 共现 `JOIN` 关系）

因此，本方案的目标不是做一个本地版纯代码搜索引擎，而是建设 NodalStudio 独有的：

> **本地优先的 `Code × Schema × Semantics` 跨层上下文图谱，以及面向内置与外部 AI Agent 的低 Token 只读 MCP 能力层。**

### 1.2 不可突破的产品与安全红线

1. **本地优先、零重型运维依赖**：绝不要求用户部署 Cloud Spanner、Docker 容器或外部图数据库；所有索引与查询在本机进程和独立可重建 SQLite 缓存库中完成。
2. **元数据与结构引用最小化**：绝不读取或暴露数据库表行数据，绝不将源码正文、私密注释、SQL 原文或个人私密别名落盘到共享缓存或外发给 Agent；沿用 `<untrusted_db_metadata>` 包装与字符/表数硬预算。
3. **严格策略门禁（Fail-Closed）**：所有 MCP 端点与图谱工具必须统一受 `offline_mode`、`OrganizationPolicy.allow_remote_ai`、项目级 `allow_remote_ai`、`AiContextScope`（`CurrentTable` / `OneHop` / `Domain` / 显式全库授权）与项目路径边界约束。
4. **保持克制，不做重型 IDE / 编译器**：不自研多语言语义解析器；默认走零配置轻量扫描，精确符号能力通过消费开放标准（如 `.scip`）按需增强。
5. **兼容分发形态**：与既有 `mac-app-store` 等 feature 条件编译边界保持一致，不破坏现有单测、沙盒约束与 `unsafe_code = "forbid"` / clippy `pedantic` 要求。

---

## 二、总体演进架构

```mermaid
flowchart TB
    subgraph Clients["消费侧（人 + Agent）"]
        H["NodalStudio UI<br/>Model 变更审阅 / Code Review / Context 状态"]
        IA["内置 Agents<br/>Lead 规划 / Reviewer 审查"]
        EA["外部 CLI Agent（中期）<br/>Claude Code / Codex / Antigravity"]
    end

    subgraph MCP["只读图谱 MCP 层（严格策略门禁 + 预算控制）"]
        P1["近期：扩展 nodal_db MCP<br/>table_code_refs / schema_diff_impact / context_hints"]
        P2["中期：External Local Context MCP<br/>127.0.0.1 / stdio Bridge + 显式授权 Token"]
        P3["远期：Cross-Layer Blast Radius MCP<br/>code_blast_radius / code_callers / census"]
    end

    subgraph Graph["本地只读上下文与图谱内核"]
        DB["Schema / Diff / Semantics / Ontology<br/>(snapshot-store)"]
        AD["高频表 & 真实 SQL 共现<br/>(local-adaptation.sqlite3)"]
        TL["零配置代码-表关联<br/>(code_view/table_links.rs)"]
        CG["远期：本地符号图缓存<br/>(local-code-graph.sqlite3)<br/>Base Commit + Worktree Overlay + 可选 .scip"]
    end

    H --> Graph
    IA --> P1
    IA --> P3
    EA --> P2
    P2 --> P1
    P2 --> P3

    P1 --> DB
    P1 --> AD
    P1 --> TL
    P3 --> CG
    P3 --> DB
```

---

## 三、近期方案（Phase 1）：扩充内置只读图谱 MCP，先让 Lead / Reviewer 直接降本提质

**周期定位**：短期可落地（约 1~2 个迭代）  
**核心原则**：**几乎零新基础设施**，把 NodalStudio 已经算出来的 `table_links`、`schema-diff`、`local_adaptation` 包装成标准只读 MCP 工具，接入现有的 `/mcp-db/{db_context_id}` 通道。

### 3.1 新增只读 MCP 工具设计

在 [agent_orchestrator_db_tools.rs](../../apps/desktop/src-tauri/src/commands/agent_orchestrator_db_tools.rs) 现有 3 个工具的基础上，新增 3 个高杠杆跨层只读工具：

| 工具名 | 解决的问题 | 核心输入参数 | 返回结构（均受预算与脱敏约束） |
| --- | --- | --- | --- |
| `nodal_db_table_code_refs` | Agent 想知道“改这张表会影响哪些代码文件/SQL/ORM 符号”，无需全仓 `grep` | `tables: string[]`（最多 10 张）、`limit?: number`（≤ 30） | 每张表命中的相对文件路径、符号名（如 Model/Entity 类名）、置信度/来源类型（`sql` / `code`）；**不返回源码正文与私密注释** |
| `nodal_db_schema_diff_impact` | Lead 规划或 Reviewer 审查迁移/变更时，快速看清最近结构变更波及的关联表与代码范围 | `changeSetId?: string`（默认最新一次变更）、`includeCodeRefs?: boolean`、`depth?: 1\|2` | 变更摘要（增删改表/列/约束）、受影响的 1-hop 物理/逻辑关联表、已确认业务域与语义告警、可选关联代码文件清单 |
| `nodal_db_context_hints` | 避免 Agent 在大库里猜错归档表、瞎编 `JOIN` 字段 | `seedTables?: string[]`、`limit?: number`（≤ 15） | 当前作用域内的高频核心表、经真实 SQL 验证的表共现 `JOIN` 对（来自 `LocalAdaptation`）；**严格剥离个人私密别名与 SQL 原文** |

### 3.2 关键工程改造点

1. **扩展 `DbReadOnlyContext`**（`apps/desktop/src-tauri/src/commands/agent_orchestrator_db_tools.rs`）：
   - 增加可选的 `project_id: Option<Uuid>`（仅在任务已显式绑定授权代码项目时注入）与 `local_adaptation: Option<Arc<LocalAdaptation>>` 引用；未绑定项目时 `nodal_db_table_code_refs` 返回明确的 `project_unbound` 提示而非越权扫描。
   - 统一复用 `is_table_allowed` 与 `try_consume_table_budget`（维持每轮 `MAX_TABLES_PER_TURN = 30` 和 `MAX_DB_TOOL_RESPONSE_CHARS = 16_000` 护栏），防止通过 `schema_diff_impact` 或 `context_hints` 绕过 `AiContextScope` 探测未授权表。
2. **复用 `code_view/table_links.rs` 并增加内存快照缓存**：
   - 将 `index_code_table_links_with_store` 抽取为可被 `agent_orchestrator_db_tools.rs` 复用的内部查询函数；
   - 按 `(project_id, git_head_or_mtime_digest, snapshot_id)` 做轻量 LRU 内存缓存（TTL 或变更失效），避免单次 Agent 任务中多次工具调用反复扫盘。
3. **接入 Agents Lead / Reviewer 提示词与 Context Sources 面板**：
   - 在 Lead（只读规划）和 Reviewer（只读审查）的指令中引导优先调用 `nodal_db_schema_diff_impact` / `nodal_db_table_code_refs` 获取结构影响面，再针对性打开少量文件；
   - 在任务的 **Context sources** 中记录调用了哪些图谱工具及覆盖的表数摘要，保持可审计。

### 3.3 近期验收标准

- **功能与精度**：在包含代码仓 + 数据库快照的测试项目上，Lead/Reviewer 可通过 MCP 一次获取某表的关联代码文件、最近 Schema diff 影响表及真实共现表，不触发全仓扫描。
- **效率基准**：选取 5 个典型“跨代码 + 数据库”开发/审阅任务对比开启前后，目标：**Agent 读取文件次数/工具调用轮次下降 ≥ 25%，选表/JOIN 幻觉率显著下降**。
- **安全与边界**：单测覆盖 `offline_mode` 拦截、`CurrentTable`/`OneHop` 作用域隔离（非授权表绝不出现在 `table_code_refs` / `schema_diff_impact` / `context_hints` 中）、个人别名零泄露、路径脱敏（不泄露本机绝对目录）。

---

## 四、中期方案（Phase 2）：对外开放「本地只读 Context MCP Server」，把 NodalStudio 变成常驻上下文底座

**周期定位**：中期（约 2~3 个迭代，建立在 Phase 1 稳定之后）  
**核心原则**：借鉴 SpannerCG “一行插件接入 Claude Code / Codex / Antigravity” 的分发杠杆，把 NodalStudio 内沉淀的 Schema 快照、逻辑关系、业务语义、代码-表血缘开放给用户本机的任意外部 AI Agent——**但坚持纯本机、显式授权、随时可撤**。

### 4.1 产品形态与用户旅程

1. **在设置 / 项目上下文中按需开启「External Local MCP（只读）」**（默认关闭，遵守零打扰原则）。
2. **显式作用域绑定**：用户选择要暴露的「数据源 + 关联代码项目（可选）+ 暴露范围（`Domain` / `OneHop` / 全 Schema 元数据）」，系统生成一个独立作用域的只读凭证（256-bit 随机 Token，存于 OS Keychain，不在明文日志中打印）。
3. **一键接入主流外部 Agent**：
   - 提供面向 **Claude Code**、**Codex**、**Antigravity** 等客户端的配置片段一键复制（以及可选的轻量 `nodalstudio-mcp` stdio 桥接命令，便于不支持 Streamable HTTP Bearer 的客户端无缝对接）；
   - 当 NodalStudio 运行时，外部 Agent 自动获得 `nodal_db_*` 全套只读元数据与跨层关联工具。
4. **本地可审计与一键熔断**：
   - 在 NodalStudio UI 中展示已授权外部客户端的最近只读访问摘要（时间、工具名、作用域、返回表数量，不记录用户 prompt）；
   - 支持**一键轮换/吊销 Token**、**一键暂停全部外部 MCP 访问**；切换 `offline_mode` 或触发组织策略禁用时立即 fail-closed 拒绝所有请求。

### 4.2 安全与通信架构设计

| 维度 | 设计约束 |
| --- | --- |
| **监听边界** | 仅绑定 `127.0.0.1`（或本地 Unix Domain Socket + stdio bridge），绝不监听 `0.0.0.0` |
| **身份与防 DNS 重绑定** | 校验 `Host` 白名单 + 256-bit 常量时间比对 Bearer Token + 禁止浏览器跨域（无宽泛 CORS） |
| **凭据与数据隔离** | 与现有 `/mcp-db/{context_id}` 同源架构：独立只读上下文、永不执行 live SQL、永不访问 DB 密码、永不返回行数据 |
| **速率与预算保护** | 按会话/时间窗口限制表数预算与并发请求，防止失控外部 Agent 拖慢桌面端或刷爆内存 |
| **多端兼容** | 桌面 Community 版支持完整外部 MCP；`mac-app-store` 构建按沙盒能力做明确条件编译与 UI 引导说明 |

### 4.3 工程改造清单

- **Rust 后端**：
  - 将 `agent_orchestrator_mcp.rs` 中面向内部编排的临时 `DbReadOnlyContext` 注册表，抽象出可持久配置的「外部只读 MCP 作用域（`ExternalMcpProfile`）」（元数据配置存 `settings-model` / SQLite，Token 存 `keyring`）；
  - 复用 `process_single_db_jsonrpc` 路由逻辑，新增外部持久化端点 `/mcp-local/{profile_id}` 及可选 stdio 转发子命令/薄二进制；
  - 新增本地只读调用审计表（轻量环形保留，绝不随 Cloud/Git 同步）。
- **前端 UI**：
  - 在 `SettingsPage` / 项目上下文面板新增「External Agent MCP」配置区：开关、作用域选择、Claude Code / Codex / Antigravity 接入片段复制、Token 轮换与撤销、实时只读调用状态摘要。
  - 按 `CLAUDE.md` 规范同时扩展 `NodalStudioPlatform` 接口与 `tauri-platform.ts` / `web-platform.ts`（Web 模式明确返回不支持并隐藏）。

### 4.4 中期验收标准

- **外部联调验证**：在未打开 NodalStudio Agents 面板的情况下，直接通过 Claude Code / Codex / Antigravity CLI 挂载本地只读 MCP，能正常调用 6 个 `nodal_db_*` 工具完成跨 Schema + 代码血缘的只读探索。
- **安全渗透自检**：
  - 错误 Token / 缺失 Token / 跨 profile ID 均返回 `401/403`；
  - 撤销 Token 或开启 `offline_mode` 后，下一个请求立即失败；
  - 进程退出后端口与上下文干净释放，无残留僵尸监听。

---

## 五、远期方案（Phase 3）：本地 SQLite 符号图 + 可选 `.scip` 导入 + Worktree Overlay 跨层 Blast Radius

**周期定位**：远期（中大型架构升级，在 Phase 1/2 验证真实使用频率后按需推进）  
**核心原则**：突破当前 `table_links.rs` 仅 600 文件启发式扫描、无法追踪多层函数调用链（callers）的精度天花板，同时守住**纯本地 SQLite、零自研编译器、多 Worktree 不重复建索引**三条工程底线。

### 5.1 分层精度策略（零配置兜底 + SCIP 精确跃迁）

| 层级 | 来源 | 能力范围 | 维护成本 |
| --- | --- | --- | --- |
| **Tier 0 · 默认零配置层** | 现有 `table_links.rs` + `sqlparser` + 轻量文件索引 | 常见 SQL / ORM 表引用（`LineageConfidence::Inferred` / `Convention`） | 极低，开箱即用 |
| **Tier 1 · 可选精确层（SCIP）** | 读取项目本地或 CI 产出的标准 `.scip` 索引文件（如 `scip-typescript`、`scip-python`、`rust-analyzer scip`、`scip-go`、`scip-java`） | 编译器级符号定义、跨文件 `calls / references / implements / imports` 边、精确 `CodeLineageLink`（`LineageConfidence::Declared`） | 极低（只需维护一个纯 Rust protobuf SCIP 读取器，不写任何语言前端） |

### 5.2 本地存储与多 Worktree 增量叠层（Overlay）

参考 `local-adaptation.sqlite3` 与 `local-semantic-index.sqlite3` 的成功实践，新增独立可重建缓存库 `app_cache_dir/local-code-graph.sqlite3`（独立 WAL 连接池、可随 `clear_regenerable_cache` 一键清空、受锁可自愈重建）：

1. **只存结构图，绝不存源码正文**：
   - `graph_snapshots(repo_key, commit_sha, source_kind, indexed_at, stats_json)`
   - `symbols(snapshot_id, symbol_id, name, kind, rel_path, start_line, end_line, language)`
   - `symbol_refs(snapshot_id, from_symbol_id, to_symbol_id, edge_kind, rel_path, line)`（`edge_kind ∈ {calls, references, imports, implements, touches_table}`）
   - `table_lineage(snapshot_id, table_key, symbol_id, rel_path, line, confidence, framework)`（直接对齐 `crates/extension-model` 的 `CodeLineageLink`）
2. **Base Commit + Worktree Overlay 架构**：
   - 多个 Git Worktree（例如 Lead / Implementer / Reviewer 并行工作的 3 个 worktree）**共享同一份基于 `base commit SHA` 的只读基准符号图**；
   - 每个 Worktree 仅对其 `git diff` 中的脏文件/新增文件在内存中构建轻量 **Overlay 层**（覆盖已修改文件的边并合并查询结果），避免“开 N 个 Agent Worktree = 重复建 N 次索引”的性能灾难。

### 5.3 跨层 Blast Radius 与 Census 覆盖度可解释视图

1. **新增远期 MCP 工具**：
   - `nodal_code_callers(symbol_or_file_line, depth)`：向上游追踪调用链（1~3 跳）；
   - `nodal_code_blast_radius(target: table | column | symbol | git_diff, depth)`：跨层计算影响半径，输出统一的「**Database Schema ↔ SQL/ORM 入口 ↔ 上游业务 Service/API 调用方**」有向子图；
   - `nodal_context_census()`：返回当前项目的索引覆盖度盘点（各语言文件数、SCIP 覆盖率、已建立代码-表血缘数、因模板语法/超大文件跳过的数量），让 Agent 和开发者知道“图谱的盲区在哪里”。
2. **反哺人类 UI（Model + Code Review）**：
   - **Model 变更审阅**：在比较两次 Schema 快照或查看某表详情时，右侧可展开「代码影响链（Blast Radius）」，一键跳转至 Code 面板对应文件行；
   - **Code Review 面板**：审查 Agent 提交的 PR / Worktree diff 时，顶部/侧栏摘要显示该变更波及的表与上游调用方，帮助人类快速决定“哪里必须细看，哪里可以放心合并”。
3. **可选团队共享演进（严守元数据红线）**：
   - 未来可在 CI 中运行轻量化扫描/SCIP 摘要提取，将去敏后的 `CodeLineageLink` 摘要（仅表键、符号名、相对路径、行号、置信度，**绝无源码正文与行数据**）随 `.nodalstudio/` 或 `apps/cloud-api` 同步，实现团队内“一次构建、全员及 Agent 开箱即用”。

### 5.4 远期验收标准

- **性能门槛**：50k 符号级别仓库导入 `.scip` 耗时 < 5s，单次 2-hop `blast_radius` 查询 p95 < 25ms，闲置常驻内存增量可控；多 Worktree 并发不重复导入基准图。
- **优雅降级**：无 `.scip` 文件或 SCIP 过期时，平滑回退到 Tier 0（现有 `table_links.rs`）并标注 `confidence` 与 `freshness`，绝不报错阻断。
- **跨层闭环**：在一个真实全栈仓库中，修改某张表的字段或修改某个 Repository 方法时，Model、Code Review 与 Agent MCP 三处看到的跨层影响面保持一致且可追溯。

---

## 六、明确不做清单（Anti-Goals）

- **不做** 云端强制托管图数据库（不依赖 Cloud Spanner / Neo4j / Docker 本地容器）；
- **不做** 自研多语言 AST/类型推断编译器前端（只消费标准 `.scip` 与既有 `sqlparser`/LSP）；
- **不做** 源码全文索引或把代码正文/私密注释/数据库行数据存入图谱缓存或外发 MCP；
- **不做** 强制弹窗引导用户安装 SCIP 工具链或配置外部 MCP（所有高级能力均被动发现、按需开启）。

---

## 七、三阶段对比与里程碑总览

| 维度 | 近期（Phase 1） | 中期（Phase 2） | 远期（Phase 3） |
| --- | --- | --- | --- |
| **核心目标** | 让内置 Lead / Reviewer Agent 用上跨层只读图工具 | 让外部 CLI Agent 复用 NodalStudio 本地上下文底座 | 突破启发式精度上限，实现完整跨层 Blast Radius |
| **新增基础设施** | 无（复用现有 `/mcp-db` + `table_links` + `LocalAdaptation`） | 本地持久只读 MCP 端点 + Keychain Token + 轻量审计 | `local-code-graph.sqlite3` + 纯 Rust SCIP 导入器 + Worktree Overlay |
| **主要受益对象** | 内置 Agents 编排（Lead / Reviewer） | 终端里的 Claude Code / Codex / Antigravity 用户 | Model 变更审阅、Code Review、多 Worktree 复杂任务 |
| **核心指标** | Agent 读文件/工具轮次 ↓ 25%+，选表幻觉下降 | 外部主流 Agent 一键接入、零越权/零泄露 | 2-hop 跨层影响查询 p95 < 25ms，支持精确调用链 |
| **前置依赖** | 无（当前代码库已具备全部上游数据） | Phase 1 工具集与策略门禁稳定 | Phase 1/2 验证真实高频需求后启动 |

---

## 八、关键风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| **策略绕过风险**：通过 `table_code_refs` 或 `schema_diff_impact` 间接泄露未授权表名 | 高（隐私红线） | 所有新工具强制先过 `allowed_tables` 过滤与 `returned_tables_budget` 扣减，单测覆盖负面用例 |
| **跨层血缘陈旧/误报**：启发式匹配同名表或代码已重构导致误指 | 中（误导 Agent） | 每条结果显式携带 `confidence`（`Declared` / `Convention` / `Inferred`）与 `freshness`（对照当前快照校验表存在，绝不返回幽灵表） |
| **外部 MCP 安全面扩大**：本地端口暴露被恶意网页或非授权进程探测 | 高（本地安全） | 仅绑 `127.0.0.1` + 校验 `Host` + 256-bit Token + 默认关闭 + 显式一键撤销与 `offline_mode` 熔断 |
| **范围膨胀成重型 IDE** | 中（偏离产品定位） | 严格遵守 Anti-Goals：不自研语言解析器、不加复杂编辑器重构功能，一切图谱能力只服务「理解、审阅、Agent 降本」 |
