# Local Dev Preview 联动 + MCP 桥接真实 Chrome 实施方案

2026-12-07 · 实施方案（Phase 1–3 一次性交付 · 默认 `ephemeral` 隔离配置 · 支持 Observe-Only / Interactive 双模式）

## 1. 背景与目标

Nodal Studio 保持轻量原生 Tauri 2 桌面架构与 Mac App Store 沙盒合规，不内置第三方浏览器引擎，不引入主窗口 `add_child` 原生叠层风险，也不触碰用户日常浏览器密码与 Cookie。本方案通过 **Local Dev Preview 端口联动 + 原生 Rust CDP 桥接 + `nodal_browser` Scoped HTTP MCP** 补齐「改代码 → 预览页面 → 截图/抓报错/点选元素 → 回流 Agents」的完整研发闭环。

## 2. 架构与安全边界

1. **端口发现与 Worktree 联动**：
   - `TerminalPane` 被动扫描 PTY 输出流中的回环服务地址（`localhost` / `127.0.0.1` / `[::1]` / `0.0.0.0` 归一化为 `127.0.0.1`），按 `terminalSessionId` 与 `worktreePath` 归类存入 `localPreviewPortsStore`。
   - `TerminalTabBar`、Agents 输入栏上弹面板 `BrowserPreviewPopoverButton`（位于 `BrowserBridgeCard.tsx`）与 Compare Run 候选卡片自动按当前 `worktreePath` 优先展示活跃预览端口，并支持异步回环 TCP 探活（`probe_local_preview_ports`）。
2. **按需自动拉起隔离 Chrome 与纯 Rust CDP 传输**：
   - `browser/chrome_launcher.rs` 自动探测本机 Chrome / Edge / Brave / Chromium，默认以 **`ephemeral`（会话结束清空）** 隔离 `--user-data-dir` 启动（可选按 `repo_key` 复用的 `project` 隔离目录，或显式附着已有本地调试端口），退出 Nodal Studio 时在 `RunEvent::Exit` 统一清理进程与临时目录。
   - 用户无需手动预启动浏览器：`BrowserBridgeState::ensure_active_cdp_context` 在 Agent 首次调用 `nodal_browser` 工具或用户在输入栏弹出面板执行一键截图/抓报错/点选元素时自动拉起隔离 Chrome 并导航至当前 Worktree 的预览地址（`defaultPreviewUrl`），等待首次绘制就绪后再执行采集。
   - `browser/ws_client.rs` 与 `browser/cdp_client.rs` 使用零 `unsafe`、零新增第三方依赖的 RFC 6455 回环 WebSocket 客户端直连 CDP，维护有界 Console / Network 失败环形缓冲区，支持截图落盘、精简无障碍树快照以及基于 Chrome 原生 `Overlay.setInspectMode` 的**零扩展元素拾取**。
3. **`nodal_browser` Scoped HTTP MCP 与 4 引擎自动注入**：
   - 沿用 `nodal_db` 隔离架构，在本地 Axum MCP 路由器上挂载 `/mcp-browser/{browser_context_id}`，配备独立 256-bit Bearer token（`NODAL_BROWSER_MCP_TOKEN`）与 Host 回环防 DNS Rebinding 校验；在并发 `Compare Run` 模式下自动关闭浏览器 MCP，避免多个候选 Agent 争抢同一浏览器窗口。
   - 默认提供 5 个只读观测工具（`nodal_browser_list_pages`、`nodal_browser_screenshot`、`nodal_browser_console_logs`、`nodal_browser_network_failures`、`nodal_browser_dom_snapshot`）；在 UI 显式切换为 **Interactive** 模式后开放 3 个交互工具（`nodal_browser_navigate`、`nodal_browser_click`、`nodal_browser_fill`），并在 `ObserveOnly` 模式下 fail-closed 拒绝交互调用。
   - 所有页面文本、DOM 与日志统一包裹在 `<untrusted_browser_content>` 边界标记内，Network 失败摘要剥离敏感 Header 与查询参数凭据。
4. **Mac App Store 沙盒合规**：
   - 托管 Chrome 启动器、CDP Client 与 `/mcp-browser` 路由全部位于 `#[cfg(any(test, not(feature = "mac-app-store")))]` 下；MAS 版降级为系统默认浏览器打开本地预览链接。
