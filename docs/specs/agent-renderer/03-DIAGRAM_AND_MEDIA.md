# 03 — 离线 Mermaid SVG 引擎与媒体 Lightbox 规范

## 1. 零依赖离线 Mermaid 解析与布局（`mermaid-parser.ts`）

受限于桌面端严格 CSP（禁止动态加载外部 CDN、禁止 `eval`/不可信内联脚本），渲染系统内置了一套**完全离线、纯 TypeScript、零第三方依赖**的 Mermaid 解析与 SVG 布局引擎。

### 1.1 支持的 4 大图表家族

| 图表类型 | 头声明 | 支持语法与布局特性 |
| :--- | :--- | :--- |
| **Flowchart** | `flowchart TD/TB/BT/LR/RL`、`graph ...` | 6 种节点形状（矩形/圆角/菱形/圆柱/胶囊/圆点）、顶层 `;` 多语句、链式边 `A --> B -->|ok| C`、`&` 扇出/扇入、`:::class` 简写、含连字符行内标签 `A -- non-blocking --> B`、`---`/`-.-` 无箭头边、DFS 破环分层布局、回边外绕与自环弧 |
| **State** | `stateDiagram`、`stateDiagram-v2` | `[*]` 启停圆点、`state "描述" as ID`、支持 `direction LR/RL/TD/TB/BT` 方向切换 |
| **Sequence** | `sequenceDiagram` | `participant`/`actor ... as ...`、实线/虚线消息、激活后缀 `->>+`/`-->>-`、自调用环、动态列间距与最右自环 viewBox 扩展、`alt`/`else`/`opt`/`loop`/`Note` 分隔带 |
| **ER** | `erDiagram` | 实体属性块（`type name PK|FK|UK`）、网格布局、盒边框交点路由、跨实体/并行曲线避让、自关联环、两端基数标注（`1`/`0..1`/`1..*`/`0..*`）及顶层关系标签（永不被实体框遮挡） |

> **优雅降级原则**：凡遇到未支持的 Mermaid 图表类型（如 `gantt`、`pie`、`gitGraph`）或流式 `unclosed: true`，`parseMermaidDiagram` 返回 `null`，`DiagramBlockCard` 自动降级渲染为语法高亮 `CodeBlockCard`，绝不报错或白屏。

### 1.2 SVG 渲染与排版铁律（`DiagramBlockCard.tsx`）

1. **多图 Marker ID 隔离**：每个 SVG 实例必须通过 React `useId()` 生成独立 `<marker id>`（如 `${markerId}-inline` 与 `${markerId}-full`），防止同页渲染多张图表时箭头 ID 冲突。
2. **CJK 感知宽度与安全截断**：
   - 使用 `estimateTextWidth(text, mono)`（ASCII `7.4px`/等宽 `7.6px`，CJK `13px`/等宽 `13.5px`）统一计算节点宽度、ER 属性宽度与边标签胶囊宽度。
   - 所有文本经 `truncateSvgLabel(text, budget)` 截断加 `…`，并在截断时附带 `<title>{fullText}</title>` 原生提示。
   - 菱形节点因斜边收窄，文本宽度预算按 `width * 0.68 - 12` 计算。
3. **几何洁净度**：
   - 数据库圆柱体使用开放顶部 `<path>` 车身 + 顶部 `<ellipse>`，避免顶部横线穿透椭圆。
   - ER 实体头部使用仅上圆角 `<path>`，并在最上层补绘统一外框 `.agent-diagram-er-frame`，消除头部底部圆角缺口。
4. **状态按 `code` 隔离**：`viewMode`（`preview` / `source`）与 `fullscreen` 绑定到当前 `code` 字符串，切图或流式内容变动时自动归零，不残留幽灵 `Escape` 监听。

---

## 2. 图片预览与全屏 Lightbox 规范（`ImageBlockCard.tsx` & `ModalSurface.tsx`）

### 2.1 图片来源白名单
- **允许直接内联**：仅 `data:image/(png|jpeg|jpg|webp|gif);base64,...` 与 `blob:...`；**严格排除 `data:image/svg+xml`**。
- **允许通过宿主回调加载**：本地栅格路径（剥离 `?query` / `#fragment` 与 `file://` 后扩展名为 `.png/.jpg/.jpeg/.webp/.gif`），调用 `resolveLocalImage(worktreePath, src)` 获取安全的 Base64 Data URI。
- **降级卡片**：远程 `http(s)://`（受严 CSP 拦截）、`.svg` 或加载失败时，展示干净的文档回退卡片，提供 `onOpenFilePath` 跳转。

### 2.2 零残留状态与原生顶层弹窗
- 异步加载结果与弹窗状态以 `requestKey = \`${worktreePath ?? ""}\0${trimmedSrc}\`` 标记，Props 变化瞬间清除旧图与失败态。
- 全屏 Lightbox 标题遇到无 `alt` 的 Base64 URI 时显示本地化 `"Image Preview"` / `"图片预览"`，绝不把数万字符 Base64 原文吐进标题栏。
- **强制使用原生 `<dialog>.showModal()`（`ModalSurface`）**：
  - 自动进入浏览器 Top Layer，无视外层 `z-index` 层叠上下文；
  - 当 Lightbox 在外层抽屉/阅读器内打开时，按 `Escape` **仅关闭最顶层 Lightbox**，绝不误关外层模态框；
  - 自动聚焦 `[data-modal-focus]`（关闭按钮），支持 Tab 焦点陷阱，关闭后自动恢复焦点至原触发按钮。
