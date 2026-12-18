# Code → Files Monaco M1 原型记录

**范围**　仅隔离试验入口和内存样例。不读写真实文件，不改 `CodeEditStore`、保存流程或真实文件的编辑器选择，CodeMirror 仍是所有正常路径的默认引擎。方案见 [迁移方案](./CODE_FILES_MONACO_MIGRATION_PLAN.md)。

## 版本与入口

- `monaco-editor` **0.58.0**（`apps/frontend/package.json` 精确锁定，npm `latest`）。随包新增的生产依赖：`dompurify` 3.4.17、`marked` 14.0.0、`@vscode/diff` 0.0.2-145，已重新生成 `docs/legal/THIRD_PARTY_NOTICES.txt`。
- 0.58 的 `exports` 把 `monaco-editor/*` 映射到 `esm/vs/*.js`，因此实际导入路径为 `monaco-editor/editor/editor.api`、`monaco-editor/features/<名称>/register` 和 `monaco-editor/languages/...`，不是旧版的 `monaco-editor/esm/vs/...`。未导入包根入口（它注册全部语言和 LSP 客户端）。
- 语言：JSON（分词 + JSON Worker 诊断）、TypeScript 仅 Monarch 分词（无 TS 语言服务 Worker）、plaintext。
- 代码：`apps/frontend/src/experiments/monaco/`。`lab-gate.ts` 在 `main.tsx` 中先判断开关，命中时才动态导入 `mount.tsx`，并替代主应用渲染。
- 打开方式：仅开发服务器（`pnpm dev` / `pnpm dev:desktop`）识别 `/?monaco-lab=1`，生产构建忽略该参数；安装包需以 `VITE_MONACO_LAB=1` 构建（Tauri 中无法直接带查询参数）。控制台可用 `__nodalMonacoLab.getText()` 取 LF 快照。
- 配置：缩略图关闭、粘性滚动关闭、`multiCursorModifier: "alt"`、`columnSelection: false`（普通拖动保持线性，Shift+Option 拖动列选）、模型创建后 `setEOL(LF)`、取文本用 `EndOfLinePreference.LF`、`links: false`。主题从当前 `--ds-*` 令牌换算为十六进制后定义（明暗随 `data-theme` 和系统切换）。字体取 `--ds-font-mono` 与 `--monospace-font-size`，行高 1.55。
- 样例：与 [M0](./CODE_FILES_EDITOR_BASELINE.md) 共用 5 份文本，分别为 23 键 JSON、Tab 与中英混排、10,000 行文本、10 万字符单行和 1,000 行列选。另有独立的 TypeScript 样例。模型 URI 为 `inmemory://monaco-lab/<id>`，切换样例用 `saveViewState`/`restoreViewState`，修改状态先比较 `getAlternativeVersionId()`，不等时再比较文本，避免输入后删除仍显示已修改。卸载时释放监听、编辑器和全部模型。

## 构建体积（`pnpm build:web`，2026-12-18，同机）

| 项目 | 引入前 | 引入后 |
| --- | --- | --- |
| 主入口 `index-*.js` | 1,954,509 B | 1,955,288 B（+779 B，开关判断代码） |
| `index.html` 首屏脚本与样式合计 | 4,096,134 B | 4,097,011 B（+877 B；`react-dom` 被拆成独立预加载分包，内容未增加） |
| `dist/assets` 合计 | 18,158,657 B | 23,454,675 B（含第三方声明分包 +33,827 B） |

Monaco 资源全部位于懒加载分包，`index.html` 未预加载任何一项：

| 类别 | 文件 | 原始 | gzip -9 |
| --- | --- | --- | --- |
| 脚本 | `editor.api`、`wordPartOperations`（功能集合）、`jsonMode`、`typescript`、`mount` | 4,103,290 B | 1,039,343 B |
| 样式 | `editor`、`wordPartOperations`、`jsonMode` 三个 CSS | 190,751 B | 29,338 B |
| Worker | `editor.worker` 341,324 B，`json.worker` 470,618 B | 811,942 B | 234,158 B |
| 字体 | `codicon-*.ttf`（独立文件，CSS 中为 `url(/assets/codicon-*.ttf)`，非 `data:`） | 154,520 B | 75,630 B |
| 合计 | | 5,260,503 B（约 5.02 MiB） | 1,378,469 B |

安装包体积尚未测量。

## CSP 与离线

- Worker 通过 `self.MonacoEnvironment.getWorker` 用 `new Worker(new URL("./*.worker.ts", import.meta.url), { type: "module" })` 创建，与 `code-extension-runtime.ts` 一致。未知标签直接抛错，不返回 `undefined`，避免 Monaco 回退到 `blob:` 引导 Worker。`editor.api` 分包中仍包含该回退代码，但此路径不会执行。CSP 未改动。
- 构建产物中没有 jsdelivr、unpkg、cdnjs、esm.sh、skypack 或 Google Fonts 地址。Monaco 分包里的 http(s) 字符串只有 w3.org、json-schema.org、github.com、code.visualstudio.com 和 microsoft.com 的文档或命名空间标识。JSON 默认 `enableSchemaRequest: false`，不会主动请求。
- 样例统一后，在开发服务器用无头 WebKit 复测。JSON 模型为 25 行，切换到 10,000 行样例后读回 449,999 字节，低于 512 KiB 编辑上限。切回 JSON 仍为 25 行。
- 初版样例的冒烟检查（仅浏览器，非桌面）：用本地静态服务器托管构建产物，在 `index.html` 注入与 `tauri.conf.json` 相同的 CSP，以 headless Chrome 打开 `/?monaco-lab=1`。编辑器渲染出 `inmemory://monaco-lab/config-json`，状态为 26 行、LF、1 个模型，`json.worker` 与 `codicon` 字体均从同源加载。本次未触发 `editor.worker`，它按需启动，尚未验证。不带开关打开时共 18 个请求，没有 Monaco 资源。
- 测试：`src/experiments/monaco/lab-gate.test.ts` 验证开关关闭时不调用加载器、不导入 `./mount`，且 `src` 中只有试验目录引用 `monaco-editor`。

## 需要人工在真实桌面端验证（均未验证，不代表通过）

- macOS WKWebView 与 Windows WebView2 中的中文输入法：选词、退格、合成期间 `composing` 状态，以及不触发快捷键。
- Shift+Option 拖动列选（正向和反向，含软换行、Tab、中英混排）、Option 单击增减光标、Shift+Option+Command 加方向键，以及 23 行 `CONFIG` → `HOST` 场景和一次撤销。
- 剪贴板：快捷键、右键菜单复制粘贴，多选区等行数分发，CRLF 粘贴后模型仍为 LF。
- 输入到绘制的延迟、标签切换延迟（1 万行样例、长单行、1000 行列选）。
- 内存与释放：反复切换和重置样例后的模型数、Worker 数和 WebView 驻留内存。
- 离线安装包：以 `VITE_MONACO_LAB=1` 构建 Developer ID、App Store、扩展预览和 Windows 包，断网打开后检查 Worker（含 `editor.worker`）、字体、图标和编辑功能。
- 快捷键冲突：⌘⇧L、⌘[ / ⌘]、⌘F 与工作区命令（试验页没有挂载工作区，需等 M3 接入后验证）。

## 已知风险

- Monaco 以 Chromium 为主要测试目标。macOS 版运行在 WebKit 上，输入法、列选拖动和剪贴板需要单独实测，见方案 3.3。
- 体积约 5 MiB（gzip 后约 1.3 MiB）。其中 JSON 语言服务（`jsonMode` + `json.worker`）约 1.07 MiB；如果只需要分词，可以不加载 Worker 诊断。
- 0.58 新增了 `dompurify`、`marked` 等传递依赖，后续升级时需同步更新第三方声明。
