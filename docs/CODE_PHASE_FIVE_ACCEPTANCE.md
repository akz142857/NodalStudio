# Code 第五阶段验收记录

本轮基于 `main` 的 `ebff7e0d`，对应[实施方案](plans/CODE_PHASE_FIVE.md)。验收对象是本地开发版本。PR 由用户在 GitHub 合并，发布与远端交付单独处理。

## 复核路径

| 操作 | 预期结果 | 限制与异常处理 |
| --- | --- | --- |
| 在任务详情、顶部任务栏、Agents 和交付检查查看同一个 PR | 按当前提交合并 check runs 与 commit statuses。成功、失败、取消、等待、跳过、中性和未知分别处理。 | 离线缓存、部分分页、源错误、旧提交和空列表均不能证明全部通过。304 需覆盖 PR 和两个检查来源。必需检查与全部检查分开显示。 |
| 在 PR 详情展开讨论和合并条件 | 核对账号、提交、草稿、审批、冲突、必需检查和未解决讨论。可回到原讨论或原提交的文件行。 | 每次至多读取 40 个讨论串、每串 20 条评论、100 项检查上下文。标明不完整的结果。左侧删除行不映射到当前文件。规则不可见时由 GitHub 确认。 |
| 回复讨论、提交审查意见或解决讨论 | 先预览再确认，发送前重新核对身份、版本、目标和权限，成功后刷新。审查意见类型为 `COMMENT`。 | 不代为批准或合并。目标变化时保留输入供复制。回执不明时提示核对 GitHub，禁止自动重发。 |
| 在交付检查或 PR 详情打开失败作业 | 按需查询对应作业和失败注解，显示步骤、问题类别、路径及行号。没有行号时可作为任务级反馈。 | 最多 16 个失败步骤，检查前 30 条注解，草稿最多引用 5 条。跳过原始日志，过滤作业标签，不将诊断 URL 参数带进草稿。缺失信息时可打开 GitHub。 |
| 选择反馈 → 预览草稿 → 交给 Agent → 查看改动 → 接受、退回或重开 | 在同仓、同分支、同提交的干净可写工作树创建修复轮次。实际发送时再次核对反馈、任务和目录。逐项验收并沿用测试证据。 | 单批最多 20 条反馈、20,000 个字符。只读审查、跨仓、过期、已解决与已重跑失效的来源均不可派发。验收修复不会关闭远端讨论。恢复未发草稿时按账号和来源重新读取，轮次索引只保存引用及摘要。 |
| 从冲突文件打开三方视图 | 对照共同祖先、双方与当前内容，按块选择或手工编辑。预览确认只写所选文件及索引，合并保持打开。 | 支持不超过 256 KiB 的常规 UTF-8 文本冲突。改删、过滤器、二进制、符号链接等不支持的类型保留给外部处理。索引写入失败时恢复原文件，遇并发编辑保留用户内容和备份。 |
| 合并后打开收尾预览 | 核实合并提交、目标分支和实际远端，分步切回并快进目标分支、移除受管工作树和分支。远端删除单独确认并校验预期 SHA。仅归档唯一匹配的已完成任务。 | 发现占用、未保存或未跟踪内容、忽略文件、嵌套仓库、提交变化和不同推送地址均保留。squash 或 rebase 后不能证明原提交可达时保留分支。中断后刷新重新计算可执行步骤。 |

## 独立评审

实施前的两项阻断涉及冲突写入顺序与受管工作树中的额外文件。方案加入索引锁、写入失败恢复、并发编辑保护和工作树文件核验，经独立复审后实施。交叉审查中还修正了讨论输入在刷新时丢失、过期检查、窗口切换和窄窗口布局问题。

最终独立审查提出的三项 P1 已修复，并通过对实现及回归用例的独立复核。

1. 预览后任务重新绑定。队列实际分派和草稿恢复重新检查目录、任务 ID、修订、开发模式与关联 PR。无任务草稿不能改投后来绑定的任务。
2. Git 已移除工作树，但本地记录未写完。刷新后提供单独确认的“修复记录”，仅清理匹配预览版本的绑定。目录复现、注册仍在或任务已换绑时保留记录。
3. 同一提交的新失败被迟到的旧成功覆盖。详情与轮询按账号、主机、仓库和 PR 共用请求序号，测试覆盖相同时间戳下的两种逆序。

## 验证环境

- **真实 Git 与本机存储**。临时仓库和裸远端覆盖冲突、其他暂存项保留、索引锁、并发编辑、正常合并、历史改写、推送地址差异、远端新增提交、工作树占用和记录恢复。未用当前开发仓库演练删除。
- **真实 GitHub 只读**。使用当前仓库的 PR #96 和 #9 核对 GraphQL 查询。前者返回 25 项检查上下文，后者返回 14 个讨论串，其中 9 个已过时。写操作、丢失回执、失败作业与权限变化使用本机模拟响应。接口参照 [GitHub GraphQL](https://docs.github.com/en/graphql/reference)、[检查运行](https://docs.github.com/en/rest/checks/runs) 和 [Actions 作业](https://docs.github.com/en/rest/actions/workflow-jobs)。
- **Chromium**。在真实前端组件中注入合成 PR 和桌面接口，分别走查讨论与确认、冲突预览、失败诊断与修复、收尾中断与恢复。覆盖中英文、明暗主题、键盘、焦点和长路径。窗口包括 1220×780、1100×760、810×650、430×600 和 385×475，极窄尺寸用于局部布局压力测试。
- **macOS WKWebView**。在临时原生窗口加载本地构建，走通交付检查、诊断、生成草稿、修复轮次、接受与重开。桌面接口、Agent 响应和对应文件变化均由夹具提供。
- **未覆盖**。未在真实 GitHub 写评论、解决讨论、合并或删除分支，未调用付费 Agent，未做签名安装包、Windows、Linux 或远端 CI 验收。各段分别验证，未跑真实远端的全流程。独立时间线、批量 PR 操作及新增后台通知留待后续评估。

## 结果与复测

**本地开发验收通过。** 本轮独立评审列出的 P0、P1 均已关闭。下表只计最后一次综合回归，不重复累计独立复测。

| 范围 | 通过 | 默认跳过 | 说明 |
| --- | ---: | ---: | --- |
| 前端 | 1,152 | 4 | 107 个文件全部通过，覆盖 Code、Agents、GitHub、工作区、数据库界面与国际化 |
| 桌面端 Rust | 567 | 20 | 另有 457 项未纳入筛选 |
| 快照存储 | 196 | 2 | 库级测试，含流程占用、任务解绑和历史兼容 |

TypeScript、变动文件 ESLint 和 Stylelint、Vite 生产构建、Rust 格式、差异空白检查通过。快照存储库级 Clippy 及桌面端三个配置的全目标 Clippy 均按警告即错误通过。Vite 仍提示部分产物超过 500 kB，jsdom 提示部分 Canvas API 未实现。视觉检查使用浏览器及原生 WebView。

前端初次回归发现旧测试将缺失证据或冷缓存视为成功，已更新预期并补充反例。并发编译期间已有 Agent 会话用例 `session_lease_streams_once_and_drops_on_other_writer` 一次失败，单独连续运行 3 次及降低并发后的整组回归通过。未修改该用例，波动原因未确定。

在仓库根目录运行以下命令。原生测试需要临时目录、Git、子进程与本机回环服务。

```sh
cargo fmt --all --check
cargo test -p nodalstudio-desktop --lib --locked --offline -- --test-threads=3 \
  code_verification:: code_view:: sqlite_source:: table_row_counts:: commands::query:: \
  commands::code_graph:: local_code_graph:: local_adaptation:: change_review:: github:: \
  commands::agent_orchestrator_mcp:: docs:: desktop_menu:: agent_cli_driver:: pipeline:: local_agent_sessions::
cargo test -p snapshot-store --lib --locked --offline -- --test-threads=3
cargo clippy -p snapshot-store --lib --locked --offline -- -D warnings
for feature in updater-smoke-test mac-app-store code-extensions; do
  cargo clippy -p nodalstudio-desktop --all-targets --locked --offline --features "$feature" -- -D warnings || exit 1
done
```

前端回归使用本地依赖，生产构建输出到独立临时目录。

```sh
cd apps/frontend
node_modules/.bin/tsc -b --pretty false
node_modules/.bin/vitest run --maxWorkers=3 src/components/code-view src/components/agents \
  src/components/github src/lib/github-sync src/components/code-graph src/App.navigation.test.tsx \
  src/App.capabilities.test.tsx src/App.agent-reset.test.tsx src/App.i18n.test.tsx \
  src/platform/workspace-records src/i18n src/components/ConfirmQuitShortcut \
  src/components/database/DatabaseWorkbench.test.tsx src/components/InspectorPanel.test.tsx src/platform/code-graph
node_modules/.bin/vite build --outDir "$(mktemp -d)/prod"
```
