# Code → Files 编辑器 M0 基线

**状态**　2026-12-18 记录。对应 [Monaco 试点与迁移方案](./CODE_FILES_MONACO_MIGRATION_PLAN.md) 的 M0。本文只记录当前 CodeMirror 6 的实测结果，没有引入 Monaco。自动结果与数值均来自本次实际运行，未测项单列在第 6 节。

**范围**　被测对象是 Files 源码编辑器（[CodeReviewReader.tsx](../apps/frontend/src/components/code-view/CodeReviewReader.tsx) 的可编辑路径，含 [列选扩展](../apps/frontend/src/components/code-view/code-column-selection.ts)、[查找面板](../apps/frontend/src/components/code-view/code-review-find.ts)、工具栏、右键菜单和 `CodeEditStore`）。初始计时沿用 `fb312b2e` 加列选改动的记录。第 3 节的功能结果基于 #60 的 `8c21dd58` 和本次剪贴板、配对输入修复重新验证。背景见 [编辑体验对照](./CODE_FILES_EDITOR_REVIEW.md)。

## 1. 环境信息

每次记录都填写下表。两个引擎对照时必须同机、同构建类型、同一批样例。

| 字段 | 记录内容 | 本次自动基线 |
| --- | --- | --- |
| 提交 | `git rev-parse HEAD`，以及是否有未提交改动 | `fb312b2e`，含未提交的列选改动 |
| 引擎版本 | `@codemirror/view`、`state`、`commands`、`search`、`language`；Monaco 版本（M1 起） | view 6.43.6、state 6.7.1、commands 6.10.4、search 6.7.3、language 6.12.4 |
| 系统 | 系统版本与构建号 | macOS 27.2（26B123） |
| 硬件 | CPU、内存、是否接电源 | Apple M4 Pro，64 GB |
| WebView | macOS 记 Safari/WebKit 版本；Windows 记 WebView2 Runtime 版本 | 不适用（jsdom） |
| 构建类型 | `pnpm dev:desktop`、发布版 `.app`、App Store 版或 Windows 安装包 | vitest + jsdom，`pnpm build:web` |
| 运行时 | Node 与 pnpm 版本 | Node 22.22.2（仓库要求 24，有引擎警告），pnpm 10.32.1 |
| 设置 | 字号、行高、换行、主题、界面缩放、输入法名称 | 默认 |

## 2. 样例与场景规格

| 文件 | 内容 |
| --- | --- |
| [samples.ts](../apps/frontend/src/benchmarks/editor-fixtures/samples.ts) | 固定样例与期望文本，纯 LF 字符串，不依赖引擎 |
| [scenarios.ts](../apps/frontend/src/benchmarks/editor-fixtures/scenarios.ts) | 场景规格：初始文本、选区、动作、每步期望。坐标为从零开始的行号和 UTF-16 列，保留锚点、头部和主选区索引 |
| [fixtures.test.ts](../apps/frontend/src/benchmarks/editor-fixtures/fixtures.test.ts) | 校验样例与期望自洽；可选导出样例文件 |
| [code-editor-baseline.test.tsx](../apps/frontend/src/components/code-view/code-editor-baseline.test.tsx) | CodeMirror 运行器与记录表 |

| 样例 | 规格 |
| --- | --- |
| `config-23.json` | 第 0 行 `{`，第 1–23 行为 23 个 `"CONFIG_XXXX": 值` 键，`CONFIG` 位于第 3–9 列，第 24 行为单独的 `}`。7 行的值也含 `CONFIG_`（共 8 处），文本搜索会误中 |
| `mixed-layout.txt` | Tab、中文、组合字符、单字符短行。屏幕第 4 列依次为 `a b c d e`，短行 `x` 应被跳过 |
| `large-10k.txt` | 10,000 行纯 ASCII，449,999 字节，低于 512 KiB 保存上限 |
| `long-line-100k.txt` | 单行 100,000 字符，无换行 |
| `column-1000.txt` | 1000 行 `  KEY_0000 = value_0000,`，`KEY` 位于第 2–5 列 |

期望值描述目标行为（方案第 1 节和 VS Code 默认行为），不是 CodeMirror 当前输出。M1 的 Monaco 运行器应执行同一份 `EDITOR_SCENARIOS`。

```sh
# 自动基线（CI 中运行；记录表与实际结果不一致时失败）
pnpm --filter @nodalstudio/frontend exec vitest run src/components/code-view/code-editor-baseline.test.tsx src/benchmarks/editor-fixtures
# 打印每个场景的结果和失败原因，并运行 jsdom 计时
VITE_EDITOR_BASELINE_REPORT=1 pnpm --filter @nodalstudio/frontend exec vitest run src/components/code-view/code-editor-baseline.test.tsx
# 把样例写成文件，供手工脚本打开
VITE_EDITOR_FIXTURES_OUT=/tmp/nodal-editor-fixtures pnpm --filter @nodalstudio/frontend exec vitest run src/benchmarks/editor-fixtures
```

## 3. CodeMirror 自动基线结果

运行器挂载真实的 `CodeReviewReader`，用按类型存取的内存剪贴板模拟复制与粘贴，布局按以下方式模拟。x 为行内 UTF-16 偏移加虚拟列，y 为行号，字符宽 1。按键、鼠标、剪贴板事件和输入处理都走 CodeMirror 原有路径。jsdom 平台不是 macOS，`Mod` 解析为 Ctrl，所以这里验证的是 Windows/Linux 键位。

记录表写在测试文件的 `BASELINE` 中。当前可在 jsdom 中判定的场景均要求通过，任一回退都会使 CI 失败。

**结果**　35 个自动场景中，34 项通过，0 项失败。另 1 项依赖真实布局，已在无头 WebKit 中单独验证通过。

| 区域 | 场景 ID | 结果 | 实测说明 |
| --- | --- | --- | --- |
| 列选与多光标 | `config-rename` | 通过 | 拖到 `}` 行右侧空白处，得到 23 个 `CONFIG` 选区，主选区为最后一个；输入 `HOST` 后一次撤销恢复文本和 23 个选区，重做正常 |
| 列选与多光标 | `column-drag-reverse` | 通过 | 从右下向左上拖动，方向保留，主选区为第一个 |
| 列选与多光标 | `column-keyboard-extend` | 通过 | Ctrl+Shift+Alt 加方向键扩到 23 行后再缩回 12 行、左缩 2 列 |
| 列选与多光标 | `alt-click-toggle` | 通过 | Alt 单击添加光标，再次单击移除 |
| 列选与多光标 | `linear-drag` | 通过 | 无修饰键拖动保持单个线性选区 |
| 列选与多光标 | `add-cursor-below` | 无法判定 | `addCursorBelow` 依赖真实行几何，模拟布局下结果不可信。另用无头 WebKit 在 `abcd\nx\n1234` 首行第 3 列连续按两次 ⌘⌥↓，三个光标的列偏移为 3、1、3，符合预期。桌面端仍需按 M6 复测 |
| 列选与多光标 | `select-next-occurrence` | 通过 | Ctrl+D 三次选中 3 处 `APP`，跳过 `API` |
| 列选与多光标 | `select-all-occurrences` | 通过 | Ctrl+Shift+L 在单独的编辑器内生效。与侧栏快捷键的冲突见手工 M5 |
| 列选与多光标 | `escape-collapse` | 通过 | 第一次 Esc 保留一个选区，第二次折叠为光标 |
| 复杂布局 | `mixed-tab-cjk-short` | 通过 | Tab、中文、组合字符按屏幕列对齐，短行跳过；一次撤销恢复 |
| 复杂布局 | `fold-protects-hidden` | 通过 | 折叠区内的行不参与列编辑 |
| 复杂布局 | `column-past-end` | 通过 | 整框越过文本时每行行末各一个光标 |
| 复制与粘贴 | `copy-three-ways` | 通过 | 键盘、工具栏、右键复制都得到 23 行 `CONFIG` |
| 复制与粘贴 | `paste-distribute` | 通过 | 3 行粘贴到 3 个光标时逐行分发 |
| 复制与粘贴 | `paste-unequal` | 通过 | 行数不等时每个光标粘贴全文 |
| 复制与粘贴 | `paste-trailing-newline` | 通过 | 末尾多一个 LF 或 CRLF 时，3 行内容仍分给 3 个光标，一次撤销恢复原文和光标 |
| 复制与粘贴 | `paste-multiline-single-cursor` | 通过 | 普通多行文本在单光标处正常粘贴，没有被拆散 |
| 复制与粘贴 | `block-paste-single-cursor` | 通过 | 列块 `ab\ncd` 粘贴为 `wxabyz\nq cd`。撤销后用相同的纯文本重试，按普通换行插入 |
| 查找和替换 | `find-options` | 通过 | 大小写、全词、正则的匹配数分别为 5、3、1、1，回车跳到正确位置 |
| 查找和替换 | `replace-all-capture` | 通过 | 在查找面板用正则捕获组批量改名，保留值，一次撤销恢复原文 |
| 查找和替换 | `replace-in-selection` | 通过 | “选区内替换”只修改选区中完整的匹配，一次撤销恢复原文 |
| 查找和替换 | `readonly-no-write` | 通过 | 只读视图不接受粘贴和删除，查找面板没有写入入口 |
| 连续输入 | `backspace-multi` | 通过 | 3 个光标各删一个字符 |
| 连续输入 | `auto-close-bracket` | 通过 | JSON 中输入 `[` 自动得到 `[]`，再输入 `]` 时光标越过右括号 |
| 连续输入 | `quote-wrap` | 通过 | 选中 `abc` 后输入 `"` 得到 `"abc"`，原文仍被选中 |
| 连续输入 | `enter-indent-json` | 通过 | 在 `{}` 之间回车，展开为缩进 4 格的空行，右括号缩进 2 格 |
| 连续输入 | `enter-indent-plain` | 通过 | 纯文本回车继承上一行缩进 |
| 连续输入 | `move-line` | 通过 | Alt+↓/↑ 移动行，光标跟随 |
| 连续输入 | `copy-line-down` | 通过 | Shift+Alt+↓ 复制行，光标在新行 |
| 导航与恢复 | `go-to-line` | 通过 | Ctrl+G 输入 5000，光标落在第 5000 行行首 |
| 导航与恢复 | `switch-restore-unedited` | 通过 | 未编辑文件切换标签后保留 23 个选区 |
| 导航与恢复 | `switch-restore-edited` | 通过 | 已编辑文件切换后保留文本、23 个光标，撤销仍恢复原文和选区 |
| 大样例 | `large-10k-typing` | 通过 | 第 5001 行输入 3 字符，一次撤销恢复 |
| 大样例 | `long-line-100k` | 通过 | 行尾输入后全选，键盘复制得到 100,001 字符 |
| 大样例 | `column-1000` | 通过 | 1000 行列选、输入、一次撤销均正确 |

**剪贴板边界**　多行列选复制时保留 `text/plain`，另写入 `application/x-nodal-column-selection` 标记。只有单个空光标收到带标记的内容才按列插入。短行补空格，行数不足时追加新行，折叠区域内的行跳过。标记丢失或补齐所需空格超过 512 KiB 时按普通文本粘贴。无头 WebKit 和 Chromium 均复测了括号配对、引号包裹和撤销。复制及 CRLF 分发使用隔离的剪贴板事件，覆盖键盘复制事件、工具栏和右键菜单。系统剪贴板的格式保留情况仍需执行 M3。

**对方案“新增收益”的影响**　原有 6 项差距均已在 Files 中补齐，不计入引擎迁移收益。软换行列选、系统输入法和真实桌面性能仍需按下文实测。

## 4. 手工 WebView 脚本

先用第 2 节命令导出样例，在桌面应用中通过 Code → Files 打开导出目录。每步记录通过、失败或差异，附截图或录屏。macOS 在 WKWebView 中执行，Windows 在 WebView2 中执行，开发版与安装包各做一轮。macOS 键位写在前，Windows 写在后。

### M1 手势与键位

1. 打开 `config-23.json`，光标放在第 2 行 `C` 前。⇧⌥ / Shift+Alt 按住，拖到最后一行 `}` 右侧空白处、与 `G` 右边对齐的位置松开。期望：状态栏显示 23 个光标，每行只选中 `CONFIG`，`}` 行没有选区。
2. 输入 `HOST`。期望：23 个键名变为 `HOST_…`，值、引号、逗号、缩进不变。按 ⌘Z / Ctrl+Z 一次。期望：恢复原文和 23 个选区。
3. 从 `}` 行右侧向左上拖回第 2 行 `C` 前。期望：同样 23 个选区，主光标在第 2 行。
4. 光标放回第 2 行 `C` 前，按 ⇧⌥⌘→ / Ctrl+Shift+Alt+→ 六次，再按 ↓ 二十二次，再按 ↑ 十一次、← 两次。期望：先扩到 23 行，再缩到 12 行，每行选中 `CONF`。
5. ⌥ / Alt 单击第 5 行任意位置。期望：新增一个光标。再次单击同一位置。期望：该光标被移除。Windows 额外确认 Alt 松开后不会激活窗口菜单。
6. 不按修饰键拖动跨两行。期望：普通线性选区。

### M2 布局与绘制

1. 打开 `mixed-layout.txt`，从第 1 行 `a` 前列选拖到第 6 行 `e` 后。期望：选中 `a b c d e`，`x` 行跳过；每个选区矩形左右边界与字符边缘相差小于 1.5 CSS 像素。分别在界面缩放 90%、100%、125% 下重复。
2. 开启自动换行，把窗口缩窄到 `config-23.json` 的长值换行。在跨越换行的两行之间列选。记录选中内容和可见矩形，与 VS Code 对比：当前实现按文件逻辑行选择（见对照文档），确认是否与可见行不一致。
3. 打开 `column-1000.txt`，从第 1 行列选向下拖出可视区域并停留，确认自动滚动、松开后 1000 个选区及状态栏计数。
4. 打开 `long-line-100k.txt`，横向滚动到中间后列选，确认滚动位置不跳回、选区落点正确。
5. 在 `config-23.json` 中折叠任意对象（若可折叠），跨折叠区列选并输入，确认隐藏文字未变化。

### M3 剪贴板

1. 在 `config-23.json` 列选 23 个 `CONFIG`，分别用 ⌘C / Ctrl+C、工具栏复制、右键复制，粘贴到系统文本编辑器（TextEdit / 记事本）。期望三者一致，为 23 行 `CONFIG`。
2. 从系统文本编辑器复制 `A`、`B`、`C` 三行（末尾带换行与不带换行各一次），在 3 个光标处粘贴。记录是否逐行分发。Windows 额外用 CRLF 文本测试，确认文件保存后仍为原有行尾。
3. 从编辑器中分别用快捷键、工具栏、右键复制 2 行列块。单光标粘贴到较短行附近和文件末尾，检查短行补齐、追加行和一次撤销。记录系统是否保留列块标记。
4. 从其他应用复制普通多行代码到单光标处，确认没有被拆散到多行。

### M4 中文输入法

使用系统自带拼音输入法（macOS“简体拼音”，Windows“微软拼音”），在 `config-23.json` 的字符串值内执行。

1. 输入拼音并在候选框中选词，确认上屏文字正确、光标位置正确。
2. 合成过程中按退格删除拼音字母，确认不删除已提交文字。
3. 合成过程中等待超过 1 秒，确认不触发自动保存；按 ⌘S / Ctrl+S、⌘F / Ctrl+F 等组合，确认不触发工作区快捷键。
4. 在 23 个光标状态下用输入法输入中文，记录是否所有光标都上屏。
5. 连续执行回车缩进、Alt+↑/↓ 移动行、Shift+Alt+↓ 复制行，确认输入法状态不残留。

### M5 快捷键冲突

在完整工作区中、焦点位于编辑器内执行，记录由编辑器还是工作区响应。

1. ⇧⌘L / Ctrl+Shift+L：期望选中所有相同文本，不切换左侧栏（`toggleLeftSidebar` 默认 `Mod+Shift+L`）。
2. ⌘[ / ⌘]：记录是切换标签还是缩进（[command-shortcuts.ts](../apps/frontend/src/components/command-shortcuts.ts)）。
3. ⌘F / Ctrl+F：期望打开文件内查找，而不是全局搜索（`focusSearch` 默认 `Mod+F`）。
4. Esc：查找面板打开时先关闭面板，再收起多选区。
5. 在 `config-23.json` 中用 ⌥⌘F / Ctrl+H 打开替换。查找 `CONFIG`，替换为 `HOST`。依次点击“替换”、在替换框按 Enter、按 ⇧⌘1 / Ctrl+Shift+1。每次只改一处，焦点留在替换框，编辑区选中下一处。按 Esc 后连续撤销三次，确认每次恢复一处。

### M6 导航与恢复

1. 打开 TS 或 Python 项目文件，⌘ / Ctrl 单击符号跳到定义，再按 Alt+← 返回，确认位置。
2. 项目搜索中点击结果，确认落在匹配行列。
3. 在 `large-10k.txt` 滚动到中部并放置多个光标，切换到其他标签再切回，确认滚动位置、选区、未保存内容和撤销历史。
4. 在 `abcd`、`x`、`1234` 三行文本中，光标在第 1 行 `d` 前，按 ⌥⌘↓ / Ctrl+Alt+↓ 两次。期望光标位于 `(0,3)`、`(1,1)`、`(2,3)`。该项在 jsdom 中无法判定。

### R 资源测量

1. **首次打开**　完全退出应用后重启，计时从点击 `config-23.json` 到可以输入。冷启动 10 次取中位数。另测 `large-10k.txt`。
2. **输入到绘制**　在 `large-10k.txt`、`long-line-100k.txt` 和 `column-1000.txt`（1000 个光标）中，预热后各输入至少 100 次，用 Web Inspector / DevTools Performance 记录按键事件到下一次绘制的耗时，取 P95。
3. **标签切换**　在已打开的 20 个标签间切换至少 100 次，记录 P95。
4. **内存**　相同 20 个文件连续开关 3 轮，记录应用与 WebView 进程总驻留内存（macOS 活动监视器“内存”列，Windows 任务管理器中应用与 `msedgewebview2.exe` 合计）。
5. **安装包**　同平台、同架构、同压缩配置记录 `.app`/DMG/`.pkg` 与 Windows 安装包体积。

## 5. 已测资源基线

以下均为 jsdom 中的同步处理时间，只用于同机趋势对比，不代表输入到绘制延迟。

**工作区基准**　`VITE_WORKSPACE_BENCH=1 pnpm --filter @nodalstudio/frontend exec vitest run src/benchmarks/code-workspace.test.tsx`，连续 3 次，各项为中位数（ms）。

| 树节点 | 操作 | 第 1 次 | 第 2 次 | 第 3 次 |
| --- | --- | --- | --- | --- |
| 1800 | clean/dirty | 2.407 | 2.703 | 2.366 |
| 1800 | navigate | 1.696 | 2.787 | 1.300 |
| 1800 | toggle | 2.978 | 2.721 | 2.182 |
| 1800 | typing | 0.627 | 0.604 | 0.631 |
| 3600 | clean/dirty | 2.834 | 3.458 | 2.978 |
| 3600 | navigate | 1.282 | 1.193 | 1.005 |
| 3600 | toggle | 5.733 | 5.577 | 4.902 |
| 3600 | typing | 0.610 | 0.600 | 0.606 |

**大样例输入**　`VITE_EDITOR_BASELINE_REPORT=1` 下的计时，每项 100 次按键，前 5 次预热不计。第 1 次与整套场景同进程运行，后 2 次单独运行。

| 样例 | 第 1 次 中位 / P95 | 第 2 次 中位 / P95 | 第 3 次 中位 / P95 |
| --- | --- | --- | --- |
| 10k 行，单光标 | 0.839 / 1.069 | 0.930 / 1.334 | 0.927 / 1.300 |
| 100k 字符单行，单光标 | 2.821 / 3.128 | 0.599 / 0.627 | 0.625 / 0.710 |
| 1000 行列选拖动（单次） | 3.297 | 7.796 | 7.540 |
| 1000 个光标，单次按键 | 74.302 / 78.380 | 64.152 / 68.275 | 67.813 / 74.158 |

1000 个光标时，单次按键在 jsdom 中的同步处理已超过 60 ms，尚未计入布局和绘制，超出方案 50 ms 的 P95 预算。须在 R-2 中用真实 WebView 确认，并定位到编辑器事务、选区绘制还是 React 提交。

**2026-12-18 定位与修复**　CPU 剖析显示约 90% 耗时在 CodeMirror `changeByRange` 内部：它把每个新改动映射到之前所有选区并合并不断增长的改动集，复杂度 O(k²)。[code-multi-cursor.ts](../apps/frontend/src/components/code-view/code-multi-cursor.ts) 对多光标输入和删除非空选区改为一次排序遍历，复杂度 O(k)，并附等价性证明。随机对拍测试共 6000 轮，与 CodeMirror 原实现比较文本、选区和主选区。唯一不等价的相邻情况是：前一处为纯插入，后一处从同一位置开始删除，此时回退原实现。修复后同机 jsdom 中位 3.9 ms、P95 4.3 ms，本节表格保留修复前的数据。另外，选区绘制层原先每个选区都要读一次布局和计算样式，现在每次绘制只读一次。真实 WebView 中的绘制耗时仍待 R-2 实测。另一次在机器负载较高时的预跑结果为中位 278 ms，未计入上表。

**前端构建体积**　为避免并行进行的 M1 原型改动（`main.tsx` 入口与 `monaco-editor` 依赖）混入，在临时目录中以 `fb312b2e` 加未提交的列选改动执行 `tsc -b && vite build`（Vite 8.1.4），构建成功。`index.html` 首屏加载 14 个脚本和 1 个样式表，合计 4,096,125 字节，gzip -9 后 1,118,584 字节。CodeMirror 视图核心位于首屏分包 `dist-*.js`（295.13 kB）。`dist` 目录共 121 个文件，约 17.6 MiB，其中 JS 15,621,522 字节，CSS 1,085,779 字节。

| 资源 | 大小 | gzip | 说明 |
| --- | --- | --- | --- |
| `index-*.js` | 1,954.50 kB | 578.91 kB | 入口 |
| `Button-*.js` | 1,079.62 kB | 305.65 kB | 首屏共享分包 |
| `index-*.css` | 545.06 kB | 81.93 kB | 首屏样式 |
| `dist-*.js`（CodeMirror view） | 295.13 kB | 95.40 kB | 首屏 |
| `CodeReviewWorkspace-*.js` | 319.32 kB | 86.70 kB | Files 工作区，按需加载 |
| `ThirdPartyNotices-*.js` | 6,598.80 kB | 509.28 kB | 按需加载 |
| `elk-worker.min-*.js` | 1,425.00 kB | — | Worker |
| `terminal-xterm-core-*.js` | 556.53 kB | 149.38 kB | 按需加载 |
| `markdown-check.worker-*.js` | 321.04 kB | — | Worker |
| `code-extension-syntax.worker-*.js` | 81.92 kB | — | Worker |

## 6. 尚待人工测量

- 第 4 节 M1–M6 的全部手工项，macOS WKWebView 与 Windows WebView2 各一轮，开发版与安装包分别记录。
- 桌面 WebView 中 `add-cursor-below`（M6-4）与软换行列选（M2-2）的结论。
- 安装包中从点击文件到可输入的冷启动中位数（R-1）。
- 真实 WebView 中输入到绘制的 P95，尤其是 1000 个光标场景（R-2），以及标签切换 P95（R-3）。
- 20 个标签开关 3 轮的内存与释放情况（R-4）。
- 各平台安装包体积（R-5）。本次只记录了 Web 构建产物。
