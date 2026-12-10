# Nodal Studio 终端模式深度评审

2026-12-10 · 仓库版本 1.8.3 · 基线提交 **6f601f0** · 对标 **iTerm2**

## 结论

Nodal Studio 已能承担从项目打开 Shell、并行跑命令、连接保存的 SSH 主机、阅读远程文件和把输出带入 Code / Agents 的工作流。分屏和模式切换时保留会话，输入失败时丢弃尚未发送的按键并由用户恢复，这两项值得保留。

现阶段最影响熟练度的是**操作结果的可预期性**。用户可以选对文本却复制到另一个词，可以在同一标签下把输入发给另一台主机，也可能在 SSH 退出时失去刚读到的报错。iTerm2 值得借鉴的地方是对选区、粘贴、会话结束和当前目标提供清楚、连续的控制。建议按下列顺序处理。

| 优先级 | 评审项 | 完成条件 |
| --- | --- | --- |
| P1 | T01 复制正确性，T02 文本粘贴，T03 SSH 截图，T04 程序写剪贴板 | 一个手势对应一个可见的来源和目标。复制内容准确，换行风险可预览，异步传输有明确状态，后台输出无法无声覆盖系统剪贴板。 |
| P1 | T05 活动窗格身份，T06 异常退出和关闭 | 输入前可辨明主机。异常结束后有原输出、原因和重连入口。 |
| P2 | T07 搜索与窄窗，T08 键盘与无障碍，T09 历史与集成 | 两侧栏与分屏同时打开时仍可搜索和复制。键盘可到达并退出所有输入和阅读区域。 |
| P2 | T10 手感与性能 | 在本地、SSH 和分屏刷屏下有同口径延迟、滚动、缩放、输入失败数据。 |
| P3 | 工作区恢复和进阶配置 | 可恢复标签布局与连接意图。按需求验证会话重接、进阶剪贴板和终端配置。 |

P1 影响复制内容、命令执行目标或故障诊断。P2 影响高频效率、可访问性或可测性。P3 扩展较长期的使用场景。

## 范围与实测

- **对象**覆盖桌面 Terminal 模式、本地项目 Shell、App Store 本地受限 Shell、保存的 SSH 会话、现有远程文件浏览、终端与 Code / Agents 的交接。Web 入口由运行时能力控制。Agent 独立终端只核对共用的键盘、渲染和剪贴板路径。评审时的工作树含远程当前目录修补和 SFTP 文件传输。后端结果包含这些在途改动的夹具复测。 [应用入口](../../apps/frontend/src/App.tsx#L1830) · [终端挂载](../../apps/frontend/src/App.tsx#L3280) · [SFTP 原生接入](../../apps/desktop/src-tauri/src/terminal/remote_transfer.rs)
- **前端回归**使用 Node 24.22.1，终端目录 9 个 Vitest 文件、128 项通过。部分用例在 jsdom 中替换了 xterm，另有对 xterm 实例的测试。 [工作区测试](../../apps/frontend/src/components/terminal/TerminalWorkspace.test.tsx) · [xterm 测试](../../apps/frontend/src/components/terminal/terminal-xterm.test.ts)
- **界面与输入**使用 macOS arm64 上的 Chromium 143.0.7499.4。以真实工作区组件、xterm 和产品样式渲染，使用隔离的会话桥、剪贴板和输入数据。覆盖了分屏与模式可见性、右键选区、搜索转复制、写入失败恢复、粘贴字节及批次、混合主机、异常退出，以及 1440×900 / 960×640 CSS px 的布局。数据终点为会话桥调用，剪贴板写入由夹具记录。
- **本机和 SSH**通过 Rust 默认构建的 25 项终端测试，覆盖真实本机 PTY 回显、尺寸、退出、zsh 命令标记与进程组。另用仓库的独立 OpenSSH 夹具通过 3 项集成测试，覆盖远端目录定位与文件读取、截图上传及离线取消、SFTP 文件与目录传输。 [PTY 测试](../../apps/desktop/src-tauri/src/terminal/mod.rs#L1282) · [OpenSSH 夹具](../../Scripts/fixtures/ssh-screenshot/check.py)
- **对标方式**使用 iTerm2 官方手册核对工作流和配置，触发条件以对应手册为准。当前快照的原生系统剪贴板、真实输入法、VoiceOver、WebView2、签名 App Store 及 SFTP 原生拖放手势仍需实机验收。手感章节引用了仓库 12 月 5 日的 WKWebView 实测，属于历史对照。 [iTerm2 使用手册](https://iterm2.com/documentation-general-usage.html) · [既有真机验收](DATABASE_QUERY_AND_TERMINAL_INPUT_REVIEW.md#macos-真机验收)

## 与 iTerm2 的工作流对照

| 工作流 | Nodal Studio 当前能力 | iTerm2 提供的参照 |
| --- | --- | --- |
| 建立工作环境 | 项目目录、本地 Shell 列表、保存的 SSH 主机、标签固定与重命名。已有离线、授权及宿主能力分支。 | Profile 可承载单会话的启动、外观、键位和关闭策略，Open Quickly 可从名称、主机或目录切到已有会话。 [Profiles 会话设置](https://iterm2.com/documentation-preferences-profiles-session.html) · [Open Quickly](https://iterm2.com/documentation-highlights.html#open-quickly) |
| 并行处理 | 标签拖排、两方向分屏、键盘焦点移动、分隔线可用方向键调整、单窗格最大化。同一标签可容纳不同 SSH 主机。 | 独立窗格可分屏、最大化及组织到新窗口，标签能表达会话输出和结束状态。 [General Usage](https://iterm2.com/documentation-general-usage.html) · [Maximize Active Pane](https://iterm2.com/documentation-menu-items.html#view-maximize-active-pane) |
| 选区和复制 | 文本选区、双击路径、复制路径与行列、复制命令输出，支持选中即复制及键盘复制模式。 | 可配置选区规则和尾换行，Smart Selection 识别语义对象，键盘可跨词、行、屏及标记移动，也支持矩形选区。 [Selection 设置](https://iterm2.com/documentation-preferences-general.html#selection) · [Smart Selection](https://iterm2.com/documentation-smart-selection.html) · [Copy Mode](https://iterm2.com/documentation-copymode.html) |
| 粘贴与审阅 | 文本交给 xterm，支持应用声明的 bracketed paste。附件工作流可将截图发到关联 SSH 主机，项目/Agent 发来的命令另有换行防护。 | 高级粘贴可先看、编辑、变换文本，支持慢速发送、多行和尾换行提醒，剪贴板历史可检索并可选落盘。 [Paste Special 和 Paste History](https://iterm2.com/documentation-menu-items.html) |
| 查找与回看 | 当前窗格的增量搜索、大小写、正则、上/下一项，支持从命中进入复制模式。OSC 133 提供命令跳转、退出码和输出定位。 | 搜索可用正则，Shell Integration 支持命令标记和对单条命令输出缩小搜索范围。Instant Replay 能回看交互程序覆盖前的画面。 [正则搜索](https://iterm2.com/documentation-highlights.html) · [Shell Integration](https://iterm2.com/documentation-shell-integration.html) · [Instant Replay](https://iterm2.com/documentation-menu-items.html#view-start-instant-replay) |
| 断开、恢复与长任务 | 切换应用工作模式仍保留 PTY 和滚动缓冲。退出应用时回收 PTY。固定单窗格和部分启动失败有重启入口。 | 可配置会话结束行为及有作业时的关闭提醒。Session Restoration 有独立的长生命周期进程支撑，tmux 集成也可提供重接。 [会话设置](https://iterm2.com/documentation-preferences-profiles-session.html) · [Session Restoration](https://iterm2.com/documentation-restoration.html) · [tmux Integration](https://iterm2.com/documentation-tmux-integration.html) |
| 把终端用于项目和运维 | 保存主机与隧道、同会话文件浏览、截图路径送入 CLI、项目路径直接到 Code、选区或命令输出进入 Agent 草稿。 | Shell Integration 以目录、标记、拖放传输和命令上下文串联日常任务。Nodal Studio 可把同一上下文贯穿到项目文件和 Agent 草稿。 [文件与命令集成](https://iterm2.com/documentation-shell-integration.html) · [Nodal Studio 工作流](../../README.md#terminal) |

## P1 交互问题

### T01 右键替换已有选区，搜索也能触发选中即复制

在 macOS 键位的 Chromium 夹具中，双击 **README.md:12:6** 后，⌘C 得到整段定位。保留选区并在另一行的单词上右键，再选「复制」，桥接收到的是 **review**。现有保护监听的是 mousedown，xterm 在随后发生的 contextmenu 上仍有 macOS 原生风格的选词逻辑，自定义菜单读到了它改写后的选区。鼠标右键触发的是菜单，已有选区应保留到用户明确改变它。空选区时可以提供单独的「复制此词／路径」。 [当前右键保护](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L408) · [菜单捕获选区](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1267) · [xterm 的右键选词选项](https://xtermjs.org/docs/api/terminal/interfaces/iterminaloptions/#optional-rightclickselectsword)

开启「选中即复制」后，键入搜索词 **review marker** 已向剪贴板桥写入一次，期间没有触发复制命令。搜索和键盘选取会改变 xterm 选区，当前回调只排除了复制模式。按触发来源区分用户选区、搜索命中和程序定位。默认的显式复制交互可以保留，选中即复制开启时仅在用户完成鼠标选择后操作。 [选区变化回调](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L623) · [搜索选区](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1179) · [默认设置](../../apps/frontend/src/platform/settings-defaults.ts#L20)

对右键复制、键盘复制、路径、命令输出和 Tab ID 使用同一结果反馈。夹具中原生桥与浏览器后备均返回失败时，常规 ⌘C 没有错误提示，而复制模式已有成功、失败、空选区三种状态。命令输出及 Tab ID 的部分入口在等待写入结果前即显示成功。普通复制应保持快，只在失败时主动提示。复制路径、命令输出或 Tab ID 等动作在确认写入成功后再提示。 [复制桥](../../apps/frontend/src/components/terminal/terminal-clipboard.ts#L32) · [复制模式反馈](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1218) · [命令输出复制](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L1123) · [Tab ID 复制](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L1160)

### T02 源自剪贴板的换行会直接到达 PTY

夹具把带尾换行的无害两行样本文本交给浏览器 paste 事件。普通模式下，尾部和行间的 LF 都以 CR 到达会话桥。开启 bracketed paste 后，整段被包在终端应用声明的边界内。普通 Shell 可能把粘贴文本自带的 CR 当作提交当前行。项目打开并带入命令时已经清理尾换行，且多行要求 bracketed paste。普通粘贴仍缺少等效的意图判断。 [剪贴板菜单路由](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L212) · [原生 paste 路由](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1805) · [项目命令粘贴](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L832)

让原生事件、菜单、非 Mac 的 Ctrl+Shift+V 和跨工作区带入文本共用一套粘贴策略。单行、无尾换行的纯文本保持一步完成。风险分支应在字节进入 PTY 前提供内容预览、行数和实际目标。普通缓冲区的多行、尾换行、无法判断提示符状态的大段文本是需要覆盖的场景。全屏编辑器或其他已声明 bracketed paste 的应用沿用其终端协议，改写制表符或换行通过显式操作完成。对已发送部分字节的长粘贴，取消应停止后续批次，并保留当前输入供核对。普通菜单粘贴读取剪贴板失败时，也应提示失败和可用的重试入口。 [iTerm2 的粘贴选项](https://iterm2.com/documentation-menu-items.html#edit-paste-special-warn-before-multi-line-paste)

### T03 SSH 截图与文本的处理顺序取决于入口

在保存的 SSH 终端中先触发一张截图粘贴，保持模拟上传未完成，再触发原生纯文本 paste。后到的文本先进入 PTY 写入桥。图片上传结束后出现「插入路径」，按下才送出路径。菜单粘贴的文本和图片共享队列，原生纯文本直接由 xterm 处理，并使上传前保存的输入版本失效。输入版本保护使迟到的路径等待手动插入。几种粘贴入口的顺序语义有差异。 [队列和输入版本](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L197) · [原生事件分支](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1805)

把一次粘贴视为一次带目标会话的操作。菜单、系统粘贴和快捷键按同一顺序提交快照。上传中可取消，或由用户明确选择先发文本。格式同时包含图片和文本时，提供「粘贴纯文本」和明确写出主机名的截图入口。保留上传期间输入变化后手动插入路径的交互，并且在目标窗格切换、过期或断开时要求重新确认。目标说明应指出图片落在保存的 SSH 连接对应主机的临时目录。该目录受远端保留策略影响，进入容器或二次 SSH 后的 Shell 可能无法访问。 [截图上传和限制](../../README.md#terminal) · [上传后状态与插入](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1823)

原生 OpenSSH 夹具已验证有效图片的真实传输、大图通道及离线取消。桌面截图支持 PNG/JPEG、上限 16 MiB，并依赖既有会话的私有复用通道。建议以「上传到…」「已上传，待插入」「已取消」「失败」表示生命周期，提示中包含实际主机。 [上传实现及测试](../../apps/desktop/src-tauri/src/terminal/screenshot.rs) · [连接复用](../../apps/desktop/src-tauri/src/terminal/ssh_channel.rs)

### T04 OSC 52 写系统剪贴板缺少会话侧控制

普通终端和 Agent 终端都会将解析通过的 OSC 52 写入系统剪贴板。当前分支是写入型，源码中未见按主机或会话授权、可见性判断或反馈。因为切换标签和模式时会话继续接收输出，后台输出也可能改变用户随后要粘贴的内容。剪贴板是系统级状态，选择动作与终端程序发出的写入应有各自的权限与反馈。 [普通终端 OSC 52](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L559) · [Agent 终端 OSC 52](../../apps/frontend/src/components/agents/AgentSessionTerminal.tsx#L324) · [剪贴板桥](../../apps/desktop/src-tauri/src/terminal/mod.rs#L905)

为 tmux、编辑器和已信任的 CLI 保留可用的程序写入路径，提供会话级的明确开启选项。未授权或后台会话默认保留用户当前剪贴板。允许写入时标明来源。普通终端与 Agent 共用策略，交互复制仍可直接使用系统剪贴板。iTerm2 把程序写入和传出剪贴板内容放在不同设置。 [iTerm2 剪贴板设置](https://iterm2.com/documentation-preferences-general.html#selection)

### T05 混合主机分屏时，标签身份和输入目标分离

夹具先打开 **Staging Linux**，再用主机菜单把 **Build Linux** 打开到同一标签的分屏。标签仍叫 Staging Linux，活动窗格接受的测试键进入 Build Linux 会话。右侧会话详情打开时能找到活动主机，普通分屏里可靠的主机提示仍依赖 Shell 输出及很细的活动窗格标记。程序可以改变显示标题，改名也会覆盖默认标题，因此从标签推断目标会出错。 [打开 SSH 分屏](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L466) · [标题优先级](../../apps/frontend/src/components/terminal/terminal-tree.ts#L292) · [会话详情](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L992) · [分屏焦点样式](../../apps/frontend/src/styles/terminal.css#L1189)

在混合会话、断开或活动窗格切换时，让每个窗格可见地显示 `本地 / SSH · 主机别名`，并在复制、粘贴和文件视图中重复使用同一身份。会话类型和主机来自启动上下文，动态标题与报告目录用作补充。提示要覆盖已选择窗格与实际键盘焦点的区别，例如搜索框取得焦点时，主机名仍可见，键盘编辑的对象是搜索框。iTerm2 的状态栏可作为信息密度参考。 [iTerm2 Status Bar](https://iterm2.com/documentation-status-bar.html)

### T06 SSH 异常退出会带走诊断输出

模拟 SSH 活跃会话运行超过 1.5 秒后收到 255，标签立即消失，界面没有留下退出状态，无法复制其滚动缓冲。当前判断主要依赖存活时间和是否为固定的单窗格，较迟的异常结束与交互式正常退出走相同关闭路径。手动关闭也主要按固定状态防误触。 [退出处理](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L647) · [固定标签关闭](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L612) · [当前退出标记与重启入口](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1856)

让异常或原因不明的结束先成为可阅读的状态。保留错误尾部、主机和退出信息，以及「重新连接」「复制最后输出」「关闭」。保留视图时确保对旧会话发送零字节。主动重连建立独立的新会话，已失效的输入和上传请求不应跨会话。对正常退出可沿用快捷关闭，对含活跃任务的手动批量关闭按已知运行状态给出一次选择。SSH 连接状态还应区分进程已启动、正在连接、已连通以及已结束，PTY 句柄返回时暂不足以确认远端会话已准备就绪。 [SSH 启动链路](../../apps/desktop/src-tauri/src/terminal/mod.rs#L412) · [前端设置运行态](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L960) · [iTerm2 会话结束和关闭提示](https://iterm2.com/documentation-preferences-profiles-session.html)

## UI、UX 与日常操作

### T07 搜索控件在窄分屏被裁切，成功匹配缺少计数

深浅色界面都能清楚区分字符区、SSH 主机列表和详情区。标签内把名称、分屏数和关闭按钮放在一起，终端工具紧靠字符区。宽屏的主要干扰是搜索浮层会覆盖第一行的一部分。最小窗口附近，两侧栏优先占据空间，搜索控件会越过窗格边界。

| 工作区尺寸 | 主列宽度 | 活动窗格宽度 | 拟合网格 | 搜索栏 |
| --- | ---: | ---: | ---: | --- |
| 1440×900 | 836 px | 418 px | 55 列 × 47 行 | 362 px 宽，四个右侧按钮都在窗格内。 |
| 960×640 | 356 px | 178 px | 21 列 × 32 行 | 154 px 宽，输入框缩到接近空槽，关闭按钮右缘超过窗格 27 px，被父容器裁切。 |

数据取自默认 13 px 字体、SSH 侧栏和 280 px 详情栏均展开、左右等分的工作区夹具，单位为 CSS px。Tauri 配置给出的默认窗口最小宽度和高度为 960×640，桌面外壳与缩放还会改变实际工作区。搜索栏有宽度上限和固定最小宽度的按钮，Copy Mode 栏会换行，搜索栏当前没有同等的窄宽处理。 [Tauri 窗口配置](../../apps/desktop/src-tauri/tauri.conf.json#L14) · [分屏裁切样式](../../apps/frontend/src/styles/terminal.css#L1082) · [当前搜索栏尺寸规则](../../apps/frontend/src/styles/terminal.css#L1420)

同一夹具中有两处 **review marker**。搜索命中并能进入复制模式，计数区为空。当前调用 SearchAddon 时没有传入用于搜索高亮的 decorations 配置，依赖该配置的结果通知没有计数可供 UI 显示。无结果和正则输入失败共用文案，正则输入还缺少可操作的错误说明。 [搜索结果监听](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L634) · [搜索选项及错误处理](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1165) · [搜索栏状态](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1663)

建议优先给活动窗格保留可读网格。窄窗时详情栏可切成按需面板，搜索可用两行布局，或让大小写、正则进入「搜索选项」菜单。输入、结果计数、上/下项、关闭须始终可操作。搜索范围明确显示「当前窗格」，后续再加「当前命令输出」。命中、无命中、正则错误及当前匹配索引采用独立状态。用鼠标收起、Esc 关闭、Tab 导航和搜索转复制共同验收。 [iTerm2 正则搜索](https://iterm2.com/documentation-highlights.html#regular-expression-search) · [按命令缩小搜索范围](https://iterm2.com/documentation-shell-integration.html)

### T08 键盘、输入法、指针与无障碍

| 任务 | 已实现或已观察 | 评审判断 |
| --- | --- | --- |
| 输入及控制键 | Mac 纯 Ctrl 序列交给终端，⌘C / ⌘V 属于宿主编辑动作。非 Mac 使用 Ctrl+Shift+C / V。夹具验证 Ctrl+C 到写入桥为 03，Shift+Enter 为 ESC+CR。 | 把键位说明放在可搜索的命令入口，按「应用动作、终端动作、TUI」覆盖冲突。普通缓冲区的 Option/Cmd 行编辑映射也会影响运行在普通缓冲区的应用，需覆盖 vi/readline/emacs 键位和内嵌 TUI。 [键盘处理](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L658) · [输入序列](../../apps/frontend/src/components/terminal/terminal-input.ts#L19) |
| 标签与窗格焦点 | Ctrl+Tab 及数字、括号组合可切标签。标签栏实现方向键、Home/End 和键盘菜单。夹具中标签栏可以连续左右导航，零字节进入会话。切回 Terminal 模式后焦点回到活动 xterm。 | 把此状态作为回归基准。明确区分「标签已选择」「窗格已选择」「终端正在接收键盘」。补齐搜索、文件阅读和菜单出口后的焦点契约，给键盘用户可发现的入口。 [标签键盘交互](../../apps/frontend/src/components/terminal/TerminalTabBar.tsx#L254) · [窗格恢复焦点](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1109) · [分隔线键盘交互](../../apps/frontend/src/components/terminal/TerminalSplitTree.tsx#L150) |
| 中文 IME | 应用对 composition、旧式 229、活跃预编辑三种情况有路径，WKWebView 有候选位置固定处理。仓库已有真实 macOS 拼音提交一次、Esc 零字节的历史证据。 | TUI、远程路径框、快捷键、缩放、组合中切窗格应一起测试。以系统候选真实出现在光标下方为通过条件，合成浏览器事件只验证前端路由。 [预编辑拦截](../../apps/frontend/src/components/terminal/terminal-input.ts#L6) · [WKWebView 候选定位](../../apps/frontend/src/components/terminal/terminal-xterm-core.ts#L58) · [历史系统拼音验收](DATABASE_QUERY_AND_TERMINAL_INPUT_REVIEW.md#系统简体拼音候选窗) |
| 鼠标和触控板 | 路径双击、修饰键打开链接、标签拖排与分隔线拖动可用。xterm 启用了 Mac Option 强制选择的能力。 | 真实设备上分别检查精细滚动、拖出窗格边缘自动滚动、Control-click、右键和 tmux/vim 鼠标捕获下的强制选择。避免在移动鼠标时额外改变会话、选区和剪贴板。 [终端交互选项](../../apps/frontend/src/components/terminal/terminal-xterm-core.ts#L29) · [链接鼠标处理](../../apps/frontend/src/components/terminal/terminal-links.ts#L124) · [xterm 选项](https://xtermjs.org/docs/api/terminal/interfaces/iterminaloptions/) |
| 无障碍 | 夹具里的两个输入框均名为 `Terminal input`。产品给标签和窗格渲染了 ARIA role，缺少标签与面板的明确关联，xterm 选项也没有启用面向屏幕阅读器的输出呈现。 | 输入名包含窗格和主机，使用 `aria-controls` / `aria-labelledby` 连接标签与面板。提供可切换的终端可访问性配置及可定位输出，刷屏时控制朗读频率。分屏高对比和减少动态效果已有部分 CSS，需用 VoiceOver、Narrator、系统对比度与仅键盘复测选择反馈。 [标签](../../apps/frontend/src/components/terminal/TerminalTabBar.tsx#L254) · [面板](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L920) · [对比度覆盖](../../apps/frontend/src/styles/terminal.css#L1404) · [xterm screenReaderMode](https://xtermjs.org/docs/api/terminal/interfaces/iterminaloptions/#optional-screenreadermode) |

### 选区、复制模式和菜单细节

- **文本保真**。普通复制取 xterm 的选区文本，路径动作可返回文件名或含行列的位置，命令输出由滚动缓冲中的标记提取。建立明确的剪贴板文本契约，分别验收视觉软折行、真实硬换行、尾部换行、制表符、前置空格、全角与组合字形。普通日志和命令复制优先保留原有结构，「复制为一行」「带样式复制」「复制带 ANSI」适合独立动作。Mac 系统桥对文本有 2 MiB 限制，Web 后备的结果另行处理，选中大量输出时应说明实际成功或失败。 [复制选区](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L819) · [文本提取](../../apps/frontend/src/components/terminal/terminal-command-history.ts#L191) · [原生复制校验](../../apps/desktop/src-tauri/src/terminal/mod.rs#L905) · [iTerm2 选区设置](https://iterm2.com/documentation-preferences-general.html#selection)
- **键盘选区**。夹具从搜索命中进入复制模式，Enter 复制、Esc 回到原 xterm，产生零输入字节。当前支持方向键和 Shift 扩选，固定到普通缓冲区的标记。缩放、替代屏切换或标记失效会退出。优先加按词、行首尾、按屏和相邻命令标记移动，明确告知「选区已因输出或尺寸变化结束」。矩形选择适用于日志列和表格，放在普通选区行为稳定之后。iTerm2 复制模式保留冻结视图，Nodal 可先用可识别的选区锚点与只读快照提供可重复复制。 [复制模式导航](../../apps/frontend/src/components/terminal/terminal-copy-mode.ts#L44) · [窗口尺寸和缓冲区变化](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L435) · [iTerm2 Copy Mode](https://iterm2.com/documentation-copymode.html)
- **菜单认知成本**。当前上下文菜单同时承载编辑、文件跳转、Agent 交接、命令导航、分屏、重置和关闭。优先显示与当前位置相关的动作，首屏始终放复制、粘贴和查找。危险或会清理状态的动作清楚叫作「清除滚动缓冲」「重置终端」「关闭窗格」。提供键盘菜单入口，并用非危险测试区分清除显示、重置终端协议状态和新建 Shell。 [现有窗格菜单](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1429) · [清理与重置](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L343) · [iTerm2 的清理命令](https://iterm2.com/documentation-menu-items.html#edit-clear-scrollback-buffer)

### T09 滚动、历史与上下文集成

- **滚动与定位**。普通缓冲区可滚动查找，默认保留 5,000 行，设置范围 500–50,000。项目内 Markdown 打开前记录原视口标记，回到终端时尝试定位。建议明确「正在查看历史」和「回到底部」，缩放和活跃输出时保住阅读锚点。测试尾部跟随、阅读旧日志、选区拖动、切换 Tab、进入及离开替代屏。对被淘汰的日志、全屏覆盖、已重置的范围分别说明当前可回看的内容。 [设置项](../../apps/frontend/src/components/SettingsPage.tsx#L770) · [Markdown 视口锚点](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L155) · [恢复视口](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1126)
- **命令语义**。本地受管 zsh 可发出 OSC 7/133，标记目录、命令边界和退出码。前端最多维护 128 条命令摘要，详情默认展示最近 12 条，可筛失败。可靠的 CWD 和滚动标记让「跳到失败、复制这条命令的输出」成为可用的工作流。对没有可识别集成标记的 Shell，明确提示命令级导航的可用性。对仍有摘要但输出已被淘汰或替代屏覆盖的命令，保持行可读，分别说明可跳转、可复制和可发送状态。 [zsh 集成](../../apps/desktop/src-tauri/src/terminal/shell-integration.zsh#L26) · [命令缓冲](../../apps/frontend/src/components/terminal/terminal-command-history.ts#L47) · [命令输出读取](../../apps/frontend/src/components/terminal/terminal-command-history.ts#L413) · [详情限制](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L255)
- **输出到项目**。相对路径只有在能关联对应输出的 CWD 时才有有效上下文。解析到项目源码可接上 Code，Markdown 可在终端中打开为阅读标签。本机路径链路具备目录和工作区校验，远程任意路径需要显式按该 SSH 会话解释。保留现有语义链接策略，并把「打开在 Code」「在远程文件中打开」「复制路径」做成目的地不同的动作。 [本地链接上下文](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L134) · [原生本地路径解析](../../apps/desktop/src-tauri/src/terminal/links.rs)
- **端口发现**。终端数据入口对输出扫描常见的 loopback URL，记录会话与启动目录，工具栏全局显示最多三个仍标记存活的候选。SSH 输出中的 localhost 语义属于远端会话。本机预览候选应有本机来源或明确绑定的转发规则，并显示所属会话／项目。建议用同端口的本机服务与 SSH 输出对照验收。 [输出扫描入口](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L907) · [端口记录与探测状态](../../apps/frontend/src/components/terminal/terminal-preview-ports.ts#L105) · [工具栏端口](../../apps/frontend/src/components/terminal/TerminalTabBar.tsx#L452)
- **输出到 Agent**。「选区／命令输出 → 草稿」带上命令、退出码与目录，附件会移除控制符、按规则遮盖已识别的敏感内容，并把终端证据限制为 8,000 字符。交接界面应看到实际发送范围、截断和脱敏次数，以及输出来自哪台主机。以用户确认的草稿内容作为最终发送内容。 [草稿附件构建](../../apps/frontend/src/components/agents/agent-draft-attachments.ts#L175) · [工作区交接](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L192)

## 能力边界和配置

| 运行形态 | 当前设计 | 对用户应可见的行为 |
| --- | --- | --- |
| 本机桌面完整版 | 使用真实 PTY、登录 Shell 和项目工作目录。zsh、bash、fish 等配置按系统发现，Windows 源码路径含 PowerShell、cmd 等主机选项。 | 创建分屏时，说明继承的 Shell 和目录。快捷键、Unicode 宽度、环境变量与原生剪贴板分别在 macOS / Windows / Linux 实测。 [Shell 配置](../../apps/desktop/src-tauri/src/terminal/shell.rs#L121) · [Windows Shell](../../apps/desktop/src-tauri/src/terminal/shell.rs#L489) |
| App Store 本地 | 默认容器目录，系统选择器可授权项目目录及可选 HOME，具备受管 zsh 配置。使用带外 SIGINT 时无完整作业控制入口。 | 在会话身份旁显示「容器 / 已授权目录」和可用的中断能力。授权失效时保留重新选择与在容器启动这两个明确动作。分别验证项目目录、HOME、撤销和本地外部工具链。 [沙盒上下文](../../apps/desktop/src-tauri/src/terminal/shell.rs#L369) · [恢复入口](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1856) |
| 保存的 SSH 主机 | 主机库、标签分类、认证、转发规则与远程 Shell 联动。完整版和 App Store 的认证能力有分支，沙盒首版要求可信 known_hosts，拒绝系统 Agent，并限制 ProxyJump。隧道重连属于隧道能力。 | 将 SSH Shell、端口转发、文件复用通道分别显示状态。连接失败提供对应操作，例如更新凭据、检查主机密钥、关闭离线或手动重连。 [SSH 主机准备](../../apps/desktop/src-tauri/src/ops/tunnel.rs#L63) · [隧道重连](../../apps/desktop/src-tauri/src/ops/tunnel.rs#L656) · [沙盒签名历史验收](../MAC_APP_STORE_SANDBOX_COMPATIBILITY_ACCEPTANCE.md) |
| 远程文件 | 受控 UI 夹具打开了 SSH 主机目录和 README，显示只读，关闭后焦点回到 Files 按钮。远端文件预览以 UTF-8 文本为主，预览上限 512 KiB，目录约束为 2,000 项。远程工作目录修补可在缺少 OSC 7 时尝试从共享连接查找活动 Shell，失败后可输入绝对路径。 | 显示主机／目录来源、已截断、超时、离线、权限错误和重试状态。测试二次 SSH、容器、同主机并发与连接关闭。对 SFTP 补齐原生拖放目标、同名文件、进度、取消清理和系统文件选择验收。 [远程文件预览](../../apps/frontend/src/components/terminal/TerminalRemoteFiles.tsx#L161) · [远程读取上限](../../apps/desktop/src-tauri/src/terminal/remote_files.rs#L14) · [远程目录定位](../../apps/desktop/src-tauri/src/terminal/remote-cwd.sh) |
| 缺少私有 SSH 复用通道 | 普通交互 SSH 可运行，基于 Unix socket 的截图和远程文件入口按能力收起。Windows 在本次源码路径中返回无复用 socket。macOS 有原生剪贴板写桥，其余平台主要走 Web 后备。 | 对替代能力给一个可检索的说明，例如「需要支持会话复用的保存主机」及纯文本粘贴入口。发行包需要分别验证。 [通道能力](../../apps/desktop/src-tauri/src/terminal/ssh_channel.rs#L7) · [入口条件](../../apps/frontend/src/components/terminal/TerminalWorkspace.tsx#L860) · [平台剪贴板](../../apps/desktop/src-tauri/src/terminal/mod.rs#L895) |

### 评审期间接入的 SFTP 传输

工作树新增了远程文件树的拖放、选择文件或文件夹上传、文件或文件夹下载。远程目标取自当前文件树的目录，传输通过关联 SSH 会话打开 SFTP 子通道。状态区域显示方向、路径、字节和项目计数，以及取消和失败反馈。传输状态按会话保存。OpenSSH 夹具已验证文件和目录的往返传输、同名拒绝以及取消清理。下载状态目前展示远程源路径，本地保存位置来自系统选择器，建议完成态向用户显示保存目录。文件面板关闭后，活动会话的 Files 按钮已经显示忙碌态。切换到其他标签时，可用带主机名的后台任务提示保留回到传输的入口。 [远程文件菜单](../../apps/frontend/src/components/terminal/TerminalRemoteFiles.tsx#L180) · [传输状态](../../apps/frontend/src/components/terminal/TerminalRemoteTransferStatus.tsx#L38) · [工具栏忙碌态](../../apps/frontend/src/components/terminal/TerminalTabBar.tsx#L471) · [SFTP 夹具用例](../../apps/desktop/src-tauri/src/terminal/remote_transfer/copy.rs#L719) · [原生传输入口](../../apps/desktop/src-tauri/src/terminal/remote_transfer.rs#L278)

### 外观与配置质量

默认 13 px、1.25 行高，支持应用主题、Nord 与 Solarized Light，自定义字体、字号、光标形状、宽度、颜色与失焦样式，xterm 设置了字符的最低对比度。深浅色夹具中，终端字符区都能与详情面板区分，ANSI 色与等宽布局清楚。活动分屏的信号主要是一枚 2 px 左侧标记与其他窗格的弱遮罩，在高密度日志中可再提高焦点信号。状态用文本和图标表达，颜色继续补充识别。 [外观配置](../../apps/frontend/src/components/SettingsPage.tsx#L702) · [字体与对比度](../../apps/frontend/src/components/terminal/terminal-xterm-core.ts#L29) · [当前窗格样式](../../apps/frontend/src/styles/terminal.css#L1189)

建议增加实时字体样例，用路径、CJK、组合字符、emoji、等宽线条、ANSI 反色和选择态一起验证。Unicode 11 处理的是字符宽度基础，常见字体回退、ZWJ 序列、模糊宽字符、Nerd Font 图标和高 DPI 下的网格、鼠标命中、复制文本需要同一份样本。可先把常用主机和工作树绑定到少量设置组，再逐步补 Profile、按主机键位、显示行距及配色导入。iTerm2 的每会话设置与配置入口适合作为信息架构参照。 [xterm 初始化](../../apps/frontend/src/components/terminal/terminal-xterm-core.ts#L109) · [主题实现](../../apps/frontend/src/components/terminal/terminal-theme.ts) · [iTerm2 会话外观设置](https://iterm2.com/documentation-general-usage.html#edit-current-session)

## T10 手感与性能

**快速输入有好的基础。** 首个输入在队列空闲时立即提交，后续按到达顺序走最多 32 KiB 的批次。Chromium 夹具贴入 130,000 个 ASCII 字符，桥接收到 32,768、32,768、32,768、31,696 字节四批。模拟写入失败后，后续 Enter 没有被提交，点「恢复输入」后才收到新的按键。真实 Rust PTY 测试覆盖单次回显、调整行列和进程退出。 [输入队列](../../apps/frontend/src/components/terminal/terminal-input.ts#L41) · [输入暂停条](../../apps/frontend/src/components/terminal/TerminalInputPausedBanner.tsx)

**空间变化和后台输出会改变手感。** 分屏的 React key 稳定，分隔线以帧为单位更新，ResizeObserver 合并 fit，PTY 仅收到变化后的有效尺寸。夹具新建两个窗格和另一个标签共启动三次，来回切换标签和工作模式后累计仍是三次启动、零次关闭。切到不可见状态的窗格释放 WebGL，但仍可解析输出。输出按 xterm 写入回调确认，前端在 16 KiB 或 80 ms 刷 ACK，原生以 256/64 KiB 水位节流。真实手感取决于回显、绘制、视口与键盘焦点一起连续。 [分屏布局](../../apps/frontend/src/components/terminal/TerminalSplitTree.tsx#L13) · [尺寸更新与 ACK](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L853) · [WebGL 生命周期](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L1092) · [原生流控](../../apps/desktop/src-tauri/src/terminal/session.rs#L19)

仓库上一轮 macOS WKWebView / OpenSSH 实测，以匹配回显后第一次 xterm 渲染为计时终点。

| 历史工况 | 匹配样本 | 按键到渲染 P95 |
| --- | ---: | ---: |
| 本机 OpenSSH，低负载 | 110 | 28 ms |
| 本机 OpenSSH，约 1,025 KiB/s 持续输出 | 105 | 35 ms |
| 加 40 ms RTT，约 1,025 KiB/s，约 34 秒 | 600 | 71 ms |
| 异机 SSH，约 65 KiB/s | 600 | 1,774 ms |

最后一组按键到发起 Tauri 写入的 P95 为 1 ms，独立 OpenSSH 命令行也出现了传输积压。历史异机样本同时受到网络、远端与输出排队的影响。当前夹具验证了顺序与状态，当前产品的键到屏幕分位数以及与 iTerm2 的同机速度差异尚待采样。 [本机 SSH 真实样本](DATABASE_QUERY_AND_TERMINAL_INPUT_REVIEW.md#openssh-终端输入) · [持续输出对照](DATABASE_QUERY_AND_TERMINAL_INPUT_REVIEW.md#macos-持续输出与网络延迟对照) · [异机结果](DATABASE_QUERY_AND_TERMINAL_INPUT_REVIEW.md#test-机器异机验收)

下一轮把「顺滑」落实到时延、掉帧与操作连续性。

- **同口径时延**。固定机器、电源状态、字体、字号、窗口、Shell、输出速率、分屏数与 SSH 路径。每个场景至少匹配 100 次输入，记录按键 → 提交桥 → PTY 或远端回显 → xterm 首帧。统计 P50、P95、P99、匹配率和最大值。先采用本机空闲 P95 ≤ 32 ms、持续输出 P95 ≤ 50 ms 作为评审预算。SSH 同时报告 RTT、回显阶段和应用侧处理时间，横向对照使用同一台机器和外部可观测的键到像素计时。
- **连续性**。跑滚到旧日志时持续输出、边选边刷屏、搜索后拖分隔线、快速缩放、隐藏后恢复及 WebGL 退回标准渲染，记录滚动锚点偏移、选区丢失、尺寸更新次数和帧耗时。分屏数增加时同步采样 CPU、内存和会话切换停顿。
- **积压和故障**。批次已限长，待发送字节总量仍可随长粘贴和慢写入累积。ACK 调用失败目前被忽略，源码上若长时间缺失确认可能顶到输出水位。用受控慢桥、拒绝写与丢失确认验证有限队列、诊断和恢复。测量数据量、排队和耗时即可，避免为性能记录保存终端原文。 [待发送字节](../../apps/frontend/src/components/terminal/terminal-input.ts#L41) · [ACK 调度](../../apps/frontend/src/components/terminal/TerminalPane.tsx#L871) · [现有输入采样](../../apps/frontend/src/components/terminal/terminal-input-perf.ts)

## 改进批次

1. **输入与会话可靠性**。先解决 T01 至 T06。公共剪贴板层负责来源、类型、目标、会话版本和成功反馈。会话层持有真实目标和结束状态。用户可直接感知的完成条件是准确复制、明确粘贴、操作目标一致，以及异常后能看到和带走诊断输出。
2. **短路径和可访问性**。解决 T07 至 T09。优先交付窄窗下可用的搜索、可识别的当前窗格、可达的键盘工具和命令范围。为常用操作保留低摩擦路径，把较少使用的模式放到菜单与命令面板。按 T10 的数据复测同一批工作流。
3. **工作区恢复与高级能力**。先保存标签名、位置、分屏比例、项目路径和 SSH 配置引用。用户打开时能理解哪些会话需要重新连接。对实际进程重接单列本地会话服务或已有 tmux 会话的设计评审。高级粘贴、短期历史、语义选区和进一步的 Profile 按复用场景逐步交付。持久终端历史采用显式开启、可清理的设置。 [当前内存状态](../../apps/frontend/src/components/terminal/terminal-store.ts#L79) · [应用退出清理](../../apps/desktop/src-tauri/src/lib.rs#L3075) · [iTerm2 会话恢复](https://iterm2.com/documentation-restoration.html)

### 发布前验收矩阵

| 场景 | 操作与期望 | 覆盖范围 |
| --- | --- | --- |
| 选择和复制 T01 | 拖选多行与双击 `README.md:12:6`。移到另一行右键，再用菜单与 ⌘C／Ctrl+Shift+C 复制。比对剪贴板字符串与原选区。选中即复制开启后，搜索、命令跳转和链接悬停产生零次剪贴板写入。 | 本地及 SSH，原生剪贴板，鼠标／触控板各一次。 |
| 复制内容 T01 | 比对软折行、真实尾换行、空行、缩进、CJK、组合字符、emoji、路径和 ANSI 输出。桥接失败必须反馈，导出长选区时显示结果。 | 13 px 和大字号，浅／深主题，命令输出与文件预览。 |
| 纯文本粘贴 T02 | 覆盖短单行、CRLF、多行、尾换行、制表符及大段文本。逐字节验证原生 paste、菜单、快捷键和项目发来的文本。风险预览取消时零字节，确认时目标会话和内容一致。 | 普通提示符、未知提示符、bracketed paste、替代屏。 |
| 截图粘贴与权限 T03 / T04 | 在测试主机交替粘贴图片和文本，观察顺序和目标。切 Pane、离线、超时、途中改输入和重连各验证一次。系统剪贴板策略用模拟桥对比明确授权、未授权和后台来源。 | macOS 截图、混合剪贴板格式、PNG/JPEG 上限、错误提示和 Agent 终端。 |
| 活动目标与焦点 T05 / T08 | 一个标签并排打开两个测试主机，再混合本地 Shell。键盘和鼠标轮换焦点，逐次读出与实际收到输入一致的目标。搜索、Files、菜单关闭后焦点回到预期元素。 | 键盘全程可完成，VoiceOver／Narrator 可识别活动对象。 |
| 会话生命周期 T06 | 用临时任务验证启动报错、活跃后掉线、正常退出、手动关闭长任务、固定标签、批量关闭与重连。异常路径保留诊断，退出对象不可写，重连会话独立。 | 本地、SSH、离线切换、应用退出和重启。 |
| 窄窗、高对比与阅读 T07 / T08 | 同开两侧栏和左右分屏，覆盖 1440×900 与 960×640，以及应用缩放 100% / 125% / 150%。搜索计数、正则报错、关闭、返回底部和选区可见可操作。 | 明暗主题、系统高对比、减少动态效果、全键盘访问。 |
| IME、TUI 和传输 T08 / T10 | 简体拼音选词、取消、连续提交并在候选期切标签。跑 vim、less、tmux，测鼠标捕获、替代屏恢复和尺寸变化。注入慢写或错误，其中排队的 Enter 在恢复前始终不发送。 | macOS WKWebView、本机 zsh 与 SSH、Windows WebView2/微软拼音，Agent 独立终端。 |
| 目录、文件和输出 T09 | 测试命令前后改目录、分屏继承、同名路径、权限撤销、预览截断及远程断开，再从命令输出打开 Code 或 Agent 草稿。确认上下文、主机和预览范围一致。 | 公证版、签名 App Store、测试 SSH，含原生拖放、系统选择器和进度状态的 SFTP 端到端操作。 |
| 性能 T10 | 本机空闲、分屏刷屏、长粘贴、SSH 直连与注入 RTT。核对排队、渲染与滚动连续性，记录失配样本和资源用量。 | 同硬件、同输入输出负载，iTerm2 用同一测量定义。 |

### 已运行的回归命令

```sh
pnpm --filter @nodalstudio/frontend test src/components/terminal
cargo test --locked --offline -p nodalstudio-desktop --lib terminal::
CARGO_NET_OFFLINE=true python3 Scripts/fixtures/ssh-screenshot/check.py
```

前端复测使用 Node 24 直接执行等价的 Vitest 命令。SSH 夹具需要本机允许启动独立的 `sshd`，使用临时密钥和配置。界面证据取自独立 Chromium 夹具，夹具以假的会话和剪贴板运行，文中的操作步骤便于在桌面应用中进一步核验。

## 2026-12-10 首批修复记录

| 评审项 | 目前的行为 |
| --- | --- |
| T01 复制 | 右键保留原选区。选中即复制只响应鼠标手势，搜索命中不会写入剪贴板。显式复制失败有反馈，部分原来提前提示成功的入口改为等待剪贴板写入结果。 |
| T02 / T03 粘贴 | 普通提示符的多行或尾换行文本先预览，仍按应用声明的 bracketed paste 协议传输。原生事件、菜单与快捷键统一排队。SSH 图文混合时可选择纯文本或上传图片，上传有取消入口，切换目标后完成的图片需要手动插入。 |
| T04 剪贴板权限 | 普通终端及 Agent 终端的程序写入默认关闭。允许后仅在对应会话有键盘焦点时生效，重开会话需重新选择。 |
| T05 / T06 目标与退出 | 分屏和 SSH 窗格显示当前目标。异常或无法判定为正常的退出保留可复制的近期输出与重连入口。批量关闭会影响已识别的运行命令或活动 SSH 会话时先确认。 |
| T07 / T08 / T09 局部修复 | 搜索显示匹配计数和无效正则提示，窄窗搜索可换行。标签和面板建立了读屏关联，输入框带有会话身份。保存的 SSH 主机输出不进入本机端口发现列表。 |

回归通过终端前端 133 项、Agent 会话 35 项（1 项跳过）、Rust 终端 26 项和隔离 OpenSSH 3 项。TypeScript、修改文件的 ESLint 和 Stylelint 及前端生产构建通过。Chromium 使用真实 xterm，复测了右键保留选区、鼠标选中即复制、剪贴板权限默认关闭、178 px 窗格的搜索与计数、多行与 bracketed paste、SSH 图文顺序与取消、焦点身份及异常退出后的输出复制。原生系统剪贴板、真实 IME、辅助技术和长期压力数据留待真机验收。
