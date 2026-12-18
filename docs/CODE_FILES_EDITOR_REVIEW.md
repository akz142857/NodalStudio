# Code → Files 编辑体验对照

后续实施路径见 [引入 Monaco 的试点与迁移方案](./CODE_FILES_MONACO_MIGRATION_PLAN.md)，包括适用范围、实测标准和故障回退。

范围为 Nodal Studio 的源文件和未命名草稿。对照 [VS Code 编辑指南](https://code.visualstudio.com/docs/editing/codebasics)、[macOS 快捷键](https://code.visualstudio.com/shortcuts/keyboard-shortcuts-macos.pdf)、[Windows 快捷键](https://code.visualstudio.com/shortcuts/keyboard-shortcuts-windows.pdf) 和 [microsoft/vscode 源码](https://github.com/microsoft/vscode/tree/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor)。下文把本次已实现的行为和后续建议分开列出。

## 从批量改配置键名看编辑器

假设要把连续 23 行的 `CONFIG_` 改成 `HOST_`，保持每行后半段和右侧值不变。普通跨行选择会把中间各行的值、标点和换行一起选中。正确的列选会产生 23 个独立选区，每行只选中 6 个字符。输入一次后仍有 23 个光标，一次撤销应恢复原文和选区。

之前 [选区绘制层](../apps/frontend/src/components/code-view/vscode-selection.ts) 已能画多个矩形，但 [文件编辑器](../apps/frontend/src/components/code-view/CodeReviewReader.tsx) 没开多选区，也没有列选手势。已有的“选中下一处”和“上下添加光标”即使命中快捷键，状态也只能留下主选区。工具栏和右键复制还会单独读取主选区。要改善手感，得连着验证手势、状态、写入、复制、撤销和切换标签。

### 本次可用的操作

| 目的 | macOS | Windows / Linux | 结果 |
| --- | --- | --- | --- |
| 矩形列选 | ⇧⌥ 拖动 | Shift+Alt 拖动 | 从按下点拖到对角，可以从下往上、从右往左 |
| 逐列或逐行扩缩 | ⇧⌥⌘ + 方向键 | Ctrl+Shift+Alt + 方向键 | 保留原起点，反向按键可以缩回。Linux 上为本产品补充的绑定 |
| 分散添加或移除光标 | ⌥ 单击 | Alt 单击 | 可跨行、可同一行，保留 ⌘ 或 Ctrl 单击跳定义 |
| 在上下行加光标 | ⌥⌘↑ / ↓ | Ctrl+Alt+↑ / ↓ | 可编辑源文件和草稿使用 CodeMirror 默认键位 |
| 逐个选中相同文本 | ⌘D | Ctrl+D | 没有选区时先选当前词，再选下一处 |
| 一次选中相同文本 | ⇧⌘L | Ctrl+Shift+L | 从一个非空选区开始，受 CodeMirror 匹配数量限制 |
| 打开替换 | ⌥⌘F | Ctrl+H | 在可编辑文件或草稿展开替换行。查找框中按 Enter 前进，Shift+Enter 后退 |
| 替换当前匹配 | ⇧⌘1 | Ctrl+Shift+1 | 展开替换后可用，也可在替换框按 Enter。每次替换一处并选中下一处，单次可撤销 |
| 退出多选 | Esc | Esc | 先保留主选区，再按一次折叠为光标。查找面板打开时先关闭面板 |

- 在配置键等长且对齐时用矩形。前缀长短不同，或只想改某些行时，用逐个匹配或分散光标。选中所有相同文本会同时匹配字符串值，不能当成语义重命名。
- 选区文本按文件顺序复制，用换行分隔。键盘、[工具栏](../apps/frontend/src/components/code-view/FileReaderToolbar.tsx)和右键复制非空选区的结果一致。多光标粘贴按行数分发，允许末尾多一个换行。单光标收到带列块标记的文本时跨行插入并补齐短行，普通多行粘贴保留原有换行。
- 状态栏显示光标数量并统计选中文字。同一行里选两处不会重复统计行数。文件切换保留多选区，文档长度改变时，未编辑文件只恢复经过边界检查的主选区。
- 只读源码可以选取和复制。Diff、Markdown/YAML 等预览、Docs 和 SQL 工作区未启用新手势。可写条件、版本校验、保存与冲突处理保持原样。

## 从 VS Code 源码借鉴的设计

| 代码入口 | 关键行为 | 本地取舍 |
| --- | --- | --- |
| [viewController.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/browser/view/viewController.ts#L218-L312) | 区分行号、普通拖动、多光标修饰键、列选和定义跳转 | 用 CodeMirror 的鼠标选区接口分流，复用编辑器的滚动和焦点处理。当前以拖动起点为角，未实现从已有光标 Shift+Alt 单击延伸、鼠标中键和常驻列选模式 |
| [coreCommands.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/browser/coreCommands.ts#L419-L474) | 单独保存矩形两角，避免短行截断后丢掉目标列 | [列选扩展](../apps/frontend/src/components/code-view/code-column-selection.ts)按选区对象保留两角，键盘和鼠标共用转换逻辑。主选区跟随拖动方向 |
| [cursorColumns.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/core/cursorColumns.ts) | 在屏幕列、字素和文本偏移之间转换，Tab 取下一个制表位，宽字符按两列近似 | 以制表宽度、常见中日韩字符和 emoji 估算列宽，落点靠近哪一边就选哪一边。软换行仍按文件逻辑行，双向文字、字体回退和复杂字素需额外验证 |
| [cursorColumnSelection.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/cursor/cursorColumnSelection.ts#L12-L89) | 按行生成选区，区分短行、零宽框、框在全部行右侧等情况 | 较短行在框外时跳过，竖直拖动和整框越过所有行时可在行末放光标。折叠区内的文字不参与列编辑 |
| [cursorCollection.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/cursor/cursorCollection.ts#L161) 和 [multicursor.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/contrib/multicursor/browser/multicursor.ts) | 管理多光标重合、主光标、按匹配扩选和逐行插入 | 用 EditorSelection 统一管理并交给编辑器执行一次事务。还可补“跳过当前匹配”和“每行末尾插入光标” |
| [viewModelImpl.ts](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/viewModel/viewModelImpl.ts#L1005-L1056)、[粘贴分发](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/cursor/cursorTypeEditOperations.ts#L714-L771) 和 [块粘贴](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/commands/columnSelectionPasteCommand.ts) | 区分普通文本、多光标数据和矩形块，块粘贴到单光标时能跨行补空格 | 用专用剪贴板类型标记列块，标记丢失时保留普通文本粘贴行为 |

## 其余差距与建议顺序

这里按用户能否连续完成一次编辑来排优先级。P1 面向每天反复使用的编辑动作，P2 需要补充语言服务、跨文件协议或持久化。表内建议均未在此次实现。

| 优先级 | 能力及参考 | Files 现状 | 下一步与验收条件 |
| --- | --- | --- | --- |
| P1 | [查找与替换](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/contrib/find/browser/findController.ts) | [查找框](../apps/frontend/src/components/code-view/code-review-find.ts)支持大小写、全词、正则和匹配计数。可写时支持单次、全部、选区内替换及正则捕获组。参照 [VS Code 单次替换](https://github.com/microsoft/vscode/blob/main/src/vs/editor/contrib/find/browser/findModel.ts#L445-L468)，手动选区未命中时先定位，保留原文 | 补充选区内查找和 Alt+Enter 多选 |
| P1 | [输入、括号和缩进](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/common/cursor/cursorTypeOperations.ts) | 按语言规则配对括号和包裹选区，支持越过自动补齐的右括号及成对删除 | 继续验证括号匹配、缩进识别和中文输入法合成 |
| P1 | [行操作](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/contrib/linesOperations/browser/linesOperations.ts)和[结构选区](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/contrib/smartSelect/browser/smartSelect.ts) | 默认键位已有移动、复制、删除行与注释，macOS ⌘[ 和 ⌘] 被标签切换提前消费 | 给整行选择、行末光标、扩缩语法选区和缩进明确入口。编辑器、文件树、搜索框分别测键位优先级，保留原标签导航入口 |
| P1 | 选择反馈与布局 | 自绘选区、活动行、行号拖选、折叠、固定作用域和换行已存在 | 补常驻列选开关和状态提示。换行时按可见行选择，折叠时不误改隐藏文字。加入横向滚动、缩放、跨视口自动滚动测试 |
| P1 | 剪贴板与撤销 | 已覆盖等行数分发、末尾换行、CRLF、列块粘贴、短行补齐、跨文件末尾和一次撤销 | 在 WKWebView 和 WebView2 验证系统剪贴板格式保留与降级 |
| P1 | 性能和输入延迟 | 编辑器持有文档，光标状态独立订阅。自绘选区仍需读取每个可见片段的布局 | 用 23 行、1000 行、单行 10 万字符三组样例测按键到绘制和拖动帧耗时，先记录基线。滚动时只测可见范围，避免逐选区重复计算样式 |
| P2 | [补全](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/contrib/suggest/browser/suggestController.ts)和[格式化](https://github.com/microsoft/vscode/blob/9842236b86387b28ea0aef9d13bddeecc2154f07/src/vs/editor/contrib/format/browser/formatActions.ts) | 文件类型和语法高亮已覆盖多种语言，源编辑器没有统一的建议、签名帮助和格式化入口 | 先提供文档词补全、片段和可选 JSON 格式化，再按语言接入服务。旧版本响应必须丢弃，格式化不能覆盖后续输入 |
| P2 | [代码导航和重构](https://code.visualstudio.com/docs/editing/editingevolved) | [平台接口](../apps/frontend/src/platform/code-review.ts)已有定义跳转、大纲、文档内引用高亮和项目文本搜索，受语言和运行环境限制 | 增加悬停、引用列表、内嵌查看定义、诊断跳转。跨文件重命名先预览变更和校验版本，明确区分文本匹配与符号引用 |
| P2 | 保存、恢复与多视图 | [编辑缓冲区](../apps/frontend/src/components/code-view/code-edit-store.ts)保留历史、自动保存、合成输入保护和版本冲突检查，保存有 512 KiB 上限 | 明示只读及大小原因，评估分屏共享缓冲区、崩溃恢复和本地历史。外部修改后不静默覆盖，未保存文件的恢复需考虑敏感内容落盘 |

## 技术选择与验证

建议先保留 CodeMirror 6。选区、历史、搜索、语法树和折叠已有可复用接口，项目另有评审行号、断点、差异装饰、标签恢复和本地写入保护。若软换行下的精确列选、复杂输入法和大规模多光标持续达不到实测要求，再用相同样例对照 Monaco。评估时一起测首屏时间、包体、内存、WebKit 输入、离线加载、语言服务和现有评审能力的迁移成本。

- [编辑器交互测试](../apps/frontend/src/components/code-view/code-column-selection.test.tsx)覆盖方向、行列边界、可写与只读、折叠、长行、复制、粘贴、撤销、跨标签恢复及普通拖动。运行 `pnpm --filter @nodalstudio/frontend exec vitest run src/components/code-view/code-column-selection.test.tsx`。
- WebKit 复核使用实际 CodeReviewReader 和模拟 JSON 文本。拖选 23 行的 6 字符前缀，检查每个矩形的左右边界与起止点相差小于 1.5 CSS 像素，输入新前缀后逐行检查，再按 ⌘Z 验证全部恢复。未对桌面安装包、系统输入法或跨应用剪贴板做端到端验证。
