# 05 — Apple macOS HIG 扁平编辑态视觉与 CSS Token 规范

## 1. 核心视觉原则（Flat Editorial Canvas）

1. **去卡片化、去投影、去冗余元信息**：
   - 助手正文直接落于对话画布之上（`background: transparent; border: 0; box-shadow: none`），阅读视宽收敛在 `max-width: 780px`。
   - 用户气泡采用极轻中性无边框填充（`color-mix(in srgb, var(--ds-text) 5.5%, transparent)`），避免大面积高饱和蓝块抢夺视觉焦点。
   - 代码块、表格、图表统一采用 `1px solid var(--ds-separator)` 细线边界与 1.5%~2.5% 微弱底色，零 `box-shadow`。
   - 行内代码与文件/表引用芯片采用无边框柔底胶囊；Callout 采用左侧 `3px` 语义色竖条，不套四边粗框。
2. **渐进式披露（Progressive Disclosure）**：
   - 思考过程在流式阶段自动展开并显示脉冲圆点，回答完成后默认折叠为单行 `"Thought for 4.2s"` / `"已思考 4.2s"` 轻量披露条，点击可随时展开回看。
   - 长代码块超过 28 行自动折叠，底部提供满宽展开按钮。

---

## 2. 语义 Token 契约与 WCAG AA 对比度红线

> **严格禁令**：
> 1. 禁止使用硬编码十六进制色（`#fff`）与字面像素字号/圆角，全部通过 `--ds-*` 语义 Token 表达。
> 2. **绝不可将 `*-fill` 按钮底色 Token（如 `--ds-accent-fill`、`--ds-positive-fill`）直接用作文字前景色**——深色模式下它们与 `--ds-surface` 的对比度仅 2.3:1~3.0:1，严重违反 WCAG AA。前景色必须使用语义前景 Token（`--ds-accent`、`--ds-positive`、`--ds-warning`、`--ds-danger`）。

| 类别 | 必需 Token | 用途 | 对比度要求 |
| :--- | :--- | :--- | :--- |
| **文字** | `--ds-text`、`--ds-secondary`、`--ds-tertiary` | 正文、次级标签、静息操作按钮 | ≥ 4.5:1（浅/深双主题） |
| **表面** | `--ds-window`、`--ds-surface`、`--ds-subtle`、`--ds-field`、`--ds-hover` | 遮罩、主画布、代码块头、输入、悬停 | 层级可区分、无脏灰 |
| **边框** | `--ds-border`、`--ds-separator` | SVG 节点/生命线/表单、细分割线 | 图形对象 ≥ 3:1 |
| **语义前景** | `--ds-accent`、`--ds-positive`、`--ds-warning`、`--ds-danger` | 链接、徽章文字、状态点、Callout 竖条 | ≥ 4.5:1 |
| **语义柔底** | `--ds-accent-soft`、`--ds-positive-soft`、`--ds-warning-soft`、`--ds-danger-soft` | 状态胶囊/Diff/标签柔底背景 | 不降低内部前景对比度 |
| **实心填充** | `--ds-accent-fill`、`--ds-on-accent` | 选中任务勾选框、流式光标、主按钮 | 仅配 `--ds-on-accent` |
| **排版/圆角/动效** | `--ds-font-mono`、`--ds-text-control`、`--ds-text-caption`、`--ds-weight-medium`、`--ds-weight-emphasis`、`--ds-radius-small/control/dialog/pill`、`--ds-motion-fast`、`--ds-focus-ring`、`--ds-focus-inset` | 统一字体缩放、圆角体系与键盘焦点环 | 支持系统动态字号与高对比度 |

---

## 3. 无障碍与键盘交互铁律

1. **防止 `overflow: hidden` 裁切焦点环**：圆角容器内的满宽按钮（如 `.agent-code-card-expand`）必须使用内嵌焦点环：
   ```css
   outline: var(--ds-focus-ring);
   outline-offset: var(--ds-focus-inset); /* -2px */
   ```
2. **滚动容器居中防截断**：`.agent-diagram-stage` 与 `.agent-lightbox-body` 启用 `overflow: auto` 时，**禁止**写 `align-items: center; justify-content: center`，应对子元素（`.agent-diagram-svg` / `.agent-lightbox-img`）使用 `margin: auto`，确保超宽/超高时顶部与左侧仍可完整滚动。
3. **双轨减少动态效果**：所有动画（流式光标、实时圆点、思考脉冲点）必须同时匹配 `@media (prefers-reduced-motion: reduce)` 与应用内 `:root[data-reduce-motion="true"]`。
4. **语义关联**：`ThinkingBlock` 展开按钮必须绑定 `aria-expanded` 与 `aria-controls={bodyId}`；Lightbox 关闭按钮使用 `data-modal-focus=""` 自动获得初始焦点并在关闭后归还焦点。
