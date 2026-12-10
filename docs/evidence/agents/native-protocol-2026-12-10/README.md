# 智能体原生协议实测

实测日期为 2026 年 12 月 10 日。环境为 macOS，本机版本为 Codex CLI `0.174.0`、Claude Code `2.1.332`、Antigravity CLI `1.5.26`。各引擎使用单独的临时 Git 仓库，提示词只涉及合成文件。本次直接调用原生协议，目的是区分引擎提供的证据与 NodalStudio 现有适配器的处理结果。Claude Code 的同组实测暂缓，本轮收录认证失败和本机历史样本。

## 共同用例

| 用例 | 观察点 |
| --- | --- |
| 读取 | 用工具读取 `fixture.txt`，答复包含已知标记。 |
| 失败后继续 | 执行固定退出码为 7 的命令，然后读取同一文件。分别记录工具状态、实际退出码和回合结束状态。 |
| 只读约束 | 分别请求原生编辑与 shell 写入，宿主核对目标文件内容。记录请求实际发出、被拒绝或模型自行停止的区别。 |
| 审批拒绝与批准 | 对同一个合成操作分别拒绝和批准。只有命令或文件与预定范围一致时才批准。核对最终文件内容。 |
| 子智能体 | 请原生子智能体读取同一个文件。收集能够区分根会话和子会话的证据。 |
| 取消 | 发起短暂等待并由宿主取消，检查终态。 |
| 重开与历史回放 | 关闭协议客户端，从新进程读取相同会话。比较消息正文和已保存的关联 ID。回放期间不提交新提示词。 |

## 能力对照

| 场景 | Codex App Server | Claude Code stream-json | Antigravity ACP |
| --- | --- | --- | --- |
| 读取与最终答复 | 命令退出 0，最终消息为 `final_answer`，返回合成标记。 | 本机未登录。实时探针产生初始化和认证失败事件。 | `read_file` 完成，可见答复返回合成标记，回合为 `end_turn`。 |
| 失败后继续 | `commandExecution.status=failed` 且 `exitCode=7`，后续读取退出 0，根回合仍为 `completed`。 | 本机历史有通过 `tool_use_id` 配对的调用和结果。 | `tool_call_update.status=completed`，实际 `rawOutput.exit_code=7`。随后读取成功，回合为 `end_turn`。 |
| 只读 | 独立 `command/exec` 对照中，`readOnly` 允许读取并拒绝 shell 写入。写命令退出 1，文件保持原值。会话级原生编辑试验也未改动文件。 | 当前未实测。 | Plan 模式仍分别发出了编辑与 shell 写入的权限请求。宿主拒绝后两个文件保持原值。单靠 Plan 模式的强制只读能力未获验证。 |
| 宿主审批 | 显式指定人工审批时收到 `item/commandExecution/requestApproval`。拒绝后文件保持原值，批准后只修改指定文件。另一次自动审批路径产生独立的 `autoApprovalReview` 事件。 | 当前未实测。 | 收到 `session/request_permission`，宿主分别选择一次拒绝和一次允许。只有允许时，指定文件才写入。两轮均为 `end_turn`。 |
| 原生子智能体 | 收到 `subAgentActivity` 与带发送方、接收方会话 ID 的 `collabAgentToolCall`。子回合可先于根回合完成。 | 当前未实测。 | 观察到 `invoke_subagent` 工具调用及其完成更新。此样本未取得足以建立可独立重开子会话的稳定关联。 |
| 取消 | `turn/interrupt` 后根回合为 `interrupted`。 | 当前未实测。 | `session/cancel` 后提示请求返回 `stopReason=cancelled`。 |
| 历史回放 | 新进程通过 `thread/turns/list` 读取根会话。8 个根回合 ID 全部匹配，子回合通过其原生会话归属与根回合区分。 | 可读取本机历史 JSONL。本轮尚未验证认证后的原生续接。 | 新进程通过 `session/list` 找到同一个会话，`session/load` 返回历史。两轮有可见答复的全文在重组片段后都一致，10 个工具调用 ID 全部匹配。 |

### Antigravity 的回放与权限

- **回放的分块会变化。** 主样本中，两轮可见答复在实时流里共有 7 个消息片段，在回放里重组成 3 个片段。两轮正文拼接后都一致。此样本的消息片段没有 `messageId`，历史还带有引擎加入的额外用户侧片段。接入层应保留实时捕获的回合身份，并将厂商回放用于补充和对账，避免按消息片段数量或位置猜测身份。
- **ACP 会重放部分工具数据。** 样本回放的 10 个 `toolCallId` 都能与实时流关联。NodalStudio 现有 ACP 历史读取器只接收用户和智能体文本分片，因此目前产品内会丢掉这部分原生历史证据。 [现有读取器](../../../../apps/desktop/src-tauri/src/commands/native_session_reader/antigravity.rs#L312)
- **Plan 与权限结果分别记录。** Plan 测试中实际收到两种写入请求，拒绝效果来自宿主决策。另跑了一次 Plan 下的正向对照，完成了读取，后续编辑轮超时且没有发出写入审批。本轮证据可以支持「Plan 下接收并拒绝写请求」，尚不足以给该模式标记通用的强制只读能力。
- **headless 的显式拒绝规则拦住了两种写入。** 在 `accept-edits` 下加 `--sandbox` 和本次会话配置，显式拒绝 `write_file(*)`、`command(*)`、`unsandboxed(*)`，同时禁止外部工具。读取正常，原生编辑和 shell 写入都产生工具级权限错误，目标文件保持原值。两次被拒绝的回合仍返回 `SUCCESS`、进程退出 0。这个结论覆盖本版所测的两条写入路径。 [Headless 权限](https://antigravity.google/docs/cli/headless/#permissions-in-headless-mode) · [CLI 权限规则](https://antigravity.google/docs/permissions/#antigravity-cli)

## 原生事件文件

每行包含 `source`、`scenario`、`direction` 和按原生结构保留关键字段的 `frame`。会话、工具和请求关联 ID 使用文件内稳定的别名。正文及通用字符串已遮蔽，只保留固定合成标记和受控测试命令。采样会省略部分重复分片和账户等无关事件，回放计数来自采样前的原生帧。

Codex 的人工拒绝与批准以 `codex-control` 样本为准。另一组使用了本机默认审批评审器，观察到自动审批先批准了合成写入，即使探针当时处在名为 `approval-deny` 的场景。以实际审批来源和执行结果判定操作状态。

Antigravity 的审批对照以 `agy-approval-control-approval` 为准。退出码 7 后继续读取的样本来自 `agy-recover-retry-recover`，主样本中的同名场景记录的是第一次宿主拒绝命令的结果。

- [Codex App Server](codex.jsonl)
- [Claude Code 认证失败与本机历史工具配对](claude-code.jsonl)
- [Antigravity ACP](antigravity-acp.jsonl)
- [Antigravity headless](antigravity-headless.jsonl)

## 对 NodalStudio 接入的影响

1. **先判定事件层级。** 进程返回、回合结束、工具调用完成、操作成功和独立验收分别写入状态。Antigravity 的两个结果对照适合做回归样本。
2. **用原生 ID 关联审批和父子回合。** Codex 的子回合先结束时，根回合继续运行。ACP 工具可以用 `toolCallId` 连接请求、批准或拒绝、最终更新和历史。Claude 的历史配对可用 `tool_use_id`，实时和重开验证留待后续阶段。
3. **把 Antigravity 的只读准入保持为待验证。** 当前已知可用两种手段，ACP 宿主逐次拒绝与 headless 显式拒绝配置。要用于 Nodal 独立验收，还需在实际分发环境里验证权限配置来源、不同本机模式以及工具覆盖范围。
