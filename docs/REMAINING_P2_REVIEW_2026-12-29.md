# 初始评审剩余 P2 修复与深度复审

2026-12-29 · `fix/review-p1-data-integrity` · [初始报告](DEEP_CODE_REVIEW_2026-12-29.md)

## 结论

初始报告中的 R08–R18 共 11 项均已修改并补充回归。复审中确认的问题已在本轮修正。在下列范围内，未发现仍可复现的 P0、P1 或 P2。R08 仅完成本地模拟和 Windows 专用测试代码，原生结果仍待 Windows CI 确认。

**上线顺序**　先更新 Cloud API，再发布桌面客户端。新客户端把集合范围纳入指纹。旧服务端会忽略该字段，重算指纹后拒绝请求。桌面端保留队列并提示检查服务版本。新服务端接受没有范围声明的旧包，保留缺失条目。旧客户端不能表达完整集合的删除操作。

## 范围与方法

- `HEAD` 和本地 `main` 的合并基点均为 `088bc055d7cb8b82d2c167b57bd31e100d93ae14`。开始时已有 89 个已跟踪文件修改、19 个未跟踪文件。用当时的工作区快照和 Git 差异区分本轮修改，未重置之前的修复。
- 本轮涉及 54 个已有文件和 8 个新增实现、测试或配置文件，另有本报告。包含与上一轮重叠的 15 个文件。原有四份评审报告内容未变。无暂存、提交或推送。
- 主代理和三名子代理分工实现，再交叉检查。沿界面入口、桌面命令、持久化、回包与恢复路径追踪。重点核对切换目录、请求迟到、重复确认、部分失败、旧版数据及未选择的同步类别。使用临时文件、真实 Git 工作树、SQLite 和回环 HTTP 夹具，不读取真实团队数据。
- 同一组 6 个前端用例在本轮开始前的快照上 5 失败、1 通过，修复后 6 通过。差异涉及下游误计为调用者、150 项复制剪切、隐藏文件打开与恢复、保存冲突提示。循环调用用例在两版均通过。过滤掉的 73 项没有计入该对照结果。

## 逐项核验

| 编号 | 修复与行为边界 | 关键回归证据 |
| --- | --- | --- |
| R08 | [Windows 替换](../crates/windows-fs/src/lib.rs#L26)保留实际被替换的文件。[保存后校验](../apps/desktop/src-tauri/src/text_file.rs#L165)同时核对新内容、旧内容和只读属性。检测到并发写或无法判定结果时，保留同目录 `.nodal-doc-*` 恢复文件，阻止自动重试。 | [中途改写及部分失败](../apps/desktop/src-tauri/src/text_file.rs#L329)、[Code 迟到监听](../apps/frontend/src/components/code-view/code-edit-store.test.ts#L66)、[Docs 冲突保留](../apps/frontend/src/components/docs/session.test.ts#L293) |
| R09 | [本地评审](../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx#L4780)、[模型变更](../apps/frontend/src/App.tsx#L3853)、[表结构检查器](../apps/frontend/src/App.tsx#L4081)都传活动会话 ID。请求键含分支、HEAD、暂存区版本。[项目解析](../apps/desktop/src-tauri/src/code_view/review.rs#L252)区分保存授权与活动会话，登记丢失时不会把新目录交给 MCP。 | [真实工作树切换](../apps/desktop/src-tauri/src/code_view/review.rs#L3961)、[丢失登记](../apps/desktop/src-tauri/src/code_view/review.rs#L4067)、[同会话切分支](../apps/frontend/src/components/code-view/CodeReviewWorkspace.test.tsx#L754)、[两入口分析、导入及旧点击](../apps/frontend/src/App.changes.test.tsx#L76) |
| R10 | [Git 基础索引](../apps/desktop/src-tauri/src/local_code_graph/overlay.rs#L557)按记录的提交读取。未提交和未跟踪文件只进入各自工作树的覆盖层。[旧缓存迁移](../apps/desktop/src-tauri/src/local_code_graph.sql#L70)按快照清理旧表引用和数据库绑定，保留符号、调用边及库版本。首次提交后跳过无基准的 SCIP。 | [双工作树与重启](../apps/desktop/src-tauri/src/local_code_graph.rs#L2381)、[首次提交](../apps/desktop/src-tauri/src/local_code_graph.rs#L2457)、[旧缓存](../apps/desktop/src-tauri/src/local_code_graph.rs#L2507)、[Tier 0 换快照](../apps/desktop/src-tauri/src/local_code_graph.rs#L2592) |
| R11 | [调用者统计](../apps/frontend/src/components/code-graph/CodeReviewCrossLayerImpact.tsx#L22)从改动根节点逆向遍历 `calls` 并去重。保留下游影响表，排除只被调用的函数。 | [上下游分离](../apps/frontend/src/components/code-graph/CodeBlastRadiusSection.test.tsx#L776)、[循环调用](../apps/frontend/src/components/code-graph/CodeBlastRadiusSection.test.tsx#L849) |
| R12 | [目录分页](../apps/desktop/src-tauri/src/docs/tree.rs#L93)保留 128 行渲染窗口，选择时每批最多取 4,096 条路径。[收集路径](../apps/frontend/src/components/docs/tree-selection.ts#L5)核对版本、顺序、总数和重复路径。复制剪切等待选集完整，目录变化取消旧选择。 | [首屏、中间页及跨页 Shift](../apps/frontend/src/components/docs/Tree.test.tsx#L50)、[150 项复制剪切](../apps/frontend/src/components/docs/DocsWorkspace.test.tsx#L801)、[同数量改名](../apps/desktop/src-tauri/src/docs/tree.rs#L374) |
| R13 | [目录枚举](../apps/desktop/src-tauri/src/docs/files.rs#L568)和[文档会话](../apps/frontend/src/components/docs/session.ts#L55)支持点前缀文件与嵌套目录。隐藏后移除不可见选项，保留已打开标签。继续拒绝 Git 元数据、内部临时文件及非法路径，后台搜索仍排除隐藏文档。 | [目录开关与保留路径](../apps/desktop/src-tauri/src/docs/tree.rs#L296)、[嵌套草稿恢复](../apps/frontend/src/components/docs/session.test.ts#L59)、[关闭开关](../apps/frontend/src/components/docs/DocsWorkspace.test.tsx#L816) |
| R14 | [主机状态](../apps/desktop/src-tauri/src/ops/tunnel.rs#L283)在锁内递增版本。事件、命令和主机列表刷新使用同一版本。[迟到回复](../apps/frontend/src/components/terminal/ops/ops-store.ts#L234)在任一端缺少版本时还会核对请求开始时的状态。 | [四种版本组合、活动规则与探测结果](../apps/frontend/src/components/terminal/ops/ops-store.test.ts#L58)、[独立连接不中断](../apps/desktop/src-tauri/src/ops/tunnel.rs#L1566) |
| R15 | [构建上传包](../apps/desktop/src-tauri/src/lib.rs#L2096)只有在开启个人布局时才读取默认画布坐标、尺寸和固定状态。视口始终留在本地。团队共享的画布设置独立处理。 | [个人与共享开关四种组合](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L102) |
| R16 | [服务端](../apps/cloud-api/src/lib.rs#L586)区分完整集合、未启用类别和旧协议。[本地事务](../crates/snapshot-store/src/lib.rs#L2400)核对来源、基线及相关记录后一起写入远端内容、版本和队列回执。只对双方启用且明确完整的列表应用删除，保留设备私有布局。[重新启用](../apps/desktop/src-tauri/src/cloud_sync.rs#L59)时重新核对远端状态。 | [删除后再组包](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L151)、[跨来源冲突及回滚](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L197)、[旧包兼容](../apps/cloud-api/src/lib.rs#L1186)、[重新开启后阻止空列表覆盖](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L631) |
| R17 | [冲突审阅](../apps/frontend/src/components/settings/CloudProjectSync.tsx#L85)展示双方注释和领域差异，用户逐项选择并确认其余内容。[同步逻辑](../apps/desktop/src-tauri/src/cloud_sync.rs#L489)重新读取远端，用两端指纹、版本、设置和事件 ID 校验选择。二次冲突会重新审阅，丢失回执可核对已提交内容。 | [双方混合选择及新增事件](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L367)、[二次冲突](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L503)、[回执丢失](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L534)、[切换目标与迟到回复](../apps/frontend/src/components/settings/CloudProjectSync.test.tsx#L133) |
| R18 | [导出](../apps/desktop/src-tauri/src/commands/backup.rs#L380)、[预览和恢复](../apps/desktop/src-tauri/src/commands/backup.rs#L339)共用 100 MiB 上限。落盘、同步、重读校验后再原子替换。写入或校验失败时原备份不变，拒绝覆盖只读文件及符号链接。 | [边界与往返](../apps/desktop/src-tauri/src/commands/backup.rs#L596)、[100 MiB 写入器](../apps/desktop/src-tauri/src/commands/backup.rs#L634)、[部分失败](../apps/desktop/src-tauri/src/commands/backup.rs#L670)、[同卷替换与清理](../apps/desktop/src-tauri/src/commands/backup.rs#L540) |

## 交叉复审后的处理

1. 保存项目 A 切到工作树 B 时，缺失或损坏的项目清单曾允许保存 ID 命中 B。现在保存 ID 必须有有效登记。分析结果跳转前还会核对当前会话，防止切换后点击旧路径。
2. 发布中关闭设置页或修改草稿时，迟到的成功回包曾无法刷新版本。[设置页](../apps/frontend/src/components/SettingsPage.tsx#L268)区分已保存配置、同步回执和草稿。同一目标提交成功后重载，保留后来输入的草稿。实际目标切换后丢弃旧回调。[草稿回归](../apps/frontend/src/components/settings/CloudProjectSync.test.tsx#L225)
3. 远端可只发布结构变更集。本机缺少它依赖的快照时，写入会违反外键约束。现在[跳过无法关联的变更集](../crates/snapshot-store/src/cloud.rs#L206)，保留其他同步结果并在发布界面提示。此时版本仍推进，不能据此推断该变更集已导入。[快照齐全与缺失两种情况](../apps/desktop/src-tauri/src/cloud_sync/tests.rs#L583)
4. [关系推断的忽略与恢复](../apps/desktop/src-tauri/src/commands/relationships.rs#L224)仅影响本地偏好及便携备份，团队包没有对应字段。停止为这两种操作新增上传任务。历史记录保留，待同步查询和统计不再把它们列为未完成上传。[队列计数与历史记录](../crates/snapshot-store/src/lib.rs#L4168)

## 验证结果

| 检查 | 结果 |
| --- | --- |
| Rust 工作区及文档测试 | `cargo test --locked --offline --workspace --no-fail-fast -j 4 -- --test-threads=4`，1,374 通过，40 忽略，0 失败。包含 10 项桌面云同步测试及独立 API 测试。 |
| 前端全量 | `pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=4`，310 个文件通过、2 个文件跳过，2,854 项通过、10 项跳过、0 失败。jsdom 未实现 Canvas 与部分文本测量接口，日志有相关提示。 |
| 前端静态检查与构建 | `pnpm typecheck`、`pnpm lint`（ESLint 与 Stylelint）及生产 Vite 构建通过。Vite 提示部分压缩后分块超过 500 kB。 |
| Rust 静态检查 | `cargo fmt --all --check` 通过。Clippy 对工作区所有目标及桌面端 `mac-app-store`、`updater-smoke-test`、`code-extensions` 三种独立配置使用 `--locked --offline -- -D warnings`，均通过。 |
| 脚本及变更检查 | Windows 打包脚本 3 项、发布脚本与验收运行器 49 项、Mac App Store 相关脚本 9 项通过。`git diff --check` 通过。 |

## 尚未实测的边界

- 在 macOS 上执行。Windows 使用替换夹具注入竞争与失败，新加的 [Windows CI](../.github/workflows/ci.yml#L79) 执行原生桥接包测试。本次未在 Windows 上运行整个桌面应用。100 MiB 测试实际写入限额计数器，文件往返和失败注入用缩小的同一限额执行。Mac App Store 同卷临时目录已在本机测试，未验证签名应用沙箱中的保存面板授权。
- 云协作用临时 SQLite、回环 HTTP 和组件测试覆盖。未部署新 API，未连接生产团队、真实系统钥匙串或外部 PostgreSQL、MySQL 服务。外部依赖测试可能提前返回，测试总数不能作为这些环境的验收结果。未实测多台物理设备或真实 SSH 网络故障。
- 共享布局开关不会上传个人坐标。关闭同步类别只停止本机发布该类数据，服务端仍保留此前已发布的内容。已导入的 SCIP 仍以导入时的提交为准，HEAD 前进后显示过期状态。
- 本轮聚焦上述 11 条用户路径及其直接调用方。未逐行复审其余模块，也未做真实大库压测、图形界面手工走查、签名打包或发布。
