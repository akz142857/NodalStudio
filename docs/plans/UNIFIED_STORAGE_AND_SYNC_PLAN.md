# Nodal Studio 统一数据存储与跨设备/团队同步架构方案

2026-12-01 · 架构方案 · Phase 1 实施中

> 结合全量代码盘点、[AGENT_WORKSPACE_DESIGN.md](AGENT_WORKSPACE_DESIGN.md) 与产品阶段目标：先落地 **Phase 1（统一本地 SQLite 底座 + 审阅提交生命周期）**，再基于同一底座交付 **Agent 工作台**，随后统一接入 **Phase 2（跨设备云同步）**，并为未来 **团队协作与 GitHub 联动** 预留 Schema 扩展位。

---

## 1. 全量本地存储分层模型

| 层级 | 定位 | 存储引擎 | 是否同步 | 包含数据 |
| :--- | :--- | :--- | :--- | :--- |
| **L0 机密凭据层** | 敏感密钥 | **OS Keyring** | **永不上传** | DB 密码、SSH 密钥/密码、模型 API Key、云端 Token |
| **L1 纯本机缓存/路径层** | 强绑定当前机器路径或可重建缓存 | `app_cache_dir` / 本机路径表 | **不同步** | Schema 大体积快照缓存、本地项目绝对路径、已下载 VSIX 缓存、性能采样开关 |
| **L2 统一同步权威层** | 跨电脑延续工作 + 未来团队共享底座 | **Rust SQLite (`LocalSnapshotStore`) + `sync_queue`** | **全部支持同步** | 1. 用户 UI 偏好（Markdown 预览、紧凑目录、标签模式、表格列宽/分页/面板宽度、应用与终端设置）<br>2. 模型与数据资产（虚拟外键、模型视图、画布布局、业务域、语义注释、本体定义、Preflight 审查结论）<br>3. 查询资产（常用查询、SQL 编辑器草稿）<br>4. 代码审阅与批注（文件审阅备注、行级内联批注）<br>5. 运维配置（SSH 主机/隧道/快捷命令元数据，不含密钥）<br>6. Agent 工作台（模型连接元数据、项目角色、任务与交接、运行与结果记录） |

---

## 2. 统一同步表结构（`workspace_records`）

在 `crates/snapshot-store`（`LOCAL_SCHEMA_VERSION = 8`）中新增统一的同步就绪表 `workspace_records`，供现有前端分散业务数据与后续 Agent 工作台共同复用：

```sql
CREATE TABLE IF NOT EXISTS workspace_records (
    id TEXT PRIMARY KEY NOT NULL,
    entity_type TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    record_key TEXT NOT NULL,
    workspace_id TEXT NOT NULL DEFAULT 'personal',
    owner_id TEXT NOT NULL DEFAULT 'local',
    visibility TEXT NOT NULL DEFAULT 'personal',
    status TEXT NOT NULL DEFAULT 'open',
    version INTEGER NOT NULL DEFAULT 1,
    payload_json TEXT NOT NULL,
    external_ref_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    UNIQUE(entity_type, scope_key, record_key, workspace_id)
);
```

- **跨设备路径解耦**：统一使用逻辑标识（`repo_key` / `source_id`）作为 `scope_key`，不将本机绝对路径作为主键。
- **团队与 GitHub 预留**：`workspace_id`、`owner_id`、`visibility (personal | team)`、`version`、`deleted_at`（软删除墓碑）、`external_ref_json`（未来挂载 GitHub PR / Review / Comment ID）。

---

## 3. 统一版本锚点与审阅生命周期

所有代码审阅备注、行级批注与 Agent 任务/结果共享一致的生命周期语义：

- **作用域（`scope`）**：`worktree`（本地未提交改动，绑定 `baseCommit`）| `branch`（分支比较）| `file_bookmark`（文件常驻备忘）
- **状态机（`status`）**：
  - `open`：活跃待处理（**仅 `open` 计入左侧「批注与审阅」角标**）
  - `resolved`：用户手动标记已解决
  - `committed`：原 `worktree` 改动已提交进新 Commit 且工作区不再包含该改动时，**自动归档为 `committed` 并清零角标**，仍可在「已归档」筛选中回看历史
  - `outdated`：对应代码行已被后续提交重写或删除

---

## 4. 实施路线

1. **阶段 1（本地统一底座）**：`workspace_records` SQLite 迁移 + Tauri IPC + 一次性自动迁入旧 `localStorage` 数据 + 提交后审阅自动归档与已解决/已归档筛选。
2. **阶段 2（Agent 工作台首版 A/B）**：按修订后的 [AGENT_WORKSPACE_DESIGN.md](AGENT_WORKSPACE_DESIGN.md)，直接落库 `workspace_records`（`agent_connection` / `agent_role` / `agent_task` / `agent_run`）。
3. **阶段 3（个人跨设备云同步）**：基于 `sync_queue` 与 `version` / `updated_at` 游标实现增量同步。
4. **阶段 4（团队协同与 GitHub 联动）**：待团队产品方案确定后启用 `workspace_id` / `visibility=team` / `external_ref_json`。
