# 01 — 协议、统一块模型与状态不变式

## 1. 两层内容模型（对标 Anthropic / OpenAI / Apple HIG）

Agent 渲染系统将单轮交互划分为两层正交模型，避免 UI 层直接拼接零散字符串或混用不同供应商的事件格式：

1. **回合块层（`AgentMessageBlock`）**：管理推理过程（`thinking`）、工具轨迹（`tool_trace`）、结构化正文（`markdown`）与错误状态（`error`）的固定有序渲染。
2. **文档块层（`AgentDocBlock`）**：流式安全 Markdown 解析器输出 13 种强类型 AST 块节点，完全通过声明式组件渲染，**严禁 `dangerouslySetInnerHTML`**。

---

## 2. 供应商无关的流式事件协议（NDJSON Normalization）

无论底层接入 Claude Code、Codex、OpenCode、Antigravity 还是自研 HTTP SSE 流，后端驱动层必须将各家私有事件归一为以下 6 种标准事件：

| `kind` | 载荷字段 | 语义 | 前端处理规则 |
| :--- | :--- | :--- | :--- |
| `"session"` | `providerSessionId` | 会话续接 ID | 持久化到当前 session+tool 键，拒绝含 shell 注入字符的 ID |
| `"thinking"` | `text` | 思考/推理增量或摘要 | 累加至有界思考缓冲（≤ 24,000 字符），去重相同快照 |
| `"tool"` | `toolName`, `toolActivity?` | 工具调用事件 | 工具名称去重，按活动 ID 更新结构化轨迹。两份列表各保留至多 20 项 |
| `"delta"` | `text` | 正文 Markdown 流式增量 | 追加至正文流缓冲，触发增量渲染与闪烁光标 |
| `"done"` | `text?` | 最终完整文本或结束信号 | 若流式增量为空则回落使用 `done.text`；结束并固化 |
| `"error"` | `text` | 失败/取消原因 | 输出结构化 `error` 块，保留已收集的思考与工具轨迹 |

### 多引擎解析踩坑与防重规则
- **Claude Code**：兼容外层 `{"type":"stream_event","event":{"type":"content_block_delta",...}}` 包裹；按单条 assistant 消息记录 `saw_claude_thinking_delta` / `saw_claude_text_delta`，防止流式 delta 后尾随的完整 `assistant` 快照导致思考与正文**双倍重复**。
- **Codex**：从 `item.completed` 的 `reasoning` 提取 `text` 或 `summary[].text` 并补尾随 `\n`。
- **OpenCode**：对 `part.type ∈ {"reasoning", "thinking"}` 若不以 `\n` 结尾则自动补 `\n`，防止多段推理黏连成一行。
- **Antigravity**：`step_type` 必须 `to_ascii_lowercase()` 匹配（兼容大写枚举如 `PLANNER_THOUGHT`）；同一 `step_update` 若已发射 `thought_delta`/`thinking_delta`，则 `text_delta` 分支不得重复发射 `thinking`。
- `AgentCliTurnResult` 返回有界的 `thinkingText`、`toolsUsed` 和 `toolActivities`，供前端在 RPC 结束时固化回合内容。
- Codex 命令输出按活动 ID 接收增量，以完成事件的输出快照为准。每项最多展示 8 KiB 的文本。历史预览从原生会话读取结果，NodalStudio 持久化记录只保留工具元数据。

---

## 3. 核心状态不变式（State Invariants）

1. **按块类型生成稳定 React Key**：
   - Codex 正文按原生消息 ID 生成稳定 key，每条消息拥有自己的 Markdown 边界。通用块按 `block.type` 的独立计数器生成 key。
   - 严禁使用数组索引 `${block.type}-${index}`，否则流式途中新出现 `tool_trace` 会把 `markdown-0` 变成 `markdown-1`，导致整棵 `AgentContentCanvas` 卸载重挂载（丢失代码折叠、Mermaid 视图模式并重复触发图片 IPC）。
2. **空白回复守卫**：
   - `buildTurnMessageBlocks` 必须校验 `replyText.trim()` 非空才生成 `markdown` 块。
   - 外层“复制/转发”动作条同样必须校验 `replyText.trim()` 非空，防止空白气泡挂出无效操作按钮。
3. **有界内存与跨设备同步体量防护**：
   - 内存流式累加、后端结果与本地数据库持久化三处统一对 `thinkingText` 施压上限 `24_000` 字符（超限截断并补 `…`），`toolsUsed` 上限 `20` 项。
   - 跨设备同步出站消毒时**剥离 `thinkingText`**（仅本机留存），入站时保留本机值或对远端值截断（≤ 4,096 字符），防止长推理链撑爆 4 MiB Delta / 16 MiB Checkpoint 同步包。
   - 工具活动可能包含命令参数和本机路径。跨设备同步与便携导出均剥离 `toolActivities`，同步接收端保留该回合的本机活动记录。
4. **活跃请求守卫与异常清理**：
   - 流式事件回调修改任何 `requestId` 映射前，必须校验 `requestId` 仍存在于活跃表内，防止迟到 IPC 事件重新注入已清理的幽灵条目。
   - 初始运行记录持久化（`saveAgentRun(initialRun)`）必须放入 `try { ... } finally { ... }` 内部，避免落盘异常导致活跃锁永久残留。
