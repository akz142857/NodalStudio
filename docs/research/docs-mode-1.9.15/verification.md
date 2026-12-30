# 文档模式复现记录与技术边界

[回到评审](README.md) · [原型](prototype.html) · 2026-12-30 · 主干 `f1ed1b3b`

## 本轮如何核对

| 层次 | 本轮结果 | 可证明的范围 |
| --- | --- | --- |
| 前端现有测试 | Docs 8 个文件 125 项通过。Agents 相邻 4 个文件 23 项通过 | 组件、会话、来源范围、任务交接、验收与文档建议。包含模拟的文件系统和模型响应 |
| Rust 现有测试 | 31 项通过，2 项性能基准默认忽略 | 本机目录、读写、索引、隐藏项、文件身份、任务来源等定向测试 |
| 额外行为复现 | 5 个临时用例全部观察到下文所述行为 | 调用实际前端函数，替换平台 I/O，验证当前行为。没有向提供商发送资料，没有修改真实用户文件 |
| 当前组件走查 | 以 Vite 打包真实 `DocsWorkspace`、中文翻译和应用样式，在离线 Chromium 下加载内存样本，1360 × 820 深色 | 验证选段、搜索空结果和 YAML 只读预览。前端数据层替身按下文的原生规则返回。未加载主窗口外壳，未连接 Tauri |
| 提案走查 | 在 macOS 上用 Playwright 驱动 Chromium 143，直接打开本地 HTML | 测试提案交互、文字、按钮状态、横向溢出和结果。模型、版本变化、验收与写回仅作模拟 |

### 现有套件的复测命令

从仓库根目录运行。额外五个复现和原型走查单独统计，不纳入下方命令的通过数。测试时本机使用 Node 22.22.2、pnpm 10.32.1、Vitest 4.1.10。仓库建议使用 Node 24。

```sh
pnpm --dir apps/frontend exec vitest run src/components/docs/
pnpm --dir apps/frontend exec vitest run src/components/agents/HandoffReview.test.tsx src/components/agents/PipelineStepDocuments.test.tsx src/components/agents/task-acceptance.test.ts src/components/agents/agent-handoff.test.ts
cargo test --locked --offline -p nodalstudio-desktop --lib docs:: -j 3
```

未做包安装、Windows 实机验收、真实 CLI 或 API 调用、全仓回归、用户访谈或价格实验。本次没有重新跑十万篇基准。[旧版记录](../../DOCS_WORKSPACE_ACCEPTANCE.md#十万篇重启复测)中的 P95 34 ms 来自 macOS 开发应用、生产前端、已有索引、合成短文的正式样本，计时从输入到完整结果。另有 240 ms 的预热样本和历史超时。该数字不应作为冷启动、发行包或通用性能承诺。

## 文件类型与范围

| 文件或目录 | Docs 读取与编辑 | 文件名搜索 | 正文检索 | Docs 选作整理来源 |
| --- | --- | --- | --- | --- |
| 普通 `.md`、`.markdown`、`.txt` | 可写。UTF-8，无 NUL，单文件最多 2 MiB | 可 | 可 | 可，仍受请求预算限制 |
| `.yaml`、`.json`、源码、`.mdx` 等 | 文本满足相同读取限制时只读预览 | 可 | 不参与 | 不在 Docs 文本来源白名单 |
| 支持的位图、视频、PDF | 只读。原生上限依次 25、50、30 MiB，解码依赖 WebView | 可 | 不参与 | 无内置提取正文或多模态整理路径 |
| SVG、音频、Office 和其他二进制 | SVG 和音频被排除在 Docs 媒体预览之外。符合文本条件的内容仍可能显示为源码，其余视情况转系统应用 | 可 | 不参与 | 不参与 |
| 点前缀文档或目录 | 开启显示后可按类型打开。再次隐藏不关闭已打开的标签 | 普通目录检索跳过 | 跳过 | 能手动选择的文本仍需核对，隐藏选项不能作为发送隔离手段 |
| `.git`、`.nodal-doc-*` 内部名称 | 受路径检查限制 | 排除 | 排除 | 排除 |

表格假设文件在当前授权目录内，路径合法且可读取。文件名命中不保证能够打开，空查询列出的已开标签也不代表路径已进索引。只读指内容编辑器，文件树仍可提供管理动作。

- [类型与路径](../../../apps/desktop/src-tauri/src/docs/files.rs#L13) · [媒体限制](../../../apps/desktop/src-tauri/src/code_view/files.rs#L474) · [文本校验与版本](../../../apps/desktop/src-tauri/src/text_file.rs#L14) · [共享阅读器接入](../../../apps/frontend/src/components/docs/Editor.tsx) · [隐藏项规则](../../../apps/desktop/src-tauri/src/docs/files.rs#L552)
- [活动根目录](../../../apps/desktop/src-tauri/src/docs/mod.rs#L237)与最近位置不同。新建时文件选择器只处理名字，还需授权所在目录。切换时替换活动会话。读取时核对目录身份和相对路径，不跟随目录链接。文本和受支持媒体读取拒绝多重硬链接。路径上限 2,048 字节、最多 24 个组成部分。[路径约束](../../../apps/desktop/src-tauri/src/code_view/files.rs#L616)
- [文件树](../../../apps/desktop/src-tauri/src/docs/tree.rs#L9)普通窗口 128 行，跨页选择每批最多 4,096 条路径，最多展开 256 个目录。Ctrl/⌘A 针对当前树的展开顺序。复制单个顶层来源的递归预算为 10,000 项、128 MiB、深度 64，仍受路径和类型等约束。[复制](../../../apps/desktop/src-tauri/src/docs/files.rs#L171)
- [搜索](../../../apps/desktop/src-tauri/src/docs/search.rs#L114)用路径和正文的三字节签名筛选，复读文件确认结果。扫描预算 200,000 个目录项和 64 MiB 累计路径。单个查询最多 2,048 字节，原生并行在途请求最多 16 个。每个结果集最多 250 条。读取失败、预算或命中上限可使结果不完整。超过 64 KiB 的签名输入走回退，并非超过 64 KiB 就不能搜。
- [自动保存与监听](../../../apps/frontend/src/components/docs/session.ts#L474)按标签串行处理写入。[界面](../../../apps/frontend/src/components/docs/DocsWorkspace.tsx#L425)在可见时约每 1.2 秒检查监听版本，无监听时约每 4.5 秒轮询，窗口聚焦也会刷新。索引基于磁盘，草稿的新词不保证立刻能搜到。恢复依靠本机目录和草稿记录，不能替代备份。

## 模型与工程边界

| 操作 | 数据去向与现有控制 |
| --- | --- |
| 本机读写与检索 | 最近目录、定位偏好、[草稿 JSON](../../../apps/desktop/src-tauri/src/docs/mod.rs#L386)、任务关联和搜索缓存可分开保存在设备上。草稿保存正文。恢复页与词项签名分片的保护方式不同，[持久化说明](../../DOCS_SCALE_AND_INVARIANTS.md#持久化范围)明确记录分片未加密。移出项目列表不等于清除全部本地记录 |
| 本机检索供问答 | [retrieve](../../../apps/frontend/src/components/docs/retrieve.ts)把问题拆成至多 4 个字面词或引号短语，查询限 512 个 JS 字符串长度单位。文件名、正文两路查找，排名后最多读取 8 个文件，返回最多 24 个片段。以标题分段，标题稀少或很长的文档可能形成大段。可读取部分已打开标签的草稿内容 |
| 调用模型 | [行内请求](../../../apps/frontend/src/components/docs/inline-assistant.ts)包含指令、相对路径、选段或全文和可选的上次结果。[整理请求](../../../apps/frontend/src/components/docs/sources.ts)可含来源、目标、结论与证据摘要。整理按来源条目加目标合计最多 8 份，同一文件的多段也占名额。序列化用户消息上限 28,000 UTF-16 码元，含路径、格式、指令等。服务商可能留存请求 |
| 创建或关联任务 | [应用入口](../../../apps/frontend/src/App.tsx#L2838)将建任务能力限制在社区版和支持任务的项目。[手动交接](../../../apps/frontend/src/components/docs/DocTransfer.tsx)还检查目标 repo。任务字段可能进入项目历史。独立的[本机关联](../../../apps/desktop/src-tauri/src/docs/links.rs)记录目录、项目、任务修订、相对路径和版本，可带 UTF-16 选区与摘要。一个项目内每个任务保留一条当前来源链接。移动会尝试迁移该记录，不改 Markdown 正文 |
| 更新文档 | [任务证据](../../../apps/frontend/src/components/agents/document-evidence.ts)要求通过的条件、当前运行及产物、已验证目标、可写回判定和当前工作树等，写回前再查。另一条路径允许用户审阅未经独立验证的回复。[单段保存](../../../apps/frontend/src/components/docs/sources.ts#L112)核对选区、版本及写入后读回，提供有条件撤销。[普通整理](../../../apps/frontend/src/components/docs/Organize.tsx#L199)也能更新整篇，不能把单段保证套用到所有写入 |
| 选择性发布 | [另存](../../../apps/frontend/src/components/docs/FileDialog.tsx)检查目标目录，列出部分引用与路径，带来源的跨目录导出还有私人引用检查。规则无法识别所有敏感文本。实际文件写入不负责 Git 发布。使用 [Code 审阅入口](../../../apps/desktop/src-tauri/src/docs/mod.rs#L694)另行检查仓库变更 |

## 五个额外复现

下列测试使用真实 `Session`、`retrieve`、`fitSources`、`capture`、`snapshotDoc` 和 `prepareMessages`，在 Vitest 内模拟 `docs` 平台函数。测试脚本为临时审计工具，未加入应用测试目录。以下提供最小输入、顺序和观察结果。

### 复现 1

**范围扩大到整篇**。让文件名查询命中 `TinyASR.md`，正文查询返回空。文件只有四行，依次为「# 测试笔记」「通过。」「## 其他安排」「周五预订青山会议室」。执行 `retrieve` → `fitSources("ask", …)` → `prepareMessages`。结果只有一个来源，范围 L1–L4，用户消息中出现了会议室安排。[文件名回退](../../../apps/frontend/src/components/docs/retrieve.ts#L184)把全文作为候选，[整理窗口](../../../apps/frontend/src/components/docs/Organize.tsx#L114)把容量允许的候选加入清单。可移除来源，检索没有自行发出模型请求。

### 复现 2

**同版本恢复后未自动保存**。打开 `A.md`，版本 A。令下一次 `docs.read` 拒绝并返回 `access`，强制 `poll(true)` 后标签报 `missing`。此时编辑为 `new`，下一次刷新读回原版 A，推进模拟时钟 2 秒。标签错误已清空，但仍为 dirty，保存调用 0 次。再手动保存一次成功。[编辑调度](../../../apps/frontend/src/components/docs/session.ts#L446)在异常状态不入队，[刷新](../../../apps/frontend/src/components/docs/session.ts#L594)在同版本恢复时只清错误。实验证实自动保存未恢复，没有观察到正文丢失。

### 复现 3

**多项移动部分成功**。打开 `A.md`、`B.md`。批量将 A、B、C 依次移到 `out/`。第一项返回成功，第二项返回 `exists`。观察到两次移动调用，第三项未执行。内存标签为 `out/A.md`、`B.md`，布局中首项仍是 `A.md`，主动刷新序号没有增加。[循环](../../../apps/frontend/src/components/docs/session.ts#L645)中途退出后没有走到尾部的持久化与刷新。后续监听可能更新树。这里没有模拟系统崩溃，不能据此声称文件丢失。

### 复现 4 和 5

**请求长度与界面预期不同**。28,001 个「中」可以打开。整篇 `snapshotDoc` 返回 `limit`，选一个字则成功。取 27,999 个「中」构造来源，添加问题和 JSON 后超过 28,000。另一次向 `capture` 传入 9 个 Markdown 路径，在读取首篇前即得到 `limit`，因此无法在下一步复核界面删减。[单篇快照](../../../apps/frontend/src/components/docs/handoff.ts#L91) · [来源捕获](../../../apps/frontend/src/components/docs/sources.ts#L16) · [整理预算](../../../apps/frontend/src/components/docs/Organize.tsx#L66)

## 界面核对

- 同尺寸同样例的 [原组件选段](screens/current.png) 与 [提案对照](screens/design.png)。现版浮动按钮只有「问 Agent」，提案增加本地查找和手动建任务。原型的演示底栏不属于生产导航。
- [原组件搜索](screens/current-search.png)与[原组件 YAML](screens/current-yaml.png)使用同一组内存文件。输入 `file_limit_min` 时，现版建议检查拼写。[提案空结果](screens/design-search.png)解释范围。真实索引范围依据原生代码与 Rust 测试核对。
- 原型以 1360×820、1152×720、1052×645、960×640、768×512、650×588 和 390×844 走查。桌面配置最小窗口为 [960×640](../../../apps/desktop/src-tauri/tauri.conf.json#L21)，更窄尺寸用于排查布局。检查了[浅色任务表单](screens/task960.png)、[失败条件](screens/failed.png)、[复核过期](screens/stale.png)。关键容器未发现横向溢出。
- 在原型中检查了模拟请求默认只含 S1、加入 S2、错误项目阻止保存、失败时阻止更新、外部变化暂停应用、重新核对、应用与撤销保留外部新增文字。另测文件名切换、只读 YAML、大纲定位、编辑、鼠标拖选、选择整段、新建和重置。在 960、768 和 390 像素宽下检查了键盘切换搜索范围、回车打开、空格建任务、Esc 退出和焦点恢复。原型仅实现示例所需的 Markdown 子集和单段选择，没有通用语义引擎、目录授权、真实任务服务或文件写入。
