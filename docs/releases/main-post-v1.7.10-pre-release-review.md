# Nodal Studio 发布前审查

**审查日期 2026-12-04（新加坡时间）**

**发布结论：暂缓发布。** 经代码逐项复核，本轮确认 **9 项 P1、11 项 P2**（原 P1 第 2 项经核实 UI 端无子库独立配置入口，修订为 P2 并补充后端 `write_guard` 未合并父服务器防护的反向缺口），未确认 P0。P1 涉及数据库部分提交与例程重建失权/丢失、同步升级与数据一致性、Agent 写入审批和组织策略，以及第三方声明清单门禁，应在发布前修复并复验。

## 审查范围

- 已发布基线 `v1.7.10` 对应 `409c5d1800289800ee954c9d7fc67aa0ba36ce56`。GitHub Release 于 2026-12-01 19:57（新加坡时间）公开。[发布记录](https://github.com/akz142857/NodalStudio/releases/tag/v1.7.10)
- 审查目标是从远端获取的 `main`，固定在 `bce2f9568abcac872dc8f19a97edc50bfbf08984`。范围从发布标签到该提交，包含合并带入的非第一父提交，共 66 个提交、449 个变更文件。[完整比较](https://github.com/akz142857/NodalStudio/compare/v1.7.10...bce2f9568abcac872dc8f19a97edc50bfbf08984)

| 角色 | 独立审查范围 |
| --- | --- |
| 数据库正确性 | 全局和来源只读、父与子连接配置、SQL 写入预览和执行、行编辑、DDL、查询引擎与适配器 |
| 数据与同步 | 加密文件夹、旧版本迁移、合并和密钥轮换、白板、个人搜索、缓存、语义模型和离线设置 |
| Agent 和前端交互 | 多角色编排、MCP 审批、CLI 会话、任务验收、渲染器、Query 与 Model 交互 |
| 桌面与发布 | Code 与 Git 暂存、工作树和文件搜索、终端链接与预览、退出和安装包、发布标签和 CI |

提交清单与净差异覆盖整个范围。审查优先追踪跨层调用、旧版本数据、破坏性操作和权限边界。验证强度按条目标注。

## P1 发布阻塞项

### 1. MySQL 非事务表发生冲突后仍可能保留部分写入

行编辑只校验目标是 `BASE TABLE`，未检查 `ENGINE` 与 `information_schema.ENGINES.TRANSACTIONS`，MyISAM 等非事务引擎也走逐行执行和出错回滚。受控 SQL 也仅按语法计算 `can_rollback_batch` 并提供整批回滚选项。此外，两条路径在 `ROLLBACK` 后均未检查 MySQL 警告码 `1196`（`ER_WARNING_NOT_COMPLETE_ROLLBACK`，也会覆盖 InnoDB 表触发器/视图间接写入非事务表的情况），前端行编辑错误提示还会给包含 `OutcomeUnknown` 在内的所有失败统一加上「已回滚」前缀。在隔离 MySQL 5.7 上直接调用两个生产执行函数，两条路径都返回已回滚，MyISAM 却保留了批次第一条更新；InnoDB 对照组恢复原值。

修复应在实际写入前验证目标表存储引擎的事务能力（行编辑对非事务表 fail-closed 拒绝），并在 `ROLLBACK` 后检查 `SHOW WARNINGS`（代码 `1196`）以及 `ROLLBACK` 本身是否成功。对无法证明可原子回滚的受控 SQL 批次或出现 `1196` 警告的回滚，页面、回执与审计日志应准确说明可能存在部分提交。[行编辑目标检查](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/table_mutations.rs#L1733-L1755) · [失败回滚](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/table_mutations.rs#L1454-L1474) · [受控 SQL 分类](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/sql_risk.rs#L420-L438) · [回滚辅助](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/write_sql.rs#L689-L704) · [行编辑提示](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/database/NetworkTableEditDialog.tsx#L122-L132)

### 2. 编辑 MySQL 例程成功后会丢失原有例程级授权，且重建失败可能永久删除例程

标准 MySQL 不支持 `CREATE OR REPLACE PROCEDURE/FUNCTION`，`ALTER PROCEDURE/FUNCTION` 也仅能修改注释、安全性与数据访问特征而不能修改参数或主体，因此例程设计器以 `DROP` 再 `CREATE` 保存既有函数或存储过程。独立 MySQL 5.7 测试中，测试调用账号在重建前有效的例程级 `EXECUTE` 在两条语句都成功后消失，设计器却返回绿色「已更新」回执。此外，`DROP` 会隐式提交且执行前未抓取实时 `SHOW CREATE` 备份，一旦 `CREATE` 因语法、`DEFINER` 权限或超时失败，原例程会被永久删除；同时 `Replace` 风险等级仅为 `Medium`，生产环境也无需输入例程名确认。

修复应：仅修改特性元数据时优先走 `ALTER PROCEDURE/FUNCTION` 保留授权；需要重建时将 MySQL `Replace` 提升为高风险并要求生产环境输入例程名确认，执行前抓取实时 `SHOW CREATE` 备份并尽力检查 `mysql.procs_priv` 授权（无法读取或存在授权时明确告知授权丢失并要求确认），若 `CREATE` 失败则尽力用备份恢复并在结果中保留原定义，重建成功后若无法确认授权完整保留应提示复核 `EXECUTE` 授权而非绿色静默成功。[MySQL 生成语句](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/object_ddl.rs#L668-L698) · [顺序执行](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/object_ddl.rs#L928-L954) · [保存回执](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/database/RoutineDesigner.tsx#L607-L610)

### 3. 升级后识别不到 v1.7.10 已连接的加密同步库

旧版本从 `app_settings`（`settings_key = 'connection-folder'`）读绑定，并在目录中使用 `library-*`、`revision-*`、`server-revision-*`、`extra-revision-*` 文件。主干的同步入口只读新建的 `sync_folder_binding`，未把旧绑定及钥匙串关系迁入（`prepare_factory_reset` 与断开连接也会漏清旧钥匙串条目）。目录扫描也只按新 `manifest-`、`delta-` 和 `checkpoint-` 格式识别文件。已有用户升级后会看到未连接，在原路径重新设置时可能建立一套新库。旧本地记录及旧文件仍在，但未读取的远端历史无法经新流程继续同步，混合版本设备会分流。

实现可恢复的旧库迁移：在目录扫描中识别旧版 `library-*.nodalconnections` 并阻止同路径误建新库；当 `sync_folder_binding` 为空时读取旧 `app_settings` 绑定并展示升级引导；迁移时验证原口令、吸收未读旧 revision 与本地 outbox、保留 `links`（`origin_id`）映射避免多端重复，若同目录已有其他设备升级出的同 ID v2 manifest 则直接接入而非另建新纪元，并在重置/断开时一并清理旧钥匙串条目。[旧绑定读取](https://github.com/akz142857/NodalStudio/blob/v1.7.10/apps/desktop/src-tauri/src/connection_sync/folder.rs#L186-L194) · [新绑定读取](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/folder.rs#L233-L240) · [新格式目录扫描](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/envelope.rs#L259-L314)

### 4. 轮换同步库密钥会清理尚未纳入检查点的远端更新

复核确认存在四条数据丢失路径：(1) 暂停同步的设备执行轮换时，前置同步（及轮换后同步）直接短路返回，轮换仍用陈旧本机状态生成新纪元检查点并删除旧纪元增量；(2) 活跃设备单次扫描受 `MAX_FILES_PER_CYCLE`（500）截断，未读完的文件同样返回 `Ok` 且无告警；(3) 前置同步与 `gc_old_epochs` 的二次目录扫描之间存在 TOCTOU 窗口，期间云盘落盘的对端增量会被盲删；(4) `gc_old_epochs` 还会不分纪元、不检查是否已吸收地清理所有含 `lib_tag` 的 `conflict_copies`。

修复应：禁止暂停、存在未读完批次（`has_more_files`）、等待下载、待发送或损坏忽略文件时执行轮换；写入新 manifest 前二次校验目录中不存在未吸收的旧纪元增量/检查点；`gc_old_epochs` 仅按明确已纳入新检查点的增量/检查点/冲突副本集合定向清理，并补齐双设备交错写入、暂停与轮换测试。[暂停分支](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/folder.rs#L961-L975) · [轮换前置条件](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/folder.rs#L2799-L2833) · [旧纪元清理](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/envelope.rs#L712-L739)

### 5. Agent 写步骤没有绑定到用户批准的计划版本

L2 的只读计划会自动进入已批准状态。通过 `nodal_plan_upsert` 增加写步骤或修改步骤模式、指派角色、目标与约束后，仍会继承原有的 `approved: true`（且旧步骤状态/指纹也会被错误沿用）。派发端只在传入且能查到 `planId` 时检查批准字段，省略或传无效 `planId` 可直接绕过，且不校验 `stepId`、步骤模式、角色、工具、`repo_key`、`worktree_path` 与批准版本；在 L1 下虽仍有单步弹窗拦截，但 `step.state = "running"` 与 `attempt += 1` 会在人类批准前提前写入。

在 L1/L2 按不可变计划版本快照（绑定 `repo_key`、`worktree_path`、批准来源 `approved_by_human` 与各步骤定义）核验写执行；关键计划内容变化时递增版本并撤销批准、重置变更步骤状态；L2 自动批准的只读计划不可免审升级为写计划；写派发必须提供有效且匹配的 `planId`/`stepId`，并将状态置为 `running` 移至 L1 审批通过之后。[计划更新](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L1236-L1264) · [派发校验](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L1549-L1572)

### 6. Agent 验证与只读步骤在部分引擎上可以修改工作区

`Verify` 步骤与 `Write` 步骤使用相同的 `sandbox_mode = None`，直到子进程退出才通过指纹识别写入（且未持有 `worktree_write_locks`，可能与并发只读步骤竞争）。在引擎启动参数层，`Opencode` 和 `Antigravity` 完全忽略 `extras.read_only`，导致不仅 `Verify`，连 `ReadOnly` 步骤与 Lead 自身的只读编排回合在这两个引擎上都没有执行前只读约束；`ClaudeCode` 也仅传 `--permission-mode plan` 而未禁用编辑类工具。

只读和验证步骤（及 Lead 只读回合）应在执行前强制只读：将 `Verify` 映射为 `read_only`，为 `ClaudeCode` 叠加 `--disallowedTools Edit,Write,NotebookEdit`，对无法在启动前强制只读的引擎（`Opencode`、`Antigravity` 除非具备已验证的只读隔离配置）fail-closed 拒绝只读/验证模式并在花名册中标注能力，同时保留指纹检查作为附加审计。[模式映射与执行](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L1686-L1730) · [引擎启动参数](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_cli_driver.rs#L286-L406)

### 7. 同步会把未发布的本机修改与本地删除当作已同步

设备 A 在共同基线上有未发布编辑或本地删除。以下两条 `NoOp` 分支均会丢弃待发布变更：(1) Case 2：设备 B 将条目改后又改回原值，合并引擎返回 `NoOp` 保留本地内容；(2) Case 2b：A 收到早于本地 head 的旧压缩检查点，合并引擎同样返回 `NoOp`。调用方 `folder.rs` 在处理 `NoOp` 时把本地当前内容（或删除态 `base_deleted = true, local_ref_id = None`）直接覆写进 `base_payload`，导致后续出站差异检测把本地编辑与本地删除全部视为已同步而永不发送。

合并结果应明确区分「远端与本地已一致（`NoOp`）」与「仅保留本地待发布变更（`KeepLocal`）」。后者保留原有 `base_payload`/`base_deleted`/`local_ref_id`，Case 2 仅推进 `base_rev`/`head_rev`（使出站成为基于 B 最新修订的快进提交），Case 2b 则保持原基线不变，确保本地编辑与删除都能正常出站。[合并结果](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/sync-engine/src/merge.rs#L548-L574) · [应用结果](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/folder.rs#L1208-L1237) · [出站差异](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/folder.rs#L727-L747)

### 8. Agent 默认附加的数据库上下文及多处原生入口绕过组织远端 AI 禁令

Agents 中 `includeLocalContext` 默认开启，会自动拼入当前库的表名、常用表与 JOIN 摘要并传给原生 CLI。CLI 启动入口（`agent_cli_driver.rs`）读取无来源的设置且只拦截完全离线，而 `settings-model` 只在传入 `source` 时才应用组织策略 `allow_remote_ai=false`。复核还发现三处同类策略缺口：`agent_models.rs` 的 `ensure_remote_allowed` 直接读原始 `app_settings` 绕过了 `force_offline` 与 `allow_remote_ai`；`agent_tools.rs` 的 `launch_native_agent_tool` 完全未校验离线或组织策略；`AgentSessionTerminal.tsx` 仅检查 `offlineMode`。

修复应在 `settings-model` 中无论是否传入 `source` 都暴露全局远端 AI 组织策略状态；在后端提供统一的 `ensure_remote_ai_allowed(store, database_source_id)` 校验并接入 `agent_cli_driver`、`agent_models`、`agent_tools`（带数据库上下文时绑定 `database_source_id` 校验项目与来源 AI 权限）；前端同步执行策略禁用并在发送前明确展示实际附带的数据库元数据（默认改为显式勾选或提供清晰可控的附件摘要）。[默认上下文](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/agents/agent-db-context.ts#L24-L30) · [提示词拼装](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/agents/AgentsWorkspace.tsx#L1449-L1453) · [启动限制](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_cli_driver.rs#L889-L896) · [模型入口绕过](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_models.rs#L498-L515) · [策略应用](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/settings-model/src/lib.rs#L911-L917)

### 9. 第三方声明清单过期并存在 4 项缺口，拦截 Mac App Store 构建并影响全渠道包

MAS 构建脚本在签名前校验第三方声明，且全桌面渠道（macOS 直装、MAS、Windows）均直接内嵌 `docs/legal/THIRD_PARTY_NOTICES.txt`。锁文件新增 Candle、Safetensors、目录监听、搜索组件与 `unicode-normalization` 等依赖后，仓库内声明未同步更新。执行 `python3 -B Scripts/generate_third_party_notices.py --check` 直接报错 `Stale notices: THIRD_PARTY_NOTICES.txt`；重新解析 812 个依赖后确认存在 4 项缺口：`candle-nn@0.11.1`、`objc2-core-services@0.3.2`、`pulp-wasm-simd-flag@0.1.1`（发布包未附带工作区根目录许可证文件）及内部工作区包 `@nodalstudio/agent-renderer@1.0.0`（npm 遍历未像 Cargo 那样跳过仓库内第一方工作区包且未声明 license）。此外 CI 未运行该门禁检查。

补齐 3 个上游 crate 的可追溯许可证文本与 SHA-256 清单条目，为 `@nodalstudio/agent-renderer` 声明许可证并在脚本中按第一方工作区包排除（仍递归其第三方依赖），重新生成清单并通过 `--check` 与单测，同时将该检查加入 CI。[新增依赖](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/Cargo.toml#L15-L64) · [构建门禁](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/Scripts/build_macos_appstore.sh#L511-L521) · [清单检查](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/Scripts/generate_third_party_notices.py#L57-L117)

## P2 需要修复的回归

| 发现 | 影响和处置 |
| --- | --- |
| 父服务器与子库安全配置的传播与后端守卫不一致（原 P1 #2 修订降级） | 经核实前端 UI 已通过 `isSavedConnection` 过滤子库，用户无法在 `ConnectionPanel` 中独立修改子库配置（原报告 UI 前提不准确，故降级为 P2）。但后端存在两处真实缺口：(1) `save_data_source_using` 与 `open_database` 仍会在父级仅改名或重开子库时无条件覆盖子库已有更严格防护；(2) `write_guard.rs` 与 `commands/query.rs` 仅检查子库自身而未像前端那样合并父服务器的 `read_only_lock` 和 `Production` 标记。应引入显式继承/覆盖标记避免改名或重开降级子库，并在后端写守卫中统一按父子有效防护执行。[父配置传播](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/lib.rs#L1125-L1177) · [重开子库](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/database_server.rs#L372-L455) · [写守卫](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/write_guard.rs#L198-L229) |
| 受控 SQL 的显式事务回执可能显示成功，写入实际未持久化 | 应用只跟踪自己开启的事务，MySQL 与 PostgreSQL 均受影响。显式开始事务、更新后省略 `COMMIT`，或执行 `BEGIN; UPDATE ...; ROLLBACK;`、或 `SET autocommit = 0` 后，连接关闭自动回滚，回执却报告影响 N 行且 `rolled_back: false`。应在执行前拒绝未闭合显式事务与 `SET autocommit = 0`，并在返回前探测服务端实际事务状态、对显式 `ROLLBACK` 批次如实上报 `rolled_back: true`。[MySQL 执行与回执](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/write_sql.rs#L398-L432) · [PG 执行与回执](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/crates/query-engine/src/write_sql.rs#L650-L685) |
| 大笔记或多个待发条目会卡住同步队列 | 所有待发条目共用一个 4 MiB 批次，超过限制时整批失败并反复重试阻塞其余类型。应按序列化大小将待发项配对其状态分批打包并逐批原子提交，单条超限跳过并独立报错（不阻断其余条目）。另需注意检查点 16 MiB 上限。[出站打包](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/folder.rs#L1491-L1515) · [包大小检查](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/connection_sync/envelope.rs#L464-L483) |
| 切换离线后，正在下载的语义模型还能发起后续请求 | 下载流程只在启动前读取一次静态离线标志，切换离线后文件循环与镜像重试仍继续发出请求。复用 `AppState::subscribe_offline()` 在 `tokio::select!` 中取消在途下载，并在安装切换前复核离线状态，取消后恢复为未安装/空闲态而非错误回退态。[入口与安装](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/local_semantic_pack.rs#L1154-L1218) · [文件下载循环](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/local_semantic_pack.rs#L792-L881) |
| 语义包下载完成后，当前快照可能失去语义召回 | 前端 `completedSyncs` 仅按来源和快照缓存，且 `listenForSemanticStatus()` 未挂载到 `App.tsx` 根部（仅在设置页打开时监听且未触发重建）；服务端切换模型后读取新模型向量得 0 行还会缓存空作用域。应在根组件监听状态变更按 `modelId` 失效并触发重建，服务端在新模型就绪前不缓存空作用域并回退查询已有内置向量。[前端同步缓存](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/platform/local-semantic.ts#L140-L162) · [模型切换](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/local_semantic_index.rs#L2327-L2350) · [向量读取](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/local_semantic_index.rs#L3015-L3032) |
| Agent 委派事件可能把 CLI 会话绑定到另一工作树 | 同仓库从工作树 A 切到 B 时，`delegation_started` 与 `delegation_completed` 均读取当前 `workspaceScopeKeyRef`，导致延迟事件与流式 `session` 事件将 A 的 CLI 会话 ID 写进 B。应在 `AgentOrchestratorEvent` 附带 `worktree_path`，前端统一按事件原作用域键写回。[开始事件](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/agents/AgentsWorkspace.tsx#L688-L704) · [回执保存](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/agents/AgentsWorkspace.tsx#L748-L764) · [续接请求](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/agents/AgentsWorkspace.tsx#L1523-L1529) |
| Agent 剩余步骤未完成或专家验收不通过时也可标记目标检查通过 | `nodal_task_verdict` 仅拒绝 `failed` 与契约违规，对 `pending`/`running`/`blocked` 放行；不检查 `plan.approved`、专家输出中的 `VERDICT: FAIL`/`REQUEST_CHANGES`、`"unavailable"` 指纹以及 `verifiedCriteria` 完整通过。应要求全部步骤完成且新鲜、计划处于已批准版本、专家结论为正且全部验收标准具备非空证据并通过。[结项检查](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L2016-L2090) |
| Agent 退出或重启后可能留下无法处理的审批与陈旧计划状态 | 原生上下文移除与请求取消时不清理 `pending_decisions`，`resolve_decision` 忽略通道发送失败仍返回 `Ok(true)`；前端响应返回 `false` 时不清理本地状态，重启恢复时仅标记审批已处理却保留 `awaiting_approval`/`in_progress` 计划与 `running` 步骤，且 `planStatusLabel` 在未批准时忽略 `draft`/`interrupted`。应按上下文取消并广播中断状态，修复发送返回值、重启降级和状态标签优先级。[原生上下文清理](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L376-L392) · [决策投递](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs#L479-L499) · [前端恢复与标签](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/agents/agent-orchestration.ts#L205-L216) |
| Agent 的「发送到终端」可能把预填内容交给正在运行的前台 CLI | 复用条件只检查本地运行态和目录，即使多行依赖的 `?2004h` bracketed paste 在 `vim`/`claude`/`codex` 等 TUI/REPL 中也会开启。应基于已有 OSC 133 与正常缓冲区状态暴露 `isAtShellPrompt()`，仅在已确认处于空闲 shell 提示符时复用，其余情况（含无 OSC 133 集成的 shell）打开独立终端标签。[会话复用](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L143-L175) · [输入处理](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/terminal/TerminalPane.tsx#L661-L670) |
| CLI 运行中，命令内换目录后输出的相对路径无法打开 | zsh `chpwd` 已发出 OSC 7 新目录报告，前端仍清空整个在途命令的 `cwd`（备用缓冲区下还会破坏 `liveCwdAt`）。应按报告光标位置记录目录分段以支持 `cd B && ...` 与在途 CLI 切目录，同时保留无钩子 `cd -q` 的歧义保护。Windows PowerShell 及 bash/fish 当前无内置同等 shell 集成，需单独跟进。[zsh 目录钩子](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/terminal/shell-integration.zsh#L21-L42) · [前端处理](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/terminal/terminal-command-history.ts#L128-L133) · [相对路径入口](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/frontend/src/components/terminal/TerminalPane.tsx#L121-L131) |
| 已保存的 Ops SSH 旧凭据需要重录，升级时缺少专项提示且部分路径静默失败 | `v1.7.10` 保存明文密码或私钥口令，主干只读目标绑定 JSON 并将旧凭据折叠为 `None`。不仅密码型隧道会报通用的「先保存密码」，启动自动重连（`ops/mod.rs`）还会完全静默失败，加密私钥口令与 SSH 终端也会丢失专项提示。应保持严格目标绑定安全策略，在凭据层区分 `LegacyUnbound`/`BindingMismatch`/`Missing`，在隧道、自动连接、测试连接、SSH 终端及主机列表/编辑弹窗中明确提示重新确认并绑定旧凭据。[旧保存格式](https://github.com/akz142857/NodalStudio/blob/v1.7.10/apps/desktop/src-tauri/src/ops/credentials.rs#L21-L36) · [新读取格式](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/ops/credentials.rs#L106-L149) · [隧道错误](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/ops/tunnel.rs#L553-L570) · [自动重连](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/src/ops/mod.rs#L246-L253) |

## 验证记录与发布前验收

| 验证项目 | 结果 |
| --- | --- |
| 固定主干快照上的终端与 Code 既有前端测试 | 3 组，120 项通过。包含终端 Markdown 关闭后还原滚动位置和 Git 批量操作的前端路径。 |
| 固定主干快照上的终端与 Git 原生测试 | 终端 13 项、批量暂存 5 项通过。包含管理式 zsh 的在途命令路径，以及稀疏检出、子模块和工作区文件保留。 |
| 在途命令切换目录的 xterm 验收 | 1 条新验收断言失败。在隔离快照中复现，无产品代码提交。 |
| 数据库 | 查询引擎单测 69 项通过，前端 5 组 81 项通过。隔离 MySQL 5.7 另验证非事务表的部分写入、显式事务回执和例程重建丢失授予权限。 |
| 同步、笔记和搜索 | 同步引擎 18 项、桌面同步 22 项、前端 5 组 30 项通过。独立测试确认对端修订恢复旧值时会返回 `NoOp`。双设备云盘、v1.7.10 实机升级和 Tauri 运行时切离线仍待验证。 |
| Agent、渲染器、Query 草稿、图导出与快捷键 | 6 组前端测试 61 项通过。编排 Rust 相关测试 4 项通过，1 项需真实 CLI 的测试被显式跳过。 |
| 渲染器规范与 Mac App Store 构建前置检查 | 渲染器规范与源码一致，通用 MAS 合规测试 9 项通过，声明清单脚本单测 4 项通过。独立的声明清单检查失败，见 P1 第 9 项。 |
| PR #12 的合并前检查 | PR、push 及 Windows 安装包的 16 项检查全部通过，包括 Windows 安装、启动、持久化和卸载。[Windows 记录](https://github.com/akz142857/NodalStudio/actions/runs/47284089101/job/144876453519) |
| 合并提交触发的主干检查 | 2026-12-04 15:22（新加坡时间）查询时 6 项通过，Rust、macOS 构建、Windows 测试包 3 项正在运行；当前 CI 尚未纳入第三方声明清单与渲染器规范检查。[主干 CI](https://github.com/akz142857/NodalStudio/actions/runs/47287255385) · [主干 Windows 测试包](https://github.com/akz142857/NodalStudio/actions/runs/47287255388) |

修复后的发布候选应重新跑这些用户路径：

1. 用已有 `v1.7.10` 数据目录升级。核对双设备加密同步、暂停及轮换，保留升级前后的独立数据副本。分渠道验证 macOS、Windows 的安装与升级，覆盖旧 SSH 隧道重新绑定。
2. 使用测试库验证子库只读、生产高风险确认、事务表与非事务表的失败回执，以及 MySQL 例程更新后调用者授权。
3. 用已安装 CLI 验证不同自治级别的写入审批、只读和验证约束、跨工作树回执归属。终端实测运行中相对路径、系统默认浏览器和 Markdown 关闭后的滚动位置。
4. 在 P1 全部关闭后统一更新目标版本及各渠道构建号（当前固定提交中 `tauri.conf.json`、`Cargo.toml`、`package.json`、`apps/frontend/package.json`、`apps/desktop/package.json` 仍为 `1.7.10`，`tauri.appstore.conf.json` 的 `bundleVersion` 仍为 `9`）。后续发布需要候选包自己的签名、公证和升级证据。[版本声明](https://github.com/akz142857/NodalStudio/blob/bce2f9568abcac872dc8f19a97edc50bfbf08984/apps/desktop/src-tauri/tauri.conf.json#L1-L7)
