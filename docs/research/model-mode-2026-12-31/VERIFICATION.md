# Model 模式验证附录

[回到评估报告](README.md) · [打开设计提案](review-demo.html) · [查看修复后的原生验收](NATIVE_ACCEPTANCE.md)

## 范围与结果

2026-12-31，在新工作树的 `81b026b9bd8d7efe6ed2b01a8adec18203dd80e0` 验证。macOS，Node 24.22.1，pnpm 10.32.1，Rust 1.95.0，Chromium 143.0.7499.4。依赖由本机缓存离线安装。未执行所有工作区的完整回归。

| 验证 | 结果 | 说明 |
|---|---|---|
| Vitest 4.1.10 | 49 个文件，444 通过，1 跳过 | 覆盖画布、比较、视图、复核、预检、语义、本体、导航、图模型及部分任务证据。跳过的 1200 表搜索基准单独启用后通过，共 445 个不同测试。 |
| Cargo | 237 通过，2 忽略 | schema-diff 14、schema-model 7、snapshot-store 196、知识集成 16、导入边界 4。忽略的是与本次无关的流水线读取和智能体任务绑定基准。 |
| 本机性能 | 500 表、2000 项变化 p95 为 135 ms，2000 表、8000 项变化为 524 ms | [现有基准](../../../crates/snapshot-store/src/change_review.rs#L1643)单跑，未优化测试构建、内存 SQLite，每表修改 4 个字段的可空性，每组 10 次，取第 10 个有序值。只测整轮投影，不含采集、IPC、网页渲染和高密度关系。 |
| UI | 真实 React 应用与模拟桌面接口 | 用 Vite 仅在本机启动，Playwright 在挂载前替换平台返回值。使用[仓库前后快照样例](../../../apps/frontend/src/test/diagram-comparison-fixture.ts)，增加支付等 5 张合成表、1 条逻辑关系和 2 表视图。8 个操作和 5 项高风险为样例给定，未声称由本轮 PostgreSQL 实例生成。 |
| 原型 | 宽屏、窄屏、深色单栏和 5 个模拟情景 | 验证切换同名外键、草稿隔离、暂缓筛选、逐项处理、完成后仍显示 8 项变化、错误态不允许预览、原图对照和重置。 |

没有连接用户数据库、创建 PR、读写真实剪贴板或发送数据。浏览器中的命令、提交、剪贴板、文件保存和比较失败使用模拟接口。没有重新验收 Tauri WebView、真实 PostgreSQL/MySQL/SQLite 数据源、云服务或旧版本升级。Rust 探针调用真实库与内存 SQLite。历史文档中的[原生画布验收](../../MODEL_WORKSPACE_STAGE1_ACCEPTANCE.md)和[本轮复核验收](../../CHANGE_REVIEW_P0_ACCEPTANCE.md)仅供参考。

## 复核与分享的复现矩阵

测试路径从已打开 `store_demo` 的模型工作区开始。可在 [1.10.0 界面截图](images/er.png)对照入口。以下操作只适用于测试来源。

| 条件和步骤 | 观察 | 断言与修复方向 |
|---|---|---|
| 有起点，复核变更 → 查看结构变化 → 复制 PR 迁移证据 | Markdown 标题为 `8 schema change(s), 5 high-risk` | 这是对照组。输出必须保留两端标识、范围和复核状态。 |
| 同样操作，让比较服务返回错误 | 文本仍生成，标题为 `0 schema change(s), 0 high-risk` | 失败不能降级为零。允许重试，保留上份有效附件。 |
| 打开[未建立起点的复核](images/baseline.png)或从[结构预检](images/preflight.png)复制 | 同样的零项标题。预检只检查单快照。强制拒绝剪贴板时也显示复制成功。 | 预检只输出快照和规则结果。无起点、加载中、失败、覆盖受限、成功且零变更必须区分，等待实际写入结果。 |
| 选择本页 8 项 → 批量已阅 → 完成本轮 → 再复制 | 模拟接口收到 `after → after`，也输出零项。Rust 探针单独验证完成后基线推进。 | 完成前后原轮次都应保留 `before → after`。推进的是下一轮起点。 |
| 先附历史比较，再给同一关联任务附加预检或本轮复核 | **代码核对**。后两者只提供文本和标签，任务写入逻辑将未提供的快照比较置空，PR 草稿仍可收录 Markdown。 | 将预检和比较分开，保留快照对、任务、提交和工作树差异标识。若缺少旧版标识则标为无法验证。未实际提交 PR。 |
| 打开单个旧快照 → 画布工具 → 管理关系 → 更多 → 删除关系 | 取消按钮先获得焦点，确认后收到 `deleteLogicalRelationship("source", "invoice-ref")`。未调用实际删除。 | 当前模型关系按来源存储，与业务库的写入开关无关。历史页不传写回调，桌面命令校验预期快照。布局拖动可继续临时使用。 |
| 在 `public.audit` 填暂缓理由，再搜索 `priority` | 新事项保留旧理由，暂缓按钮可用，确认框没有对象名。另在 `partners` 填草稿，定位后返回，选择恢复为 `audit`，原草稿为空。 | 理由按事项和依据隔离，核对弹框显示对象名及操作。完成、取消、来源改变时按明确语义处理草稿。 |
| 选新增字段 `public.orders.priority`，点「在模型中定位」 | [提示对象不存在](images/locate.png)。同一模拟快照中 `orders.priority` 存在。 | 列键的 schema 是 `public.orders`，表键的 schema 是 `public`。优先使用结构化父表标识，旧格式按已知表反查，歧义时禁止猜测。 |
| 选择 2 表视图，再点画布工具「查看全部」和导出交互式查看器 | 仍显示 2 个图节点。截获的 HTML 含视图外的 `invoices`，反馈 8 表、21 字段。 | 分清适配视口、切换视图、导出范围。HTML 全量为已有设计，风险在用户预期，未对外分享文件。 |
| 深色 960 × 640、125% 缩放，选择结构变化第二行 | 详情起始 y≈716 px，视口高 640 px，滚动后可到达。英文深色 1440 × 900 的 100 表全图缩放约 0.198。 | 采用内容区宽度决定单栏切换。测量值来自此合成布局，不能外推所有项目。 |
| 同一布局生成 99 / 100 张表，两项阈值保留默认 500 | 99 张未启用 `large-model-mode`，100 张启用。 | [设置](../../../apps/frontend/src/components/SettingsPage.tsx#L730)两项下限均为 100，[画布](../../../apps/frontend/src/components/SchemaCanvas.tsx#L1073)取两项和 100 的最小值。固定的是样式类触发点，不能据此推断帧率或所有性能策略。 |

## 实现依据与技术决策

### 数据权威与失效

- **读取。** [App](../../../apps/frontend/src/App.tsx#L758)按来源和当前快照取待办摘要，目标匹配才显示计数。[复核页](../../../apps/frontend/src/components/change-review/ChangeReviewWorkspace.tsx#L100)对可见会话每 10 秒重读，使用请求序号丢弃过期结果。[Tauri](../../../apps/desktop/src-tauri/src/change_review.rs#L22)获取整轮后才分页。[SQLite 投影](../../../crates/snapshot-store/src/change_review.rs#L292)连摘要也会重算，当前读取历史事件再匹配决定。先测真实 WebView 的首屏和搜索延迟，再决定是否按来源、快照、语义版本及事件序号缓存。缓存失效时退回全量重算，禁止缓存作为提交依据。
- **写入。** [采集保存](../../../crates/snapshot-store/src/lib.rs#L560)和[复核提交](../../../crates/snapshot-store/src/change_review.rs#L309)分别使用事务。复核提交校验操作 ID、预览时效和 revision，[写入事件并提交](../../../crates/snapshot-store/src/change_review.rs#L616)。这些机制防止重复提交和过期预览，仍可能因复用不完整的对象摘要而接受新变化。数据库元数据是观测来源，SQLite 持有快照、注释、视图与复核决定，React 只保存交互状态，PR 附件属于派生副本。
- **历史写入。** [App 传递历史模式与关系回调](../../../apps/frontend/src/App.tsx#L3995)，[画布编辑条件](../../../apps/frontend/src/components/SchemaCanvas.tsx#L294)仅排除只读预览和比较图。[删除命令](../../../apps/desktop/src-tauri/src/commands/relationships.rs#L196)调用[按来源删除](../../../crates/snapshot-store/src/lib.rs#L1588)后另行排同步事件。应让数据变化和对应事件同事务，避免中途失败时两端状态不一致。

### 判断错在哪里

1. [字段差异](../../../crates/schema-diff/src/lib.rs#L504)能检测默认值，送入[摘要](../../../crates/schema-diff/src/lib.rs#L747)却只有类型和可空性。由此计算的[结构事项](../../../crates/snapshot-store/src/change_review.rs#L818)及[复用条件](../../../crates/snapshot-store/src/change_review.rs#L1011)无法区分两次不同的默认值。[PG 采集器](../../../crates/postgres-adapter/src/lib.rs#L237)读取序列、自定义类型、扩展，[差异入口](../../../crates/schema-diff/src/lib.rs#L94)没有相应比较分支。指纹变化只应触发核对，不能单独证明某种对象变化。
2. [复核导出](../../../apps/frontend/src/components/change-review/ChangeReviewWorkspace.tsx#L196)捕获比较异常后传空值，[结构预检](../../../apps/frontend/src/components/SchemaPreflightPanel.tsx#L103)没有比较对象。[Markdown 生成器](../../../apps/frontend/src/components/github/github-evidence.ts#L161)将空值归为空数组。[完成动作](../../../crates/snapshot-store/src/change_review.rs#L466)将基线推进到目标，[桌面比较](../../../apps/desktop/src-tauri/src/lib.rs#L1821)允许同一快照与自身比较。
3. [历史面板](../../../apps/frontend/src/components/SchemaChangesPanel.tsx#L175)可将比较以及工作树标识传给任务。[附件更新](../../../apps/frontend/src/components/github/ActiveTaskContext.tsx#L288)以 `comparison ?? null` 写入，[PR 草稿](../../../apps/frontend/src/components/code-view/github/CodeDraftPrModal.tsx#L155)的过期提示依赖比较对象。[任务回查](../../../apps/frontend/src/components/agents/TaskMission.tsx#L81)需要保留这份关联。
4. [复核事项](../../../crates/snapshot-store/src/change_review.rs#L25)没有风险字段。当前按[是否处理和标题](../../../crates/snapshot-store/src/change_review.rs#L203)排序，[预览](../../../apps/frontend/src/components/change-review/ChangeReviewWorkspace.tsx#L151)仅传标题，在同名外键样例中还出现 React 重复 key 警告。复用[历史比较的风险筛选](../../../apps/frontend/src/components/SchemaChangesPanel.tsx#L225)，使用稳定事项 ID 做 key。字段定位可对照[子对象编码](../../../crates/schema-model/src/lib.rs#L41)和[查找回调](../../../apps/frontend/src/App.tsx#L3911)。
5. 跨模式能力已有[从 Code 发起并返回](../../../apps/frontend/src/components/code-graph/use-code-database-review.tsx#L71)、[定位代码](../../../apps/frontend/src/App.tsx#L2126)、[打开 SQL 草稿](../../../apps/frontend/src/App.tsx#L1711)和[传递选表上下文](../../../apps/frontend/src/App.tsx#L2259)。[口径类型](../../../apps/frontend/src/platform/ontology-types.ts#L3)目前约束了付款场景。此处是实现核对，未向真实 Agent 或外部系统发送数据。

### 最小改造、兼容和回退

在 Rust 层分开「判定两个事件能否复用的完整属性」和「给人阅读的差异摘要」。保存版本、来源、结构化对象键、操作类型、风险、新旧属性及覆盖说明。标记已阅只绑定相关对象。完成轮次时先保留两端标识、指纹、事件版本和必要摘要，再推进起点。历史裁剪后允许回看摘要，明确标注原快照不可重开。任务附件附带工作树版本，预检作为独立附录。

先让读取端兼容新旧记录，再写新增字段。旧摘要无法重建时重新要求核对，不能推断已验证。旧客户端不认识完整依据时应拒绝写入不兼容的轮次。升级中断时沿用旧数据只读显示，重试使用相同操作 ID。前端或后台服务超时时保留草稿和有效证据，避免重复点击并发提交。内测观察重开次数、误报零变化、历史写入次数、投影延迟和导出失败率。若出现错误结论或错来源写入，停止扩大范围，关闭相关写入口及自动附件，保留历史比较与事件，避免破坏性回退。

## 可复验命令

从新工作树根目录运行。前端依赖按锁文件安装。以下命令沿用已有测试，单独开启默认跳过的性能用例。

```sh
pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=4 src/App.changes src/App.layouts src/App.preflight src/App.ddl src/App.knowledge src/App.navigation src/App.offline-viewer src/components/change-review src/components/SchemaCanvas src/components/SchemaChanges src/components/SavedViews src/components/HistoryPanel src/components/ontology src/components/github/__tests__/ModelEvidence src/graph src/preflight
NODAL_SEARCH_BENCH=1 pnpm --filter @nodalstudio/frontend exec vitest run src/graph/schema-search.test.ts -t "measures warm personalization"
cargo test --offline --locked -p schema-model -p schema-diff -p snapshot-store
cargo test --offline --locked -p snapshot-store large_catalog_review_keeps_every_change_and_reports_projection_latency -- --nocapture
```

[独立 Rust 复现探针](evidence-probe.rs)只使用合成 PostgreSQL 元数据与内存 SQLite。以下命令在临时目录中构建，可在已有 Cargo 依赖缓存的 macOS 上离线运行。

```sh
set -eu
dest="$(mktemp -d)"
cargo test --offline --locked --no-run -p schema-diff -p schema-model -p snapshot-store --target-dir "$dest"
deps="$dest/debug/deps"
review_library() {
  find "$deps" -name "lib$1-*.rlib" -print -quit
}
rustc --edition 2024 -L "dependency=$deps" \
  --extern "schema_model=$(review_library schema_model)" \
  --extern "schema_diff=$(review_library schema_diff)" \
  --extern "snapshot_store=$(review_library snapshot_store)" \
  --extern "chrono=$(review_library chrono)" \
  --extern "uuid=$(review_library uuid)" \
  --extern "tokio=$(review_library tokio)" \
  docs/research/model-mode-2026-12-31/evidence-probe.rs -o "$dest/probe"
"$dest/probe"
```

基线上的关键结果如下。探针输出的快照 ID 随每次运行变化。

```text
DEFAULT 0    start
DEFAULT 1    open       bigint not null → bigint not null    seen
DEFAULT 2    resolved   bigint not null → bigint not null    same key and evidence
Completed=true    baseline=target
adding sequence: fingerprint changed=true, diff=[]
adding extension: fingerprint changed=true, diff=[]
adding domain: fingerprint changed=true, diff=[]
```

回归验收应要求 `DEFAULT 2` 重新待核对，直接完成被拒绝。新增对象必须产生对应变化或明确的未覆盖说明。另补反例，刷新完全无关的表不应重开已核对的字段。
