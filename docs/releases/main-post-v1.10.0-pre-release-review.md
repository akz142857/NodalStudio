# Nodal Studio 发布前审查与专项验收

2026-12-31，新加坡时间。**暂缓正式发布。** 本轮已修复可复现问题，可以进入修复提交的跨平台验证。现有主干 Windows 测试失败，修复尚无 Windows 原生执行结果。尚未生成新版本发布包。

## 范围与证据归属

- 上一正式版 [v1.10.0](https://github.com/akz142857/NodalStudio/releases/tag/v1.10.0) 对应 `5bef7ba20910de3e52627940ec271289d609530c`。开始审查时本地工作区干净，`main` 与 `origin/main` 同步于 `c53ed6b4930cdb218a99e65ce7d167a3881cdc47`。
- [完整差异](https://github.com/akz142857/NodalStudio/compare/v1.10.0...c53ed6b4930cdb218a99e65ce7d167a3881cdc47) 覆盖 14 个提交、216 个文件，含文件树粘贴与选择 #91、SSH 会话与转发 #92、Code 第一至第五阶段 #93–#97。按数据丢失、错误交付、跨账户或连接串用、兼容性和恢复风险，分别审查文件与 Git、数据库、PR 协作等入口，再对修复差异独立复审。
- 以下本地结果针对主干加本次修复。GitHub 链接只证明对应远端提交。仓库版本和锁文件仍为 1.10.0，未变更依赖、发布版本或标签。

## 修复与反例

| 影响 | 复现与修复 | 回归依据 |
| --- | --- | --- |
| 工作树清理、刷新误删本地文件 | 只有忽略文件的工作树曾被判定为干净，刷新到跟踪同名路径的新提交可能覆盖本地文件。Code 和 Agent 清理都检查忽略项，刷新碰撞时保留旧 HEAD。暂停的 rebase、bisect 占用分支时阻止收尾。 | 临时 Git 仓库验证默认拒绝删除、独立的强制删除路径、保留主目录配置与链接目标、暂停变基和中断后修复。[工作树检查](../../apps/desktop/src-tauri/src/code_view/github_git.rs) · [收尾](../../apps/desktop/src-tauri/src/code_view/github_git/closeout.rs) |
| 文件树重命名覆盖并发创建的目标 | 两个写入者曾可同时报告成功。目标不存在时使用排他移动，保留原有大小写重命名路径。 | 重名竞争只允许一个成功，保留另一份源文件。Windows 新增同名拒绝、中文路径与跨目录测试，待原生执行。[文件操作](../../apps/desktop/src-tauri/src/code_view/files.rs) · [Windows 实现](../../crates/windows-fs/src/lib.rs) |
| Windows 工作树与冲突恢复 | Git for Windows 无法解析系统规范化路径的特殊前缀。仅将传给 Git 的路径转成普通形式，删除前复核目录身份。索引写入失败时，避免在只读句柄上重复设置相同权限，校验工作文件、备份内容及权限再恢复。 | 原失败场景在 macOS 通过。补充原文件权限、索引不变和并发改权限保留备份的断言。Windows 实测见下节待办。[冲突恢复](../../apps/desktop/src-tauri/src/code_view/review/conflicts.rs) |
| 交付页显示过期的 CI 成功 | 已打开的详情页、轮询与交付检查可能各自停留在旧结果。按账户、PR、提交和请求顺序同步。分页重复、跳页、总数或提交变化时返回未知，防止漏掉失败作业。 | 两个观察者先后返回成功、失败及迟到结果，验证旧成功不能重新覆盖失败。覆盖重复作业标识和状态上下文。[GitHub 读取](../../apps/desktop/src-tauri/src/github/client.rs) · [前端同步](../../apps/frontend/src/lib/github-sync/hooks.ts) |
| 过期修复批次仍可交给 Agent | 新一轮证据已替代旧批次时，在重新打开及派发前核对批次。无关草稿仍可恢复。 | 已替代批次不能再次派发，复核与重新打开正常。[批次规则](../../apps/frontend/src/components/code-view/code-review-rounds.ts) |
| PR 草稿丢失或重复发送 | Esc、切换项目、退出及更新重启保护未发送文字。账户刷新导致详情卸载时仅保留可复制的只读正文，清除原发送上下文。已尝试发送时提醒先核实结果。 | 覆盖取消、明确丢弃、发送过程中卸载、迟到回执及退出保护释放。只在内存中保留文字，进程崩溃后不能恢复。[编辑器](../../apps/frontend/src/components/code-view/github/PrReviewPanel.tsx) · [退出保护](../../apps/frontend/src/components/code-view/use-code-exit-guard.ts) |
| 只读样本被误用到其他数据库 | 保持 ID 和更新时间不变，只切换主机即可复现。按连接端点、父连接、SSH、快照及本次访问区分证据。切换后撤下旧预览和结果，拒收迟到回复。 | 同 ID 换主机、切回原端点、执行期间换连接和交付检查联动均有覆盖。[连接绑定](../../apps/frontend/src/components/code-graph/use-code-database-review.tsx) |
| 安装期间的 Git 写入保护 | 补全暂存、冲突解决和收尾命令的操作分类，使安装保护可以识别这些写入。 | 通过 [桌面调用分类测试](../../apps/frontend/src/platform/desktop-invoke.test.ts) 验证拦截。 |

另修正两处测试环境问题。macOS 上的 [OpenSSH 测试](../../Scripts/fixtures/ssh-screenshot/check.py) 自动建立一次性回环连接，核对对端并在启动 sshd 前关闭监听。Agent 会话测试显式区分内存不足时释放进程及容量充足时复用进程，连续五次通过。生产环境仍按实时预算决策。

## 远端主干与 Windows 故障定位

截至 08:37，[主干 CI](https://github.com/akz142857/NodalStudio/actions/runs/52867848795) 的前端、桌面构建、Rust 静态检查、Windows 文件模块和数据库、云集成作业已通过，Rust 工作区测试仍在执行。该次运行不含下文所测的本地修复。

[PR #97 的 Windows 检查](https://github.com/akz142857/NodalStudio/actions/runs/52867316966) 与 [合并后主干的 Windows Rust 日志](https://github.com/akz142857/NodalStudio/actions/runs/52867848824/job/163665758810) 出现相同四项失败。主干 914 项通过、4 项失败、27 项忽略。安装包任务成功，Windows 总检查失败。

- 三项收尾测试在准备 Git 工作树时遇到无效路径，涉及保留占用目录、拒绝修复被重新占用的路径及重试元数据清理。必须在 Windows 上确认它们实际执行到各自断言。
- 冲突处理测试在索引写入失败后读到了所选文本，未恢复原文。需在 Windows 上复验原文、权限、索引、并发改动和备份。另复验排他重命名。已对 Windows 文件模块做目标平台交叉检查，未在本机运行 Windows 可执行文件。

## 本地验收记录

macOS 27.4 arm64，Rust 1.95.0，Node 24.18.0，pnpm 10.32.1，Git 2.54.0。以下按测试集单列，重跑及不同特性配置有重叠。

| 验收组 | 结果与边界 |
| --- | --- |
| Web | Vitest 334 个文件中 332 个通过、2 个跳过。3,110 项通过、10 项跳过。TypeScript、ESLint、Stylelint 和生产构建通过。仍有 jsdom Canvas、IIFE 导出名及大分块提示。 |
| 原生工作区 | `cargo test --workspace --locked --offline` 通过 1,475 项、忽略 44 项。随后仅拆分了 GitHub 检查结果组装函数，再跑桌面库 1,016 项通过、35 项忽略。 |
| Code 扩展 | `code-extensions` 下 `code_view::` 通过 221 项、忽略 5 项。沙箱内 3 项依赖文件监听的测试失败，在沙箱外用同一二进制完整复跑通过。 |
| Mac App Store | `mac-app-store` 下 `code_view::extensions::` 两项通过，覆盖内置语法白名单及按项目开关。 |
| 工程检查 | rustfmt、全工作区及 `updater-smoke-test`、`mac-app-store`、`code-extensions` 各自的全目标 Clippy 均通过，警告按错误处理。两个特性测试构建只对桌面包关闭编译增量，商店测试另关闭调试信息。 |
| 发布脚本与声明 | Windows 包哈希 3 项、脚本测试 59 项、商店合规 9 项和第三方声明测试 5 项全部通过。`generate_third_party_notices.py --check` 覆盖 834 个包，清单无缺项。 |
| 旧版制品 | 将本地缓存的 7 个文件与 GitHub 正式版元数据对照，核对摘要、版本、双架构清单、说明和更新签名。未重新下载所有文件，未验证新制品。 |

专项执行了默认忽略的 10 项原生测试。OpenSSH 四项覆盖已有会话的目录读取、文件传输、大截图上传及离线清理、转发复用及独立撤销。另测一个隔离 ssh-agent、一个 macOS 私有粘贴板、两个真实 gopls 测试（作用域高亮、项目文件和标准库定义跳转）。粘贴板服务输出沙箱扩展告警，文件和目录回读断言通过。其余两个为隔离 PostgreSQL 17.12 与 MySQL 5.7.24 的只读采样，验证拒绝视图和 PostgreSQL 继承表。数据库原生模块沿用审查基线，连接切换修复在前端单独验证。未连接用户数据库。其他默认忽略项未计入通过。

在 Chromium 和 macOS WKWebView 上运行本地界面，覆盖中英文、深浅色、窄窗口、键盘操作、PR 草稿保护、诊断转修复、复核和重新打开。Code → Model → Database → Code → 交付检查链路核对只读预览、样本失效及过期回复。使用本地测试数据和模拟 IPC，确认一次操作仅发出一次请求。未用真实 GitHub 账号写评论或操作远端分支，未派发付费 Agent，未在已签名客户端中串联全部服务。五万条 SCIP 索引测试曾在并行负载下超时，未放宽阈值，单测连续三次、分组及全量复跑通过。

## 升级与正式放行

本次差异未引入新的 SQLite 迁移。工作区测试覆盖旧库升级前备份、迁移失败原子回退、拒绝损坏包、错误版本和未通过验证的安装。按 [更新与恢复说明](../UPDATES.txt)，替换前需校验数据库备份并保留旧应用。替换失败会尝试恢复旧应用，新版本启动后或迁移完成后没有自动降级保证。遇到启动异常、数据校验失败或签名不匹配时应暂停分发，保留应用和数据库配套备份，避免旧版直接打开已升级的库。

按[发布流程](pipeline.md)依次核验以下项目。

1. 修复提交在 CI 与 Windows 上通过，核对实际提交、失败用例和未执行项目。合并后复核主干。需要新的稳定版本号及共用的英文更新说明，写明 Windows 未签名、手动升级的限制。
2. 在同一发布提交上验证 Windows x64 安装包的全新安装和从 v1.10.0 手动升级。核对两个回执、安装包摘要和安装后可执行文件。升级任务跳过不能计为通过。
3. 验证 macOS Universal 应用和 DMG 的双架构、签名、公证、装订、Gatekeeper 和独立更新签名。用隔离副本实测升级、重启、数据保留，以及安装中断后恢复。安装包中的另存、废纸篓、原生关闭和桌面交互仍需实机确认。
4. 核对草稿制品、标签、发布提交及说明，发布后再匿名下载两平台制品和更新清单，复验公开文件的摘要与签名。
