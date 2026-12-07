# 智能体工作区升级方案：Worktree 依赖引导与同基线并行比方案

2026-12-07 · 实施方案

## 1. 背景与目标

Nodal Studio 现有智能体模式已具备纯 `git2` 托管 Worktree 创建与 0-Token 3-Check 清理、多原生 CLI 流式驱动（`claude` / `codex` / `opencode`）、内置 MCP 编排与 Code/Database/Model 联动。在此基础上，补齐两项高频且不偏离本地优先（local-first）定位的实用能力：

1. **新 Worktree 的本地忽略文件与依赖引导（`.worktreeinclude` + `.nodalstudio/worktree.json`）**：解决新建托管 worktree 后因缺少 `.env`、本地测试配置或依赖目录导致 Agent 无法直接跑测试/迁移的痛点。
2. **同基线多 Worktree 并行比方案（Compare Run）**：允许用户将同一任务提示词基于完全相同的 `base_commit` 并发派发到 2–3 个独立托管 worktree 中执行（例如 Claude Code vs Codex），横向对比改动统计与结果，一键切入 **Code** 审查胜出方案，并借助现有 3-Check 机制安全清理其余候选 worktree。

---

## 2. 升级一：Worktree 本地依赖引导

### 2.1 约定与配置来源

仅在主工作区（primary worktree）根目录读取以下配置（两者可并存，规则合并去重）：

| 文件 | 语义 | 示例 |
| --- | --- | --- |
| `.worktreeinclude` | 兼容业界通用的 gitignore 风格白名单，匹配到的主工作区本地文件/目录**复制**到新 worktree | `.env`<br>`.env.local`<br>`apps/*/.env` |
| `.nodalstudio/worktree.json` | Nodal Studio 项目级扩展配置，支持显式区分 `copy`（复制）与 `symlink`（符号链接复用大目录） | `{"copy": [".env.local"], "symlink": ["node_modules", ".pnpm-store"]}` |

### 2.2 触发时机与安全边界

- **仅对新建 Worktree 执行**：`create_managed_worktree_in_repo` 在 `reused == false` 时执行引导；复用已有 worktree 时不覆盖、不二次写入。
- **零越界与符号链接防护**：
  - 拒绝任何绝对路径、`..` 路径穿越、`.git` 目录及 `.nodalstudio-worktrees` 路径。
  - `copy` 路径使用 `symlink_metadata` 校验，不跟随指向仓库外部的符号链接。
  - `symlink` 目标校验位于主工作区内部，并在删除托管 worktree 时保证仅移除链接本身，绝不删除主工作区源文件。
- **不覆盖已跟踪文件**：若目标路径在检出的 worktree 中已存在，自动跳过并记录于 `skipped`。
- **有界资源保护**：单份配置文件上限 64 KiB；单次最多复制 256 个文件、单文件上限 32 MiB、总复制上限 128 MiB。超限记录非致命 `warnings`，不阻塞 worktree 创建。
- **隐私红线不变**：引导仅作用于本地磁盘以供构建/测试命令运行，绝不将 `.env` 或本地文件自动注入 AI 提示词或同步至云端。

### 2.3 后端接口

- `code_view/worktree_bootstrap.rs`：实现配置解析、安全引导执行与只读预览。
- `ManagedWorktreeResult` 新增可选字段 `bootstrap?: WorktreeBootstrapSummary`（`copiedFiles`, `symlinkedPaths`, `skipped`, `warnings`, `configSources`），完全向后兼容。
- 新增 Tauri 只读命令 `inspect_worktree_bootstrap_config(repo_path)`，供 Agents 右栏和对比启动面板展示当前仓库的引导规则状态。

---

## 3. 升级二：同基线多 Worktree 并行比方案（Compare Run）

### 3.1 核心流程

```mermaid
flowchart LR
  Draft["同一任务提示词"] --> Modal["发起对比运行（选 2–3 个候选引擎/模型）"]
  Modal --> Base["锁定主仓单一 base_commit SHA"]
  Base --> WT1["托管 Worktree A + 依赖引导"]
  Base --> WT2["托管 Worktree B + 依赖引导"]
  WT1 --> Run1["并发 Direct CLI 会话 A"]
  WT2 --> Run2["并发 Direct CLI 会话 B"]
  Run1 --> Board["Compare 对比面板（实时状态 + git2 Diff 统计）"]
  Run2 --> Board
  Board --> Code["切入 Code 审查胜出 Worktree"]
  Board --> Clean["3-Check 安全清理未采用 Worktree"]
```

### 3.2 后端原语（`code_view/managed_worktree.rs`）

1. **`create_compare_worktrees`**：
   - 从主仓库一次性解析唯一的 `base_commit` SHA（默认 `HEAD`），为 2–3 个候选方案创建独立托管 worktree（`compare-<slug>-<suffix>` / `compare/<slug>/<suffix>`）并自动执行升级一的依赖引导。
   - 若中途某候选创建失败，自动回滚本批已新建的 worktree，不留残骸。
2. **`inspect_compare_worktrees_diff`**：
   - 基于纯 `git2` 零开销计算各候选 worktree 相对 `base_commit` 的改动（涵盖候选分支的新提交 + 未提交工作区变更）：变更文件数、`+additions / -deletions`、领先提交数、文件级统计（上限 50 项）及实时活跃 CLI 占用与可清理状态。

### 3.3 前端工作流与落库边界

- **本地持久化**：以 `entityType = "agent_compare_run"` 存入本地 SQLite `workspace_records`（`scopeKey = repoKey`），不包含在跨设备同步白名单中，确保本机 worktree 绝对路径仅留存本机。
- **入口与交互**：
  - Agents 输入区底部提供轻量 **「对比运行」** 按钮（仅在 Git 仓库下可用），弹出对比配置对话框：预填当前草稿、智能默认 2 个已安装引擎（优先异构引擎组合，如 Claude Code + Codex），显示锁定基线与 `.worktreeinclude` 引导状态。
  - 启动后为每个候选创建绑定独立 worktree 的会话，以 `direct` 模式并发运行，避免争抢单 worktree 编排写锁。
  - **Compare 对比面板**：在主舞台顶部可折叠展示，并排呈现各候选状态、耗时、工具数、实时 Git diff 统计与文件列表，支持：
    - 切换查看该候选完整会话
    - 一键 **在 Code 中审查**（切换 Code 工作树并进入 Code 模式）
    - 单项清理 / **保留此方案并清理其余候选**（复用 3-Check 安全清理，脏工作区需二次确认）
  - 右栏「托管 Worktree」卡片补充显示 `.worktreeinclude` / `.nodalstudio/worktree.json` 规则数及活跃对比运行快捷入口。

---

## 4. 验证策略

- **Rust 单元测试**：
  - `.worktreeinclude` 通配符复制、`.nodalstudio/worktree.json` copy+symlink、不覆盖已跟踪文件、禁止 `.git`/路径穿越/外部 symlink 逃逸、删除含 symlink 的托管 worktree 不影响主工作区源文件。
  - `create_compare_worktrees` 同基线创建与失败回滚、`inspect_compare_worktrees_diff` 对工作区未提交改动与分支提交的准确统计。
  - `cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings` 及 `--features mac-app-store`、`--features updater-smoke-test` 编译与 lint 全通过。
- **前端测试与检查**：
  - 对比运行数据模型与默认候选组装单元测试。
  - `AgentsWorkspace` 集成测试覆盖发起并行对比运行、展示对比卡片、切换/清理操作。
  - `pnpm typecheck`、`pnpm lint`（ESLint + Stylelint 设计 Token 校验）、`pnpm test` 全部通过。
