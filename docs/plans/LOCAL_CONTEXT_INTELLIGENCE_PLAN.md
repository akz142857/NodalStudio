# NodalStudio 零打扰本地上下文智能方案（AI 时代演进版）

**状态**　Phase 0–3 已在隔离 worktree（`feat/local-context-intelligence`）全部完成并通过自动化验收  
**演进关系**　继承并升级 [PERSONALIZED_SEARCH_PLAN.md](./PERSONALIZED_SEARCH_PLAN.md) 已落地的 L1/L2 底座（PR #12）；**正式取消原 P2（云端模型批量起别名）**，转向面向「人 + Agent 共用」的零打扰本地上下文引擎。

---

## 核心愿景与四条红线

前 AI 时代的个性化搜索依赖 `词法匹配 + 点击计数（Frecency）+ 手工维护别名表`——对高频老对象有效，但冷启动弱、手工维护成本高，且与 Agent 割裂。

NodalStudio 天然同时掌握 **数据库 Schema + 查询资产（SavedQuery / SQL）+ 代码仓（Code）+ 本体语义（Ontology）+ Agent 工作台**。AI 时代真正降维打击、同时依然像空气一样无感的方案，应当是：

> **第一次搜索就懂业务词，切换工作区就懂你此刻在做什么，且人类操作与 Agent 规划共用同一套纯本地、可审计的工作记忆——全程零弹窗、零配置、零数据出境。**

### 四条不可突破的产品红线

1. **零主动打扰**：零弹窗、零改词 Toast、零顶栏红点、零引导气泡、零后台定时推送审核队列。
2. **确定性与肌肉记忆不可侵犯**：精确匹配与前缀匹配永远优先于热度、工作集与语义向量；绝不自动重排左侧表树、代码目录树、已保存画布布局、`DataSourcePicker` 主连接菜单、表筛选原始列序或任何安全确认/风险审查列表。
3. **本机优先、隐私最小化**：默认 100% 本机运行；绝不持久化普通搜索原文、SQL 原文、筛选字面值、行数据、终端命令原文与凭据；个人私密别名绝不外发远端 LLM；Web 模式关闭持久化且绝不降级写 `localStorage`。
4. **可解释、可逆、无强制包体积负担**：每一条生效排序或 Agent 上下文均有清晰依据；L1 习惯与 L2 显式资产独立管理与清空；离线扩展语义包不打包进基础安装包，默认开启并在后台静默自动下载校验，离线或下载期间无缝使用内置双语轻量引擎。

---

## 一、四层架构全景

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  Layer 4 · 人机共享上下文层（Personal Context Graph for Humans & Agents）   │
│  高频核心表 · 真实常用 JOIN 路径 · 当前任务工作集 → 人类提权 + Agent 防幻觉  │
├───────────────────────────────────────────────────────────────────────────┤
│  Layer 3 · 本机离线语义召回（Default-On Local Hybrid Search）              │
│  默认开启 · 后台静默下载校验扩展语义包 + 内置双语引擎兜底 → 档 5 补召回     │
├───────────────────────────────────────────────────────────────────────────┤
│  Layer 2 · 跨工作区实时工作记忆（In-Memory Working Set）                    │
│  Code ↔ Database ↔ Query ↔ Explore 滑动窗口联动：懂你“此刻正在做什么”      │
├───────────────────────────────────────────────────────────────────────────┤
│  Layer 1 · 跨资产零配置语义关联（Zero-Config Asset Graph）                  │
│  SavedQuery 标题↔表 · 代码注释/Entity/SQL↔表 · 团队说明/业务域/本体统一索引 │
├───────────────────────────────────────────────────────────────────────────┤
│  Layer 0 · 确定性检索与 L1/L2 底座（加固后的 PR #12 基座）                  │
│  独立 L1 SQLite（Frecency/JOIN/列亲和）· SnapshotSearchIndex · 兜底个人别名 │
└───────────────────────────────────────────────────────────────────────────┘
```

---

### Layer 0 · 确定性与时间衰减底座（保留并加固 PR #12）

无论是否进入 AI 时代，**严格分档 + 衰减热度（Frecency）** 都是桌面端最稳、最快的底层基座（当前 1,200 表实测额外开销仅 0.68 ms p95）：

- **独立 L1 本机缓存库**：`app_cache_dir/local-adaptation.sqlite3`（独立 WAL 连接池、不占主库单连接、受锁可自愈重建、单原子代次防重置竞态、180 天惰性淘汰与硬上限），覆盖表/文件/多库/命令 Frecency、SQL 表共现对（`table_a < table_b`，排除 `tableBrowse: true`）与筛选列亲和度。
- **L2 显式个人别名（定位收敛为“公司黑话兜底”）**：
  - 当 Layer 1（跨资产推导）与 Layer 3（离线语义召回）覆盖了绝大多数常规中文业务词后，手工别名退回到它最合适的位置——**仅兜底模型和代码里都查不到的内部代号/黑话**（如「星图主表」「大禹流水」）。
  - 入口保持 100% 被动（空结果选表弹层、行内按需按钮、表右键/设置页），采用 `workspace_records` 边表模型与可移植 `scope_key`。
  - **解耦隐私复杂度**：个人别名彻底留在本地用于选表；用户选中表进入查询或 AI 问数时，直接将**真实物理表身份**作为上下文带入，不再依赖复杂且易漏的远端自由文本正则改写去包裹私密别名。
- **习惯引擎与 SQL 补全解耦**：习惯引擎只暴露纯只读评分函数（`scoreTable` / `scoreColumn` / `scorePair`），`SqlEditor` 的语法上下文解析作为独立基础设施维护，互不绑架发布节奏。

---

### Layer 1 · 跨资产零配置语义关联（零人工维护、100% 本机确定性）

充分利用 NodalStudio 现有资产，**不需要用户手动登记一条别名，就能自动补齐大量业务词映射**：

| 资产来源 | 现有代码基础 | 静默提取的关联 | 生效方式 |
| --- | --- | --- | --- |
| **已保存查询（SavedQuery）** | [saved-queries.ts](../../apps/frontend/src/components/query/saved-queries.ts) + [sql_usage.rs](../../apps/desktop/src-tauri/src/local_adaptation/sql_usage.rs) | 查询标题/描述中的业务短语 ↔ SQL 中解析出的真实 `FROM` / `JOIN` 表（例如标题「达人商品退货日报」→ `influencer_sale_goods`） | 写入本机内存/L1 派生索引；搜索「达人商品」时直接召回该表，命中说明标注「来自常用查询」 |
| **代码仓（Code Workspace）** | [code_view/analysis.rs](../../apps/desktop/src-tauri/src/code_view/analysis.rs) + [file_index.rs](../../apps/desktop/src-tauri/src/code_view/file_index.rs) | 代码中内嵌 SQL、ORM Entity / Model 类名与紧邻文档注释 ↔ 当前快照真实表名 | 按当前关联项目与数据库范围静默索引；搜业务词或模块名时召回对应表，标注「来自代码引用」 |
| **既有语义与本体资产** | [business-discovery.ts](../../apps/frontend/src/graph/business-discovery.ts) + [ontology.rs](../../apps/desktop/src-tauri/src/ontology.rs) | 统一归口 `ObjectAnnotation`、`confirmedNote`、`DomainGroup`、`Ontology` 概念名 | 统一进入 `SnapshotSearchIndex` 预建索引，消除多套检索心智与重复扫描 |

> **关键约束**：所有派生关联必须在加载时对照当前 `DatabaseSnapshot` 校验表真实存在；原 SavedQuery 删除、代码文件变更或切库时自动增量刷新，绝不残留幽灵引用。

---

### Layer 2 · 跨工作区实时工作记忆（In-Memory Working Set）

纯历史 Frecency 的核心短板是**滞后性**——上周高频查过的表，今天可能早已不是手头任务。

- **机制**：在前端/原生内存维护一个极轻量的 **当前任务工作集（滑动窗口：最近 20 分钟活跃交互 + 当前打开的代码/查询/表标签页）**：
  - 在 `Code` 阅读或编辑了引用 `settlement_order`、`payout_record` 的服务文件 → 切到 `Database` 按搜索、开筛选或写 SQL 时，这些表及其 1-hop 物理/逻辑/共现关联表在同档内获得高于历史长尾的瞬时权重；
  - 在 `Query` 刚查过某几张表 → 切到 `Explore` 模型画布或 `RelationshipTargetPicker` 时，同档优先浮现相关表；
  - 在 `Database` 正在排查某张表 → 切回 `CodeQuickOpen` 时，引用该表的代码文件在同档内自然靠前。
- **特性**：纯内存、无落盘、无隐私残留；关闭窗口或切换任务后按半衰期自然归零；同样严格遵守**绝不跨档、不破精确/前缀匹配、不重排固定树结构**。

---

### Layer 3 · 本机离线轻量语义召回（Default-On Local Hybrid Search）

用**本机离线语义检索**正式取代原方案里高成本、高隐私风险的 P2（云端 LLM 批量起别名），彻底解决「首次输入中文业务词找英文物理表」的冷启动鸿沟：

1. **默认开启、后台静默自动下载真实开源神经网络模型，零首装膨胀与零打扰**
   - 默认开启（`app.privacy.localSemanticSearch = true`），扩展离线语义模型不打包进基础安装包；软件安装启动后在后台静默自动下载官方开源 **`BAAI/bge-small-zh-v1.5`**（MIT 协议，512 维，约 91.4 MiB），支持 `huggingface.co` / `hf-mirror.com` 双镜像容错与固定密码学 SHA-256 严格验签（离线或下载期间无缝使用内置 128 维双语引擎，零弹窗、零 Toast、零红点打扰）。
   - 推理引擎采用 **100% 纯 Rust Candle（零 C/C++、零 `unsafe`）** 实现 BERT WordPiece 分词与 Transformer 前向传播，首次推理懒加载、超过 **5 分钟闲置自动卸载**（后台 60s 轻量检查循环，常驻内存回落 0 MB）；禁用功能、卸载包或重置时立即释放模型内存。
   - 用户可在设置页查看当前语义包状态（下载中含进度 / 已就绪扩展离线包 / 已就绪内置轻量引擎 / 未安装），并按需更新/重新下载语义包、移除扩展包、清空语义缓存或关闭该功能。
2. **后台静默增量索引（零行数据）**
   - 仅在抓取/切换最新 `DatabaseSnapshot` 后，由 Rust 后台阻塞线程池（`tokio::task::spawn_blocking`，绝不阻塞异步工作线程）对每张表拼接精简结构文本：`表名分词 + 表注释 + 前 N 个核心字段名/注释 + 已确认团队说明 + 业务域`（**绝不读取任何表行数据**）。
   - 向量持久化到 `app_cache_dir/local-semantic-index.sqlite3`（按表结构指纹与模型维度增量更新，单表变更毫秒级更新）；支持随 `clear_regenerable_cache` 与删源一键物理清理。
3. **严格分档的混合排序（Hybrid Ranking）**
   - 输入归一化后按严格六档合并去重：
     - **档 0**：精确限定表名 / 精确表名
     - **档 1**：用户显式个人别名（精确）
     - **档 2**：表名 / 个人别名前缀
     - **档 3**：表名 / 个人别名包含
     - **档 4**：字段名、SavedQuery / Code 资产关联、团队说明、业务域
     - **档 5**：本机离线语义向量召回（BM25 词法 + 余弦相似度 RRF 融合，神经模型使用 `0.42` 余弦门槛以过滤低分假阳性，内置 128 维引擎保持 `0.22`；仅当前 5 档不足 `limit` 且高于阈值时补充，命中说明透明标示「语义相近」）
   - **热路径硬超时**：单次本地向量检索超过 **15 ms**（内置引擎）或 **35 ms**（纯 Rust Candle 神经模型，在 `spawn_blocking` 中异步执行、前端防抖 45 ms 后触发）时立即静默跳过档 5，绝不阻塞键盘打字。
   - **排序决胜**：同一档位内，按 `Working Set（当前任务） > Frecency（近期习惯）` 温和决胜，绝不跨档。

---

### Layer 4 · 人机共享的可审计上下文层（Context Graph for Agents）

AI 时代用户越来越多通过 `Query Agent` 和 `Agents Workspace` 完成复杂分析。将 Layer 0–3 沉淀出的结构化事实抽象为统一只读接口 **`LocalContextSummary`**，让“人类操作”与“Agent 规划”双向受益：

- **可提供给 Agent 的纯结构化事实（按当前作用域严格隔离）**：
  1. 当前任务的 **Working Set 物理表列表**（最近打开的表 + 代码引用的表）；
  2. 本库经真实 SQL 验证的 **高频核心表** 与 **常用 `JOIN` 路径对**（直接降低 Agent 猜错归档表、瞎编关联字段的幻觉率）；
  3. 当前库相关的 **SavedQuery 结构模板**（仅结构化表/关联线索，不含私密字面值）。
- **硬性安全与可审计护栏**：
  - **只传物理元数据引用，不传私密文本**：个人别名、原始搜索词、代码私有注释默认不直接拼入发往远端 LLM 的文本；若本地候选召回依赖个人别名，必须保持强制人工预览并明示来源。
  - **完全透明可控**：在 Query Agent / Agents 上下文面板中以折叠条目展示「已参考的本地常用表/关联」，支持单次取消勾选或全局关闭；遵循数据源级 `OrganizationPolicy`、`offline_mode` 与 `historyPreview` 短路。

---

## 二、与 PR #12 的衔接治理（先修稳基座，再向上演进）

本方案**不是推倒重来**，而是建立在 PR #12 已验证的 L1/L2 底座之上。在进入新阶段前，先完成对 PR #12 的收口加固：

1. **修复 PR #12 四角色审查发现的阻塞项**（详见 PR #12 评审记录）：
   - **Rust 存储与安全**：删源前校验是否还有存活连接共享同一 `scope_key`（防止删 `prod-ro` 误删 `prod-rw` 的全部别名与统计）；L1 `LocalAdaptation.pool` 改为可自愈重建的受锁 `Option<SqlitePool>`；SQLite `database_scope` 补齐 MAS 安全书签与 `normalize_path`；`import_settings_file` 同步 `set_enabled`；单原子合并 `enabled + generation` 消除重置写回竞态；修复 `rebind_personal_search_aliases` 墓碑冲突与 MySQL CTE 大小写遮蔽。
   - **AI 隐私与预览护栏**：封堵档 3 子串别名走「在查询中使用 / 查看关联表」与 `QueryDraftPanel` `onUpdateGoalBrief` 追问的脱敏绕过；`!latest` 校验改为 fail-closed；将个人别名指纹纳入 `computeSessionBindingKey`。
   - **前端检索与交互**：修复 `GlobalSearch` 右键菜单点击外部卡死、`TableFilterEditor` 双 `<optgroup>` 重复 `option.value` 导致的键盘 `ArrowDown` 死循环、`snapshot-search-index.ts` 先转小写破坏驼峰分词、无点号查询触发 `qualified.startsWith` 污染档 2、`CommandPalette` 隐藏关键词与可见标题同档等缺陷。
   - **SQL 补全专项**：修复常见词（`order`/`user`/`name`/`date` 等）被识为 `Keyword`/`Type` 导致接受补全拼坏 SQL，以及括号 `Parens` 内与引号 schema 后补全失效问题；`SqlEditor` 用 ref 保持补全 source 引用稳定避免弹窗 100ms 禁用闪烁。
2. **明确架构减法**：
   - 终端命令历史永久移出本方案；
   - 原计划 P2（云端 LLM 定时/批量起别名）正式废止，替换为本方案 Phase 2 的本机离线轻量语义召回。

---

## 三、分阶段演进路线与验收标准

| 阶段 | 核心交付 | 验收门槛 |
| --- | --- | --- |
| **Phase 0 · 基座收口**（PR #12 加固） | 修复上述全部阻塞项与关键中风险，合入稳健的 Layer 0（独立 L1 WAL 库 + 五档 `SnapshotSearchIndex` + 被动 L2 别名 + 稳定 SQL 补全） | 千表万列搜索 p95 额外开销 ≤ 5 ms（目标保持 < 1 ms）；删共享连接不误伤；SQL 补全在关键字/括号/子查询/引号下零拼坏；零主动弹窗/Toast/红点；全套前后端回归通过。 |
| **Phase 1 · 零配置跨资产关联 + Working Set**（纯本地确定性，零模型体积） | ① `SavedQuery` 标题↔SQL 表自动索引；② 复用 `code_view/analysis.rs` 建立代码注释/Entity/SQL↔表索引；③ 跨工作区内存级 Working Set（Code ↔ Database ↔ Query ↔ Explore）；④ 简化个人别名与 AI 问数耦合（选表后直接以物理表入上下文） | 未建任何手工别名时，通过已有 SavedQuery 标题或代码模块名即可在 `GlobalSearch` 命中对应表；刚在 Code 查看某业务模块后切到 Database，相关表在同档内自然靠前；关闭任务/切库后 Working Set 干净隔离无串扰。 |
| **Phase 2 · 本机离线轻量语义召回**（默认开启 + 后台静默扩展包） | 默认开启，软件安装启动后在后台静默自动下载经 SHA-256 校验的离线语义包（离线或下载期间无缝使用内置双语引擎，零弹窗零打扰）；后台增量向量索引（零行数据）；档 5 RRF 混合召回与 15 ms 硬超时静默降级；设置页展示语义包状态并提供重下/移除/清理控制 | 完全断网、零手工别名条件下，输入常见中文业务词（如「达人商品」「客诉」「提现」）Top-3 召回率显著提升；精确/前缀匹配 100% 不受影响；键入延迟 p95 不劣化；移除扩展包后平滑回退至内置双语引擎，关闭开关后回退至 Phase 1。 |
| **Phase 3 · 人机共享 Context Layer** | 抽象 `LocalContextSummary`，将 Working Set、高频核心表与已验证常用 JOIN 路径以可审计方式接入 Query Agent 与 Agents Workspace | Agent 选表一次命中率提升、跨表 JOIN 幻觉率下降；所有注入上下文在 UI 可见、可单次关闭；个人私密别名零外泄；全程零额外配置负担。 |

---

## 四、明确不做清单（Anti-Goals）

- **不做** 云端后台定时整理、自动推待审建议列表或红点提醒；
- **不做** 任何主动引导气泡、改词询问 Toast 或焦点抢占；
- **不做** 终端命令原文采集、搜索原文/SQL 原文/筛选字面值落盘；
- **不做** 目录树、表树、画布布局、`DataSourcePicker` 主连接菜单自动重排，及任何安全护栏降级；
- **不强绑** 离线扩展语义包进基础安装包（后台静默自动下载并经 SHA-256 校验，离线或下载期间无缝使用内置双语引擎，可按需移除扩展包或关闭开关）。
