# Nodal Studio 终端工作区架构与实施方案

日期 2026-11-30 · 状态 **待评审**

Nodal Studio 同时通过 **GitHub 公证版** 与 **Mac App Store（MAS）沙盒版** 分发。两套渠道共用终端工作区、输入输出协议、标签和分屏，并共享完整一致的 SSH 远程会话体验；本地 Shell 由会话后端按系统权限与实际运行结果声明可用能力，不在沙盒版中强行承诺与公证版完全一致的本地系统权限。

| 发布渠道 | 终端定位 | 能力边界 |
| --- | --- | --- |
| GitHub 公证版 | 完整本地开发终端 + 完整 SSH | 正常登录 Shell、真实 `HOME` 与用户 `PATH`、任意项目目录、完整控制终端与作业控制。 |
| App Store 沙盒版 | 完整 SSH（与公证版 100% 一致）+ 已授权目录的基础本地 Shell | 遵循 App Sandbox 与 App Review §2.4.5：按系统选择器授权目录、内置基础 Shell 配置、按实测结果声明中断与作业控制能力。 |

**明确非目标（App Store 版）**：不试图绕过 App Sandbox 支持 Homebrew / Docker / 任意外部第三方工具链；在系统拒绝 `TIOCSCTTY` 时不承诺完整作业控制（`Ctrl+Z` / `jobs` / `fg` / `bg`）；不在首次启动或默认流程中引导用户授权整个本机家目录 `~`。

## 1. 现状与证据

| 项目 | 当前证据 |
| --- | --- |
| Build 26 本地会话 | App Store 版默认使用应用容器下的 `terminal` 目录作为起始目录和 Shell 的 `HOME`，以 `/bin/zsh -f` 配合清空后的环境启动，且因沙盒拒绝 `TIOCSCTTY` 而关闭控制终端（`set_controlling_tty(false)`）。GitHub 版可按请求目录、活动项目或用户家目录启动正常登录 Shell。 [启动入口](../../apps/desktop/src-tauri/src/terminal/mod.rs) · [Shell 与环境配置](../../apps/desktop/src-tauri/src/terminal/shell.rs) · [App Store 权限声明](../../apps/desktop/src-tauri/Entitlements.appstore.plist) |
| Build 26 SSH | 签名沙盒验收已通过交互式远程 Shell、私钥和密码认证、本地与远程端口转发及动态 SOCKS5 转发。远程会话由服务器提供真实 Shell、PTY 与作业控制，MAS 与 GitHub 版体验一致。 [SSH 实现](../../apps/desktop/src-tauri/src/ops/tunnel.rs) · [OpenSSH 会话行为](https://man.openbsd.org/sshd.8#LOGIN_PROCESS) |
| 授权目录与书签现状 | 一次性授权书签在签名探针内解析后，原生子 Shell 可以进入隔离测试目录、读取标记文件。但现有产品书签模块按“单次文件操作 + 精确路径匹配”设计，尚不支持祖先目录匹配与会话级生命周期持有。 [原生文件访问模块](../../apps/desktop/src-tauri/src/file_access.rs) · [安全书签桥接](../../crates/storekit-bridge/native/FileAccess.swift) |
| Shell 与 PTY 探针 | 受控 zsh 启动配置可产生彩色提示符和 `ll`；直接向测试会话发送中断信号可停掉测试命令。签名探针未能取得控制终端和前台进程组，无 `ctty` 时的中断降级策略及进程组清理仍待验收。 [进程管理](../../apps/desktop/src-tauri/src/terminal/process.rs) |

参考 pH7Console 的原生本地会话与按目录授权模式，以及 VS Code 通过启动参数和环境变量实现 Shell 集成的方式。Mac App Store 的文件和进程访问必须符合 App Sandbox 与审核条款。 [pH7Console](https://apps.apple.com/us/app/ph7console/id6791753004?mt=12) · [VS Code Shell Integration](https://code.visualstudio.com/docs/terminal/shell-integration) · [Apple 文件访问说明](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox) · [App Review Guidelines §2.4.5](https://developer.apple.com/app-store/review/guidelines/)

## 2. 架构

```mermaid
flowchart LR
  UI["终端工作区 · xterm.js"] --> IPC["统一会话接口"]
  IPC --> Native["Rust 会话管理"]
  Channel["发布渠道能力"] --> Native
  Directory["系统目录授权与书签"] --> Native
  Native --> Sandbox["App Store 沙盒本地 Shell"]
  Native --> Local["GitHub 公证本地 Shell"]
  Native --> SSH["SSH 远程会话"]
  Sandbox --> Cap["会话能力声明与终端字节流"]
  Local --> Cap
  SSH --> Cap
  Cap --> UI
```

| 层 | 职责 |
| --- | --- |
| 工作区和渲染 | 复用现有 xterm.js、标签、分屏、主题、搜索、选择、粘贴、终端尺寸和流量控制。渲染器原样处理终端字节，根据会话能力声明调整操作入口（如受限中断按钮或边界提示）。 [TerminalPane](../../apps/frontend/src/components/terminal/TerminalPane.tsx) |
| 会话与进程 | 在现有 Rust 会话服务上扩展启动配置与生命周期管理。启动、写入、调整尺寸、中断、退出和清理均以会话 ID 为边界；`PtySession` 在 MAS 下持有该会话关联的目录授权守卫直到退出释放。 [PTY 会话](../../apps/desktop/src-tauri/src/terminal/session.rs) |
| 目录跟踪 | GitHub 版继续支持进程 `cwd` 查询；MAS 沙盒下 `/usr/sbin/lsof` 可能受限，由内置 Shell 配置上报 OSC 7 作为当前目录提示，原生层按已授权书签校验后用于标题展示与分屏继承。 [进程查询](../../apps/desktop/src-tauri/src/terminal/process.rs) |
| 发布渠道 | 保留两套 Tauri 打包配置。`get_runtime_info` 报告产品层入口；每次会话启动在 `TerminalSpawnResult` 中增量返回实际能力状态。 [运行时能力](../../apps/desktop/src-tauri/src/lib.rs) · [App Store 配置](../../apps/desktop/src-tauri/tauri.appstore.conf.json) · [GitHub 配置](../../apps/desktop/src-tauri/tauri.release.conf.json) |

建议在 `TerminalSpawnResult` 中增量返回结构化能力字段：
- `sessionKind`：`local` / `sandboxLocal` / `ssh`
- `cwdSource`：`authorizedFolder` / `containerFallback` / `project` / `home` / `remote`
- `interruptMode`：`ttySignal`（原生 PTY 控制终端） / `outOfBand`（带外中断命令）
- `jobControl`：布尔值，仅在原生层实际取得控制终端并验证通过时为 `true`

操作失败或权限失效原因采用结构化错误码，前端据此禁用不可用操作或引导重新授权。

## 3. 目录选择和会话授权

**把起始目录（`cwd`）、Shell 的 `HOME` 和启动脚本目录（`ZDOTDIR`）分别管理。**

| 用户操作 | 新会话的行为 |
| --- | --- |
| 首次启动或未配置默认目录 | App Store 版开箱即用应用容器内可写的 `terminal` 目录，**不主动弹窗索要外部目录或家目录**。标签显示可识别的目录名称，完整路径可查。GitHub 版沿用正常本机起始目录规则。 |
| 选择项目目录，或从 Code 打开终端 | 设置会话的 `cwd`。App Store 版先按祖先目录匹配验证授权，未授权时由用户通过系统选择器授权；项目目录只应用于 `cwd`，不覆盖 `HOME`。 |
| 默认目录移动、丢失或授权失效 | 给出重新选择入口，并允许用户明确回退到容器目录启动；若用户取消选择，保持原先设置。 |
| 更换默认目录或撤销授权 | 更换默认目录应用于之后的会话。撤销会删除保存的书签并阻止新会话继续使用；若存在旧会话仍持有访问权，明确提示用户关闭关联会话。 |
| 可选：用户主动授权本机家目录（高级项） | 仅作为设置中的纯可选入口，绝不强制或默认引导。仅在授权成功并验证子 Shell 可用后将其作为 `HOME`，新开终端仍可选择独立项目 `cwd`。 |

### 现有书签模块的必要改造

复用 [file_access.rs](../../apps/desktop/src-tauri/src/file_access.rs) 与 [FileAccess.swift](../../crates/storekit-bridge/native/FileAccess.swift)，但需针对终端场景完成 3 项扩展：

1. **祖先目录前缀匹配**：当前 `nodal_access_file` 仅按精确路径查表（`bookmarks[requested.path]`）。需支持为子目录（如从 Code 子目录打开、分屏继承 OSC 7 目录）匹配最近已授权的父目录书签，并核验真实路径防止符号链接逃逸出授权范围。
2. **会话级生命周期绑定**：在 `PtySession` 中持有该会话对应的 `Vec<file_access::Access>`（`cwd` 及可选 `HOME` 书签守卫），在子 Shell 启动和运行期间持续维持安全访问，会话退出与回收时自动释放。
3. **路径规范化对齐**：统一 Swift 侧（当前 `standardizedFileURL` 不解符号链接）与 Rust 侧（`canonicalize()` 解析符号链接，如 `/var` → `/private/var`）的路径匹配规则，避免书签查找误失配。

持久安全书签仅保存在本机，导出与同步只处理普通偏好。渲染器传来的路径、终端输出中的 OSC 7 标记和导入设置只表达意图，权限由原生层核实。

## 4. Shell 配置和终端交互

1. **应用内置基础 Shell 配置（第一期主线）**
   - 第一期以系统 `/bin/zsh` 为验收主线，其他系统 Shell（`bash`、`sh`）按各自启动方式单独验收。
   - GitHub 版维持正常登录环境（`-l`）。
   - App Store 版提供随应用打包的基础配置（可读提示符、彩色 `ls`、常用别名如 `ll`、历史、补全及 OSC 7 目录上报），历史与用户数据保存在应用可写目录并在升级时保留。
   - **代码改造点**：移除 MAS 侧 zsh 默认的 `-f` 参数（`-f` 会跳过所有启动文件）；保持 `is_blocked_user_env_key` 对前端 `extra_env` 中 `ZDOTDIR` 的拦截不变，改由后端通过 `build_command` 的 `trusted_env` 安全注入受控 `ZDOTDIR`。 [Shell 配置构建](../../apps/desktop/src-tauri/src/terminal/shell.rs)

2. **用户自定义配置（可选 / 尽力而为）**
   - 当用户主动开启“使用自己的 Shell 配置”且具备对应目录授权时，由后端构造启动参数加载用户配置，不修改用户原文件。
   - 明确预期与回退：沙盒内用户 `~/.zshrc` 调用外部工具链（如 Homebrew、`nvm`、未授权路径）可能报权限错误，界面需提供清晰的边界提示与一键切回“应用基础配置”的开关。

3. **PTY 语义、中断与作业控制的 Go / No-Go 设计**
   - 原始输入、全屏程序、粘贴与尺寸调整沿用现有会话传输；命令回显由 PTY 与 Shell 协调，验收单次回显。
   - **中断与作业控制分路径落地**：
     - **若阶段 1 确认沙盒可取得 `TIOCSCTTY`**：按原生 TTY 链路验证 `Ctrl+C`、`Ctrl+Z`、`jobs`、`fg`、`bg`，并声明 `interruptMode: "ttySignal"`、`jobControl: true`。
     - **若阶段 1 确认沙盒永久拒绝 `TIOCSCTTY`（高概率）**：MAS 本地会话明确声明 `interruptMode: "outOfBand"`、`jobControl: false`；提供带外中断命令（如 `terminal_interrupt(session_id)` 与对应 UI 入口）向当前会话目标进程发送 `SIGINT`，**不在前端劫持原始 `0x03` 字节流**，以免破坏 SSH 与全屏程序（`vim`、`less` 等）的按键语义。

## 5. 实施顺序

| 阶段 | 交付 | 完成条件（含 Go / No-Go 闸门） |
| --- | --- | --- |
| 1. 沙盒原生探针验证（决策闸门） | 用与 App Store 版一致的签名与 `Entitlements.appstore.plist` 搭建独立验收程序，复用生产书签与 PTY 模块。 | 明确得出 3 项实测结论：<br>1. `TIOCSCTTY` 是否可行（决定中断走 `ttySignal` 还是 `outOfBand`）；<br>2. 祖先目录书签匹配、跨重启恢复、会话级持有及符号链接逃逸拦截；<br>3. `set_controlling_tty(false)` 模式下 `hangup_process_group` / `force_kill_process_group` 是否能干净回收子进程及其派生命令（无孤儿进程）。 |
| 2. 产品接入 | 升级书签模块与 `PtySession` 权限持有；扩展 `TerminalSpawnResult` 能力字段；接入受控 `ZDOTDIR` 与 OSC 7 目录校验；按阶段 1 结论接入中断链路与设置页（含基础配置回退）。 | 完成首次开箱（容器目录）、选项目授权、子目录打开、分屏继承、权限失效恢复、撤销清理和退出回收；已有设置兼容读取；绝不在默认流程弹窗索要 `~`。 |
| 3. 发布候选验收 | 用实际签名的 MAS 候选包与 GitHub 公证候选包分别跑验收矩阵及 Build 26 SSH 回归。 | 共同通过项全部通过；按渠道核对签名权限、能力声明与 UI 边界提示，确认无误后交付发布包。 |

## 6. 发布验收矩阵

测试使用签名的 macOS 候选包、可清理的本地目录和独立 SSH 测试服务。自动化测试覆盖会话状态、路径校验与权限分支；系统选择器、真实键盘输入和进程清理通过原生验收覆盖。

### 共同通过项（MAS 与 GitHub 版均须通过）

| 场景 | 验收标准 |
| --- | --- |
| 终端工作区与渲染 | 验证单次回显、彩色 `ls` / `ll`、Tab 补全、历史、Unicode、粘贴、搜索、主题切换、窗口缩放与分屏。 |
| SSH 全功能回归 | 验证私钥、密码、错误主机密钥、交互式 SSH（含全屏程序与 `Ctrl+C`/`Ctrl+Z`）及本地、远程、动态 SOCKS5 转发的真实流量。 |
| 进程隔离与清理 | 中断仅作用于当前会话；关闭标签和退出应用后，核对本地子 Shell、派生前台命令与 SSH 子进程均已干净回收，无孤儿进程。 |

### 渠道差异验收项

| 场景 | App Store 沙盒版 | GitHub 公证版 |
| --- | --- | --- |
| 启动与目录授权 | 首次打开进入容器 `terminal` 目录且无家目录弹窗；选择项目目录及子目录时 `pwd` 正确、不改写 `HOME`；重启后书签仍有效；目录移动/撤销/取消选择行为正确；未授权路径与符号链接逃逸被系统拦截；分屏按校验后的 OSC 7 或默认授权目录启动。 | 按请求目录、活动项目或本机家目录启动；无需书签授权即可自由访问本机目录。 |
| Shell 配置与工具 | 默认应用内置 zsh 配置工作正常；系统内置命令（`/usr/bin`、`/bin`）可用；如启用可选用户配置，失败时可一键切回基础配置且 UI 说明沙盒边界。 | 正常登录环境，加载用户 `~/.zshrc` 及本机第三方工具链（如 Homebrew、用户自定义 `PATH`）。 |
| 控制键、全屏与作业控制 | 按阶段 1 结论验收中断链路（`ttySignal` 或 `outOfBand`），确保能取消输入并停掉前台测试命令；全屏程序按键与退出后模式恢复正常；能力字段如实声明 `jobControl` 状态。 | 原生 `Ctrl+C`、`Ctrl+Z`、`jobs`、`fg`、`bg` 与全屏程序全部按标准 TTY 语义工作。 |
