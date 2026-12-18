# Code → Files 引入 Monaco 的试点与迁移方案

**状态**　方案草案，2026-12-18 修订。当前默认引擎仍为 CodeMirror 6。本文没有引入 Monaco 依赖，也没有切换任何用户文件的编辑器。

**建议**　先用同一组文件和操作在桌面端对比两个引擎。优先试点 Files 源码编辑，草稿随后接入，Diff 单独决策。只有编辑体验有可复现的改善、保存行为一致且资源开销可接受时，才把 Monaco 设为默认。

相关背景见 [Files 编辑体验与 VS Code 源码对照](./CODE_FILES_EDITOR_REVIEW.md)。当前 CodeMirror 已支持列选、多光标和批量撤销，试点要把这些改进纳入对照基线。

## 1. 先验证哪些用户体验

以批量修改配置键名为首要场景。准备 23 行模拟 JSON，每行都有 `CONFIG_` 前缀，部分值也包含这个前缀，末尾保留单独一行 `}`。用列选得到 23 个只覆盖键名 `CONFIG` 的选区，输入 `HOST`。每行的值、标点、缩进和末尾大括号都应保持原样。按一次撤销，恢复原文与选区。

| 操作 | 试点验收标准 |
| --- | --- |
| 列选与多光标 | Shift+Option 拖动可正反向选取，Option 单击可增减光标，Shift+Option+Command 加方向键可扩缩。Windows 验证 Alt 和 Ctrl 对应组合。普通拖动保持线性选择 |
| 复杂布局 | 对照 VS Code 检查 Tab、中英混排、短行、软换行、缩放、横向滚动、折叠及跨视口拖动。记录选中内容与可见矩形，隐藏文本不得被意外修改 |
| 复制与粘贴 | 快捷键、工具栏、右键复制非空选区结果一致。验证等行数分发、不等行数粘贴、矩形块到单光标粘贴及末尾换行。单独记录所选 Monaco 版本与 VS Code 的差异 |
| 查找和替换 | 全词、大小写、正则、捕获组、限定选区、替换全部可用。选区外文本不变，一次撤销可恢复。只读视图没有写入入口 |
| 连续输入 | 中文输入法选词、退格、配对括号、引号包裹、回车缩进、移动和复制整行均能连续使用。合成输入期间不触发工作区快捷键或自动保存。macOS WKWebView 与 Windows WebView2 分别记录 |
| 导航与恢复 | 搜索结果、行号、定义跳转及返回定位准确。切换文件后保留多选区、滚动位置、未保存内容和撤销历史 |

**新增收益的判断方式**　先记录当前 CodeMirror 在每个场景的通过项。建议至少解决两项基线可复现的问题。软换行列选和选区内替换只是候选，须由 M0 实测确认确实失败后才计入。若主要差距用现有扩展即可低成本补齐，且 Monaco 没有带来稳定收益，则保留 CodeMirror。

## 2. 迁移边界

| 场景 | 试点策略 | 后续条件 |
| --- | --- | --- |
| 桌面 Code → Files 本地可编辑源码 | 从模拟文本开始，之后只对主动开启试点的本地文件生效 | 先覆盖 TXT、JSON，再验证 TS、Python 和其他已有语言 |
| 未命名草稿 | 首轮保留现状，Files 稳定后复用适配器 | 同时覆盖无项目和已打开项目的两种草稿入口，保留未保存关闭提示 |
| 只读依赖、历史版本、分支评审、Changes、PR Diff | 保持现有 CodeMirror 阅读和评审流程 | 独立验证行号映射、评论、变更块和审查操作，另行决定是否迁移 |
| Markdown、YAML、SVG 和媒体预览 | 保持当前预览组件 | 支持编辑的文件切回 Source 时才选择编辑器，预览仍能读到未保存文本 |
| Database SQL、Docs、其他嵌入编辑器、Web 分享查看器 | 继续使用当前实现 | 本方案不改动这些入口，不让它们预加载 Monaco |

Monaco 提供编辑器核心。Nodal Studio 继续管理文件树、标签、Git、工作区命令、扩展许可和本地写入。VS Code 扩展无法直接作为 Monaco 扩展运行，已有 TextMate 语法和语言服务需要适配。详见 [Monaco 官方说明](https://github.com/microsoft/monaco-editor#faq)。

## 3. 代码改造位置

| 当前入口 | 计划改动 |
| --- | --- |
| [CodeFileReview.tsx](../apps/frontend/src/components/code-view/CodeFileReview.tsx) 和 [CodeFileContent.tsx](../apps/frontend/src/components/code-view/CodeFileContent.tsx) | 保留现有预览、来源和可写判断。只在本地 Source 已获得有效编辑权限后，按试点开关选择实现。预览和错误恢复通过统一接口取当前文本 |
| [CodeReviewReader.tsx](../apps/frontend/src/components/code-view/CodeReviewReader.tsx) | 分离公共工具栏、状态栏、导航和编辑器视图。保留原 CodeMirror 路径，新增按需加载的 Monaco 视图。将 `ReadingPosition` 中的引擎对象留在适配器内部 |
| [FileReaderToolbar.tsx](../apps/frontend/src/components/code-view/FileReaderToolbar.tsx) 和 [editor-selection.ts](../apps/frontend/src/components/editor-selection.ts) | 用通用命令调用查找、跳行、全选、复制和聚焦。原生菜单的全选也要覆盖 Monaco，不能只依赖 `.cm-editor` 查询 |
| [code-edit-store.ts](../apps/frontend/src/components/code-view/code-edit-store.ts) | 当前 `EditBuffer` 直接保存 CodeMirror 的 `Text` 与 `EditorState`，用 `base.eq(doc)` 判断是否修改，`detach` 保留状态以延续撤销。改为持有引擎无关的文档句柄，共享保存、冲突、关闭和自动保存逻辑，各引擎管理自己的编辑历史 |
| [CodeReviewWorkspace.tsx](../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx) 和 [App.tsx](../apps/frontend/src/App.tsx) | 管理当前文件会话、草稿、项目切换和按键优先级。保留现有保存、切标签、项目搜索和调试命令 |
| [Vite 配置](../apps/frontend/vite.config.ts) 和 [Tauri 配置](../apps/desktop/src-tauri/tauri.conf.json) | 验证 ESM 分包、Worker、字体、主题和离线资源。分别验收开发环境和安装包。现有 Worker 均用 `new Worker(new URL(…, import.meta.url), { type: "module" })`，例如 [code-extension-runtime.ts](../apps/frontend/src/components/code-view/code-extension-runtime.ts)，Monaco Worker 沿用同一方式 |

### 3.1 一个文件只保留一个可写文档

建议在 `apps/frontend/src/components/code-view/editor/` 下新增引擎接口、两个适配器及加载模块。先让现有 CodeMirror 通过接口运行，再接入 Monaco。

| 对象 | 负责的状态 | 生命周期 |
| --- | --- | --- |
| 编辑会话 | 项目、相对路径、来源、引擎、文档、撤销历史、内容修订号 | 每个打开文件一个。切换标签仅卸载视图，关闭时确认保存或明确丢弃后释放 |
| 编辑器视图 | 焦点、滚动、选区、主题、布局和临时装饰 | 随可见区域挂载和销毁。保存各自的视图状态，不能把销毁视图等同于关闭文件 |
| 共享保存逻辑 | 磁盘版本、上次成功保存的内容、是否修改、保存中状态、错误和计时器 | 沿用项目级 `CodeEditStore`，不为 Monaco 新建第二套保存逻辑 |

- **身份隔离**　以项目稳定标识、文件来源和相对路径生成唯一模型 URI，草稿使用独立 ID。禁止仅按文件名复用模型。两个项目的同名文件不能共享内容、撤销栈或诊断。
- **文本与位置**　公共接口提供读取快照、查询修改状态、订阅变化、读取选区和定位。跨引擎位置使用统一的 LF 文本、从零开始的行号及 UTF-16 列偏移，保留选区方向和主选区索引。只在适配器内转换 Monaco 从 1 开始的行列编号。屏幕列与字符偏移分别处理。Monaco 模型创建后固定为 LF 行尾，取文本时显式要求 LF，粘贴 CRLF 不得改变模型行尾。
- **更新成本**　按键期间只更新文档和必要状态，避免每次输入都把全文复制到 React。保存、预览、复制及请求语言服务时按需取快照。撤销回基线时必须清除修改标记，不能仅依靠递增修订号判断内容是否相同。Monaco 适配器在加载和每次保存开始时记录 `getAlternativeVersionId()` 与对应文本。该值只在撤销和重做时回到原值：输入一个字符再删除，文本与基线相同但值已变化。因此值相等可直接判定未修改，值不等时再比较长度和文本，才与现有 `base.eq(doc)` 的语义一致。
- **资源释放**　切换标签保留模型及撤销栈，视图状态用 `saveViewState()` 与 `restoreViewState()` 保存和恢复。关闭标签、切换项目和卸载工作区时，清理已无引用的模型、订阅、装饰和语言服务注册。存在未保存内容或保存中的会话不得提前销毁。
- **全局状态**　Monaco 的模型注册表、主题、语言注册和部分快捷键规则在整个页面共享。适配器只注册一次并按引用计数释放，不能让一个文件的设置影响其他编辑器。

### 3.2 保存和恢复必须维持的行为

继续调用 [CodeReviewPlatform.saveEdit](../apps/frontend/src/platform/code-review.ts)，经 [Tauri 桥接](../apps/frontend/src/platform/tauri-platform.ts) 到 [save_code_edit](../apps/desktop/src-tauri/src/code_view/edit.rs)。Monaco 只编辑内存中的文档，不直接读写文件系统。

1. 只有原有逻辑允许编辑且返回有效 `editVersion` 的文本文件才能写入。保留单文件 512 KiB 上限、只读和路径检查。缺少权限时禁用所有写入命令。
2. 读取时沿用 [normalizeReviewText](../apps/frontend/src/components/code-view/code-review-checks.ts) 的规范。提交文本使用 LF，由后端 [text_file.rs](../apps/desktop/src-tauri/src/text_file.rs) 恢复原有 BOM 与 CRLF，并在恢复后再次检查 512 KiB 上限。后端拒绝含 NUL 的文本（`invalid`），读取时也拒绝非 UTF-8 及混合换行文件，Monaco 路径不得绕过这些检查。验证磁盘文件权限及 Git 暂存区没有变化。
3. 保存开始时冻结文本 A 和磁盘版本 v1。若等待期间用户继续输入得到 B，成功返回 v2 后只把 A 记为已保存。界面保留 B 和修改标记，下次用 v2 保存 B。重复按保存不得并发提交同一版本。
4. 自动保存沿用现有 1 秒延迟和输入法合成保护。Monaco 的 `onDidCompositionStart` 与 `onDidCompositionEnd` 接到现有 `setComposing`。遇到 `conflict` 或 `displaced` 停止自动重试，保留本地修改、复制和明确放弃入口。外部刷新不得用磁盘版本覆盖未保存文本。
5. 对两个引擎执行相同的保存测试，覆盖保存失败后继续输入、撤销至基线、重命名、关闭标签、退出应用及切换项目。

### 3.3 桌面集成和现有能力

- **加载**　锁定试点用的 `monaco-editor` 版本，使用公开 API 与 ESM。仅在符合条件的文件首次打开时动态导入。优先导入 `editor.api` 并按需加入编辑功能和语言，不导入包含全部语言的默认入口，以控制体积。用 [Vite Worker 打包机制](https://vite.dev/guide/features.html#web-workers) 提供本地资源，先验证编辑器 Worker，再按语言启用必要服务。禁止依赖 CDN。
- **离线与安全**　在当前 CSP 下验证开发版、[macOS 发布版](../apps/desktop/src-tauri/tauri.macos-release.conf.json)、[App Store 版](../apps/desktop/src-tauri/tauri.appstore.conf.json)、[扩展预览版](../apps/desktop/src-tauri/tauri.code-extensions-preview.conf.json) 和 Windows 构建。四份配置都没有 `worker-src` 和 `font-src`，分别回退到 `script-src 'self'` 和 `default-src 'self'`。因此 Worker 必须是同源打包文件，不能用 `blob:` 或 `data:` 地址创建，codicon 字体也必须作为本地文件加载。断网打开文件，确认字体、图标、Worker 和编辑功能正常。若 Worker 失败，先检查资源 URL、打包路径和协议，不以放宽全局脚本权限解决。悬停和链接中的外部地址改由平台层打开，不使用 Monaco 默认的打开方式。
- **WebView 差异**　Monaco 主要在 Chromium 内核上验证，macOS 的 WKWebView 属于 WebKit。Windows WebView2 基于 Chromium，可能走不同的文本输入路径。输入法、剪贴板、列选拖动和滚动须在两端分别实测，任一端存在无法绕过的问题时，该平台继续使用 CodeMirror。
- **快捷键和外观**　编辑器优先处理文本选择、撤销、查找与替换，工作区处理保存、项目搜索和标签切换。明确验证 ⌘⇧L 与侧栏（`toggleLeftSidebar` 默认 `Mod+Shift+L`）、⌘[ / ⌘] 与标签切换（[command-shortcuts.ts](../apps/frontend/src/components/command-shortcuts.ts)）、⌘F 与全局搜索（`focusSearch` 默认 `Mod+F`）的冲突。Monaco 自带查找控件与现有 [code-review-find.ts](../apps/frontend/src/components/code-view/code-review-find.ts) 只保留一套状态，M1 比较后选定，工具栏统一调用所选实现。复用现有明暗主题、字号、行高、换行偏好和中英文文案，首轮关闭缩略图以保持布局。
- **语言和评审**　优先复用现有定义跳转、引用高亮、大纲和检查接口。现有扩展语法由 [code-extension-syntax.worker.ts](../apps/frontend/src/components/code-view/code-extension-syntax.worker.ts) 生成并以 CodeMirror 装饰呈现，接入 Monaco 需另写令牌或装饰适配。行评论、粘性滚动等现有 CodeMirror 扩展需要对应实现，Monaco 自带的粘性滚动与现有实现只能启用一个。按文件 URI 与内容修订号过滤过期响应。验证当前语法扩展、Git 行级变更、磁盘更新标记、行评论、断点和调试当前行。某种语言或功能尚未适配时，相关文件继续使用 CodeMirror。

## 4. 分阶段交付

每个阶段独立提交、可单独验收。下表为计划，均未开始实施。

| 阶段 | 交付物 | 进入下一阶段的条件 |
| --- | --- | --- |
| M0 记录基线 | 固定测试样例、操作脚本、环境信息和 CodeMirror 实测表，见 [M0 基线记录](./CODE_FILES_EDITOR_BASELINE.md) | 能重复得到现有通过项、失败项和资源基线 |
| M1 桌面原型 | 隔离的 Monaco 试验入口，仅使用内存样例，不接真实文件写入。记录默认配置和调整后的结果。建议设固定时间盒，到期未达标即停止。原型记录见 [CODE_FILES_MONACO_PROTOTYPE.md](./CODE_FILES_MONACO_PROTOTYPE.md) | 打包后断网可运行，实测改善至少两项，主要资源指标可接受。否则到此停止，转为补强 CodeMirror |
| M2 分离保存与视图 | 引擎无关接口、CodeMirror 适配器、共享保存契约测试 | 保持 CodeMirror 默认，现有文件编辑、草稿、预览、评审和保存测试通过 |
| M3 小范围试用 | 桌面试验开关和 Monaco 适配器，限本地 TXT、JSON。复用保存和冲突流程 | 文件无丢失、越权写入或重复保存，开关关闭及故障回退演练通过 |
| M4 扩展源码与草稿 | 按语言接入语法、导航、断点和装饰，再覆盖两种草稿入口 | 按平台、语言验证全部必需场景，列出仍应走旧引擎的情况 |
| M5 决定默认引擎 | 对比报告、发布说明、回退开关和故障处理记录 | 通过第 5 节标准的组合才可默认开启。保留至少一个稳定发布周期的回退路径 |
| 独立评估 Diff | 对照现有统一差异视图验证增删行、折叠、变更块导航、评论锚点、暂存与 PR 审查 | 另行决定是否切换。Files 上线不依赖 Diff 迁移 |

## 5. 如何判定值得迁移

下列数值是建议预算，尚无 Monaco 实测数据。M0 先记录基线并确定预算，随后使用同机、同构建模式、同一批样例进行对照。每个平台单独记录，不能用一台机器的成绩代表所有平台。

| 指标 | 测量方式 | 建议通过标准 |
| --- | --- | --- |
| 编辑正确性 | 逐项执行第 1 节，比较文本、选区、撤销和磁盘结果 | 已支持场景无回退，至少两项基线缺口得到改善 |
| 保存与权限 | 注入保存延迟、版本冲突、文件替换和超限文本 | 零内容丢失、零静默覆盖、零未经授权写入 |
| 首次打开 | 重启应用后从点击文件到可输入，冷启动各测 10 次，记录中位数 | 相对基线增加不超过 200 ms。未使用 Monaco 的工作区不加载其资源 |
| 连续输入与切换 | 约 1 万行且小于文件上限的文本、10 万字符单行、1000 行列选。预热后各采集至少 100 次输入和切换，记录 P95 | 输入到下一次可见绘制 P95 不超过 50 ms，已打开标签切换 P95 不超过 100 ms |
| 内存与释放 | 相同 20 个文件连续开关 3 轮，记录应用和 WebView 总驻留内存、模型数与 Worker 数 | 20 标签时内存增量不超过基线的 25%。关闭后无孤立模型，重复轮次没有持续增长 |
| 发布体积 | 同平台、同架构、同压缩配置比较前端资源和最终安装包 | 安装包增量建议不超过 10 MiB，单列脚本、字体、Worker 占用。Monaco 资源不得进入首屏分包 |

**发布判断**　数据完整性、权限和离线加载任一失败，停止扩大试点。性能超预算时先定位分包、模型复用、语言服务与布局开销，整改后复测。达标且有明确收益再扩大默认范围，否则继续保留原引擎。

### 验证入口

以下为实施阶段从仓库根目录运行的命令。当前 [工作区基准](../apps/frontend/src/benchmarks/code-workspace.test.tsx) 直接依赖 CodeMirror，只测同步处理到 React 提交。M0 应保留它作为参照，另加两个引擎共用的真实 WebView 脚本，测量绘制、系统输入法、剪贴板和内存。

```sh
pnpm typecheck
pnpm lint
pnpm --filter @nodalstudio/frontend exec vitest run src/components/code-view src/components/SettingsPage src/components/editor-selection.test.ts
VITE_WORKSPACE_BENCH=1 pnpm --filter @nodalstudio/frontend exec vitest run src/benchmarks/code-workspace.test.tsx
cargo test -p nodalstudio-desktop code_view::edit::tests
pnpm build:web
pnpm dev:desktop
```

后续实测报告应记录提交号、Monaco 版本、系统与 WebView 版本、硬件、构建类型、测试样例、两个引擎的原始结果和结论。安装包需要单独离线验收，开发服务器通过不能代替发布验证。

## 6. 开关与故障回退

试点建议使用默认关闭的桌面本地开关，仅影响新会话。选择引擎时依次检查已有会话、来源与权限、开关、语言支持和加载结果。一个文件在同一会话内保持同一引擎。

| 情况 | 操作 | 验收结果 |
| --- | --- | --- |
| 首次加载失败或 Worker 启动失败 | 在允许输入前终止初始化，清理临时模型，改用 CodeMirror 打开原文 | 无空白页、无写盘、无反复重试 |
| 关闭试点时有未保存文件 | 已打开的文件留在原引擎，允许正常保存或明确放弃。新文件使用 CodeMirror | 旧文件可以继续撤销，保存中的请求不会被取消或重复提交 |
| 编辑过程中视图异常 | 暂停自动保存，从仍有效的文档提取内存快照，提供复制或恢复到 CodeMirror 的入口。保留原磁盘版本和冲突状态，确认恢复成功前不销毁旧会话 | 恢复内容与快照一致。跨引擎恢复可能丢失撤销历史，切换前明确提示。无法取得快照时禁止用磁盘原文冒充恢复成功 |
| 发布后发现回归 | 关闭新会话的 Monaco 默认路径，保留旧会话恢复能力，按平台记录最小复现步骤 | 不依赖网络或远程配置即可回退，日志不包含文件正文、剪贴板内容或密钥 |

**首个实施任务**　提交 M0 样例和基线报告，再开 M1 隔离原型。第一轮评审只回答一个问题，Monaco 在真实桌面环境中带来的编辑收益，是否足以承担迁移与双引擎维护成本？
