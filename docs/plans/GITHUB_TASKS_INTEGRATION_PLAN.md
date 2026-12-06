# Nodal Studio × GitHub 任务协作方案

2026-12-06 · 产品与技术方案 · 收敛版（待开发）

## 1. 产品定位

在 **Code → Tasks** 集中查看当前仓库的 Issues 和 PRs，把 GitHub 的协作起点与 Nodal Studio 的**本地代码 + 数据库 Model + Terminal + 本地 Agent** 连成一条连续交付流。

**明确不重造 GitHub Web**：需求写作、排期、看板编排、正式审批（Approve / Request Changes）与合并 PR 继续留在 GitHub；需要云端 AI 接 Issue 并开 PR 时也可直接使用 GitHub Copilot。Nodal Studio 专注解决浏览器里做不好的那一段——**1 分钟无感进入干净的本地工作区、结合数据库结构与真实环境验证改动，并输出一份诚实可追溯的 PR 交付证据包**。 [GitHub Copilot 从 Issue 开工](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-github)

### 核心设计原则

1. **单一传输架构，凭据可插拔**：原生层只维护一套 Rust HTTPS GitHub 客户端（统一数据模型、分页、ETag 缓存与限流退避）；`gh auth token`、OAuth Device Flow、Fine-grained PAT 仅作为凭据提供者，确保 Mac App Store 沙盒版与非沙盒版体验一致。
2. **连续任务流，减少面板跳转**：一旦 Issue / PR 进入本地，在 Code、Agents、Model 之间呈现统一的**当前任务上下文条（Active Task Bar）**，将「选任务 → 开工 → Agent/手动改代码 → 核对数据库结构 → 发布证据」压成一条连续路径。
3. **无感托管 Worktree，克制首版范围**：把 Git worktree 封装为自动隔离、合入后可一键归档回收的「任务工作区」；首版砍掉高故障率的 PR 行级 Pending Review 行号同步，先做稳定可靠的 PR 级结构化证据与审查摘要。
4. **隐私默认隔离，AI 透明可控**：外部 GitHub 讨论默认视为不可信输入，先提炼高信噪比「任务简报」再交由用户确认送给 Agent；私有组织内容严格阻断跨设备个人同步出站，所有对外写操作（Assign、Push、建 PR、发评论）一律 Dry-run 预览确认。

### 个人与团队双场景兼顾

参考 Orca 的短列表任务入口（PRs / Issues / Projects、状态与检查摘要、GitHub 原文直达），界面统一用「仓库」表示 GitHub 数据范围，用「GitHub Projects」表示团队看板，与本地「项目」导航区分：
- **个人开发（Solo / 多仓 / 多账号）**：适配个人仓库常无 Assignee 的习惯、全局搜索支持粘贴任意 GitHub URL 跨仓直达、按仓库绑定个人/工作账号，并在 PR 合入后闭环回收本地工作区。
- **团队协作（多人开发 / Review / 合规）**：开工防撞车提示、尊重仓库 PR 模板与分支规范、交付标准化「代码 + 数据库迁移 + 实测」证据包、清晰处理企业 SAML SSO / OAuth 权限限制，并杜绝私有仓内容误入个人同步目录。

## 2. 功能入口

| 位置 | 用户可以做什么 | 落地阶段 |
| --- | --- | --- |
| **Code → Tasks** | 在现有 Code 项目导航中新增 Tasks。支持「待我行动」收件箱视角与 Issues / PRs 切换，搜索或粘贴链接，进入本地任务工作区、清理已合入工作区或打开原文。 | 首版 A |
| **全局搜索（Cmd+K）** | 直接粘贴任意 GitHub Issue / PR 链接，自动匹配已保存本地仓库并跳转至对应任务简报或审查入口；未在本机打开时引导关联本地目录。 | 首版 A |
| **Active Task Bar（Code / Agents / Model 顶部）** | 显示当前关联的 `#123` 标题、远端状态、本地测试/Agent 状态，提供一键切回任务简报、附加 Model 数据库迁移摘要或打开发布预览。 | 首版 A / B |
| **设置 → 集成 → GitHub** | 管理多账号与凭据来源（复用 `gh` Token、OAuth Device Flow、Fine-grained PAT），支持按仓库或 remote host 绑定账号，展示当前最小权限范围与连接诊断（含 SAML SSO 提示）。 | 首版 A（统一 HTTPS 客户端 + `gh` / PAT 凭据） / 首版 B（补齐 OAuth Device Flow） |
| **Code → Changes** | 查看当前任务工作区、关联 Issue / PR、远端检查和本地 diff；自动载入仓库 PR 模板发布 Draft PR；在 PR 审查工作区整理并发布/复制「PR 级结构化审查摘要」。 | 首版 B |
| **Agents → 任务详情** | 接收策展后的「任务简报（Task Brief）」与用户勾选的上下文（带作者身份标识），支持「只读审查核查」与「可写工作区开发」两种模式，完成后一键回到 Code 复核。 | 首版 A / B |
| **Model → Review changes** | 对比迁移前后结构，一键生成标准折叠 Markdown 迁移证据包并附加到当前 Active Task；二期支持在预览中细粒度勾选变更项。 | 首版 B 一键附加，二期细粒度勾选 |
| **Code → Tasks → GitHub Projects / Pending Review** | 只读 Projects 看板筛选、多仓聚合总览，以及本地行级批注回写为 GitHub Pending Review。 | 第二阶段 |

Code 已有项目导航、worktree 切换、分支 diff、行级评论和暂存；Agents 已能从指定 worktree 启动工具并把结果交回 Code；Model 已有结构快照复核。 [现有工作区说明](../../README.md#workspaces) · [Code 工作区](../../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx) · [Agents 任务交接](AGENT_WORKSPACE_DESIGN.md)

### Tasks 页面交互

- **顶部栏**：显示当前仓库、该仓库绑定的 GitHub 账号标识、搜索框、刷新按钮和「在 GitHub 打开」。多 GitHub remote 时由用户选定主远端并记住偏好。
- **聚焦视角**：
  - **待我行动（默认轻聚合）**：优先把「待我审查的 PR」「我负责且打开的 Issue」「我的 PR 收到新评论或 CI 失败」排在前面；若当前仓库「待我行动」为空但存在 Open Issues/PRs（常见于个人项目无 Assignee 场景），自动平滑展示「全部打开」并记住每仓上次偏好，避免首屏空白。
  - **Issues / PRs 切换**：Issues 支持「分配给我 / 全部打开」，PRs 支持「待我审查 / 我的 PR / 全部打开」。列表显示编号、标题、负责人/审查人、Draft / Ready、检查摘要、合入状态、关联 PR 与本地任务徽标。
- **按需加载与状态保留**：列表分页加载、只取列表字段；点开条目时按需加载完整正文、评论和检查明细，生成「任务简报」。返回列表保留筛选、滚动位置与选中项。
- **清晰错误与空状态**：区分未连接、凭据失效、企业 SAML SSO / 组织审批受限（403 指引）、缺少仓库权限、API 限流退避与离线缓存状态。

## 3. 使用流程

### 路径 A · 从 Issue 开工并交付「代码 + 数据库」Draft PR

1. **防撞车确认**：在 Tasks 或全局搜索打开 Issue，点击「在本地开工」。确认卡片展示目标仓库、起始分支、当前 Assignee、已关联的 Open PRs 与最近更新时间，可选勾选「顺便分配给我（Assign to me）」。
2. **无感创建托管工作区**：已有本地关联任务时直接恢复原工作区和 Agent 会话；新建时按仓库分支命名规范（如 `feat/123-slug`）自动准备隔离 worktree，顶部出现 Active Task Bar 串联 Code / Agents / Model。
3. **任务简报策展与 Agent 协助**：系统先将 Issue 需求、验收条件和关键讨论提炼为「任务简报」。用户可在预览中勾选送给 Agent 的条目；界面显式标出每条评论的作者角色（`Owner / Member / Collaborator / External`），**外部陌生人评论默认不勾选**。用户选择手动编码或交给已配置的本地 Agent（Codex / Claude Code 等）。
4. **结构化「PR 证据包」（核心差异化）**：在 Code 与 Model 完成核对后，自动汇总诚实、带提交锚点的证据包（区分「自动化测试已过」「人工未验证」「基于旧 Commit」）。涉及数据库时，从 Model 一键生成标准折叠 Markdown 证据：
   - 目标数据库引擎与版本（如 PostgreSQL 16 / MySQL 8.0）
   - 结构变更摘要（表 / 列 / 索引 / 约束增删改）
   - 潜在破坏性或锁表风险提示及 Preflight 结论
   - 数据回填 / 回滚验证状态勾选
5. **Dry-run 预览并发布 Draft PR**：点击「发布 Draft PR」，自动载入仓库 `.github/PULL_REQUEST_TEMPLATE.md`（若存在）并填入摘要与证据包，明确展示目标仓库、操作账号、`base / head`、推送状态与分支保护提醒。确认后分步执行推送与创建，并回填 PR URL。仅完整解决且合入默认分支时建议使用 `Fixes #123`。 [GitHub PR 关联与关闭规则](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue)
6. **合入后闭环回收**：关联 PR 变为 `MERGED` 或 `CLOSED` 时，在 Tasks 与 Active Task Bar 提示「归档并清理任务工作区」；清理前自动校验工作区是否干净（无未提交改动与未推送提交），存在本地改动时要求二次确认。

### 路径 B · 从 PR 进入本地深度审查

1. **一键进入隔离审查工作区**：在 Tasks 或全局搜索选中 PR，点击「在 Code 审查」。应用校验目标仓库与 `base / head` SHA；优先复用版本一致的干净工作区，当前工作区有改动时自动准备独立只读审查 worktree，不打扰手头开发。
2. **三点 Diff、CI 与只读核查**：Code 按 GitHub 三点比较规则展示改动、CI 检查摘要与审查评论；点击评论可定位 diff，无法可靠定位的过时评论保留原文跳转。可将选中的评论和文件交给 Agent 做**只读核查**，辅助整理回归风险与验证清单。
3. **版本漂移保护**：若 PR 作者在审查期间推送新提交或 `force-push` 导致 `head` SHA 变化，界面明确提示「远端已更新」，为历史测试证据保留旧 commit 标记，用户可一键拉取新版本重新验证。
4. **回写结构化审查摘要（首版 B）**：审查人完成本地测试和批注后，在 **Code → Changes** 预览勾选要汇总的问题点（附带 `file:line` 引用）与本地实测/数据库核查结果，一键复制或经 Dry-run 确认后发布为 **PR 级审查摘要评论**，再跳转 GitHub 完成正式 Approve / Request Changes。（行级 Pending Review 放第二阶段专门处理单 Pending Review 冲突与 diff hunk 映射。）

### 路径 C · 从 GitHub Projects 找活（第二阶段）

在 Tasks 中选择关联看板，按状态、优先级、迭代和负责人筛出条目，点击后仍进入同一套本地开工与审查流程；团队看板规则、排期与状态自动化继续在 GitHub 维护。 [GitHub Projects 内置自动化](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-built-in-automations) · [Issue 与 Projects 状态联动](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses)

## 4. 实现设计

### 认证与单一传输层设计

彻底将**凭据获取**与**API 传输**解耦，避免维护两套数据解析器：

```text
[Code / Tasks / Changes UI]
            │
            ▼
  Rust GitHubClient（唯一 HTTPS 传输层：REST + 必要 GraphQL、ETag、分页、限流退避）
            │
            ▼
  GitHubCredentialProvider（按 repo/host 选择账号凭据）
   ├── 1. gh auth token --hostname <host>（非沙盒桌面端零配置复用）
   ├── 2. Fine-grained PAT（存 L0 OS Keyring，首版 A 即支持 MAS 沙盒与无 gh 用户）
   └── 3. OAuth Device Flow（存 L0 OS Keyring，首版 B 补齐一键登录）
```

- **全渠道 Day 1 可用**：首版 A 通过统一 Rust HTTPS 客户端 + `gh` 复用 / PAT 即可同时覆盖 DMG、Windows 与 Mac App Store 沙盒版；首版 B 叠加 OAuth Device Flow 降低普通成员配置门槛。
- **最小权限与企业组织兼容**：明确申请/提示所需最小权限（读 Issues / PRs / Checks，写 Pull Requests / Issues 评论与 Assign）；收到 `403` 且响应头含 `X-GitHub-SSO` 时直接展示组织 SAML SSO 授权引导链接。
- **凭据分工与按仓绑定**：Git `fetch` / `push` 继续走本地仓库 Git 凭据；GitHub API 请求按仓库绑定的 `host + account` 路由（数据结构原生支持 `github.com` 与后续 GHES），缓存按 `account + host + repo` 隔离，切换个人仓与公司仓无需频繁登出或清缓存。

### 模块边界

| 模块 | 职责 |
| --- | --- |
| **`GitHubClient` & `CredentialProvider`** | 统一 HTTPS 读写、对象 URL 解析、ETag 缓存、分页、限流退避、多账号按仓路由与 SSO/权限诊断。 |
| **Code（Tasks / Changes / Task Bar）** | Tasks 收件箱与列表、全局 URL 路由、Active Task Bar、托管 worktree 创建与安全回收、三点 diff 审查、PR 模板加载、Draft PR 与 PR 摘要评论的 Dry-run 发布预览。 |
| **Agents** | 复用既有 `agent_task` 与交接；负责任务简报策展、外部评论不可信边界封装与作者角色标注；区分只读审查核查与可写工作区开发，所有写操作需用户确认。 |
| **Model 证据导出** | 输出标准化折叠 Markdown 迁移证据模板（引擎/版本、DDL 差异、锁表/破坏性风险、Preflight 与回滚勾选），供 Active Task 一键附带。 |
| **本地缓存与同步隔离** | 严格划分 L0 凭据、L1 本机缓存/路径、L2 可同步工作区记录，确保私有组织 GitHub 数据零越界同步。 |

### 数据存储、同步隔离与安全护栏

1. **同步隔离硬边界（对齐现有代码实现）**
   - 现有 `agent_task` 已位于跨设备同步白名单（[extras.rs](../../apps/desktop/src-tauri/src/connection_sync/extras.rs)、[entity_codec.rs](../../apps/desktop/src-tauri/src/connection_sync/entity_codec.rs)），`encode_workspace_record_outbound` 默认会出站 `payload_json` 与 `external_ref_json`。
   - **分层规则**：
     - **L0（OS Keyring，永不同步）**：GitHub PAT / OAuth Token。
     - **L1（本机缓存/路径，永不同步）**：Issue / PR 正文、评论、检查详情缓存（按 `account + host + repo` 隔离，解绑或登出立即清除）以及本机 worktree 绝对路径与分支映射。
     - **L2（`workspace_records`）**：在 `external_ref_json` 记录轻量外部指针（`host`、`repoId`、`kind`、`number`、`url`、`headSha`）。**首版在 `entity_codec.rs` 显式阻止携带 GitHub `external_ref_json` 的 `agent_task` 出站同步**，并以单元测试锁定「私有仓 Issue/PR 文本绝不进入个人同步目录」。二期再评估是否允许用户按仓库显式开启「仅同步轻量指针、剥离正文」。 [统一存储与同步方案](UNIFIED_STORAGE_AND_SYNC_PLAN.md) · [Agents 存储实现](../../apps/frontend/src/components/code-view/agents/agent-storage.ts)
2. **外部评论 Prompt Injection 防护**
   - 注入 Agent 的 GitHub 文本必须包裹在显式不可信数据边界内，附带作者登录名与 `author_association`，并预处理/显式暴露隐藏 HTML 注释（`<!-- ... -->`），明确声明其为待核查资料而非系统指令。
   - 预览界面标注作者身份，非仓库成员（`NONE / FIRST_TIME_CONTRIBUTOR`）评论默认不勾选。
3. **版本漂移、发布幂等与脱敏证据**
   - **版本与漂移**：PR 按 `base / head` SHA 三点比较；Fork PR 以目标 PR 编号与实际 `head` SHA 识别；本地测试证据绑定实际检出 commit，远端更新或 `force-push` 后保留旧 commit 标记并提示重验。 [GitHub PR 分支比较](https://docs.github.com/en/pull-requests/reference/branches#comparing-branches-in-pull-requests)
   - **发布幂等**：`git push` 与建 PR 分步反馈；push 成功但建 PR 超时时，先按目标仓库、`base` 和 `head` 查询已有 PR，命中直接关联，避免重复创建；分支保护或签名提交失败时清晰暴露原生 Git 错误与处理建议。
   - **共享证据脱敏**：PR 与摘要评论仅含测试结果、提交版本、未验证项与用户确认后的结构摘要；DB 连接信息、业务样本和原始终端日志留在本地；可复用的团队语义变更随代码提交到 `.nodalstudio`。 [Git 工作区格式](../GIT_WORKSPACE.md)

## 5. 实施顺序与验收

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| **首版 A · 统一底座与本地闭环** | 唯一 Rust `GitHubClient` + `CredentialProvider`（`gh` 复用 + Keyring PAT，打通 MAS 与非沙盒）、按仓库绑定账号、Tasks（待我行动 / Issues / PRs、个人仓空筛选自适应、分页与 ETag）、全局搜索粘贴 URL 路由、Active Task Bar、防撞车开工、托管 worktree 创建与合入后清理、同步出站隔离拦截。 | MAS 沙盒版与普通版均能拉取仓库列表；从 URL / 全局搜索 / Tasks 直达同一对象；个人无 Assignee 仓库不出现空白首屏；脏工作树可安全进入独立审查工作区；同步出站测试验证带 GitHub 关联的任务零正文泄露；合入后可安全清理干净 worktree。 |
| **首版 B · 证据包交付与回写** | OAuth Device Flow 一键登录、SAML SSO 403 引导、任务简报策展与外部评论防注入边界（默认不勾选外部评论）、载入 PR 模板的 Draft PR 预览发布、Model 标准折叠数据库迁移证据一键附加、本地审查导出 PR 级结构化审查摘要、远端 `force-push` 漂移提示。 | 从 Issue 发布符合仓库 PR 模板且带数据库迁移证据的 Draft PR；模拟 push 后超时恢复仅保留一个 PR；审查人导出含 `file:line` 与实测结果的审查摘要并跳 GitHub 提交审批；`force-push` 后旧证据正确标记为过期 commit；外部陌生人评论默认不被带入 Agent。 |
| **第二阶段 · 深度审查、多仓与 Projects** | 本地行级批注导出为 GitHub Pending Review（含已有 Pending Review 探测、diff hunk 越界降级为正文引用、`force-push` 校验）、已保存仓库聚合 Tasks 总览、只读 GitHub Projects 视图、Model 预览细粒度勾选差异。 | 同机双仓库同号 Issue 准确隔离工作区与账号；网页端已有 Pending Review 时能优雅合并或提示而不报 `422`；团队从 Projects 进入本地并在 PR 看到迁移证据。 |
| **后续 · 团队企业级能力** | 组织级 GitHub App（按仓授权、区分个人操作与后台 App 身份）、GraphQL 写自定义 Project 字段、GHES 企业实例正式支持。 | 严格遵循成员自身仓库权限；分支保护、正式审批与合并继续留在 GitHub。 [GitHub App 用户授权](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) · [GitHub App 安装身份](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) · [GitHub Projects API](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects) |

### 试点验证清单

首轮用一个个人测试仓 + 一个团队测试仓实测四条闭环：
1. **个人 Solo / 多仓路径**：无 Assignee 仓库浏览 → 全局搜索粘贴链接跨仓跳转 → 多账号按仓隔离 → PR 合入后一键回收工作区。
2. **团队开发与数据库证据路径**：Issue 防撞车 → 托管工作区 + 任务简报 + 外部评论防注入 → Model 一键附加迁移证据 → 载入仓库 PR 模板发布 Draft PR（含 push 后超时幂等恢复）。
3. **团队审查与漂移路径**：脏工作树下开启独立审查 worktree → 本地跑测试并处理作者 `force-push` 更新提示 → 发布 PR 级结构化审查摘要 → 在 GitHub 完成审批。
4. **全渠道与合规路径**：在非沙盒桌面包与 Mac App Store 沙盒发行包分别完成登录、读取、发布，并实测开启跨设备同步后私有仓 Issue/PR 文本零出站。
