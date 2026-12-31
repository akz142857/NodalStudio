# 终端审查与回归记录

后续的平铺、布局恢复、SSH 重连、智能体交接和窄窗口验收见[终端会话连续性与交接验收](TERMINAL_CONTINUITY.md)。

审查基线为 `6a5c2990` 上已有的工作区，包含此前的 Tab、复制、快捷命令和分屏改动。范围包括主终端、快捷抽屉、Agent 交互终端、远程文件关联操作、xterm、Tauri 传输和 Rust PTY 背压。分屏同步属于主终端。快捷抽屉共用 TerminalPane。独立 Agent 终端复用输入、粘贴审查与输出确认。

## 主要反例和修复

下表前端文件以 [terminal 目录](../apps/frontend/src/components/terminal/) 为起点。P1 表示误发送、丢输入、泄露或卡死风险。P2 表示操作、性能或反馈偏差。

|级别|可触发的反例|处理与验证位置|
|---|---|---|
|P1|粘贴文本本身带终端控制序列，即使已启用括号粘贴也可能打断边界|[粘贴判定](../apps/frontend/src/components/terminal/terminal-clipboard.ts) 在普通和备用屏幕检查控制字符，必须清除并核对才可发送。编辑后重新验证。测试覆盖嵌入结束标记和中断字符|
|P1|风险检查还在等待或报错，按钮和快捷键仍能发送，中文选词和长按也可能误触发|[粘贴审查](../apps/frontend/src/components/terminal/TerminalPasteReview.tsx) 对检查中、失败、重试和高风险分别处理。高风险需要明确点击操作。测试覆盖键盘与按钮两个入口|
|P1|逐行发送时切换窗格、写入阻塞、进入密码提示，旧计时器仍会发送后续行|[主窗格](../apps/frontend/src/components/terminal/TerminalPane.tsx) 按写入成功推进，停止时清除计时器，逐行复核目标及可见性。只保证停止以后的行不再入队，已提交给 PTY 的字节无法撤回|
|P1|预览只显示一个目标，内容却被分屏广播。密码提示消失后继续同步剩余输入|经审查的粘贴、识别到的密码输入和目标专用路径先隔离当前窗格，可从已有横幅恢复。普通输入按同步组分发。组外改动保留组对象，避免无关操作导致延迟输入丢失|
|P1|Agent 终端粘贴绕过主终端审查，异步读取、延迟回车与新输入相撞|[Agent 会话](../apps/frontend/src/components/agents/AgentSessionTerminal.tsx) 复用审查，绑定会话、写入器和输入代次。测试覆盖隐藏后取消、再次粘贴|
|P1|确认请求丢失后积压输出得不到释放，重复确认又可能错误释放新的字节|[确认队列](../apps/frontend/src/components/terminal/terminal-output.ts) 统一两处实现，串行发送和退避重试。[原生流控](../apps/desktop/src-tauri/src/terminal/session.rs) 对累计进度去重，保留旧版增量入口|
|P1|远程文件面板向未完成的输入行追加 cd 和回车。路径包含 Tab 或 ESC 时引号不足以保护行编辑器|[工作区](../apps/frontend/src/components/terminal/TerminalWorkspace.tsx) 校验会话、运行状态、草稿、缓冲区和提示符。[路径处理](../apps/frontend/src/components/terminal/terminal-drop.ts) 拒绝控制字符，拖放异步返回时复核输入和会话|
|P1|密钥默认值可写入本地明文配置。损坏的快捷命令可能使渲染失败或把字符串当作布尔值|[管理器](../apps/frontend/src/components/terminal/TerminalQuickCommandManager.tsx) 新密钥改为运行时输入。旧默认值保留兼容，可手动清除并保存。[读取](../apps/frontend/src/components/terminal/terminal-quick-commands.ts) 检查结构、参数和执行标志。直接写在命令模板或普通文本参数中的秘密仍由用户管理|
|P2|标签改名时选词回车触发保存，关闭按钮的键盘事件被父标签拦截。命令面板的选中项可移出可视范围|[标签](../apps/frontend/src/components/terminal/TerminalTabBar.tsx) 使用输入法与事件来源保护。[命令面板](../apps/frontend/src/components/terminal/TerminalCommandPalette.tsx) 保持搜索焦点、关联选项、滚动跟随，强制颜色下显示轮廓|
|P2|检测窗口保留的旧 URL 在普通日志到达后复活失效端口，同目录同端口的不同会话键冲突|[端口检测](../apps/frontend/src/components/terminal/terminal-preview-ports.ts) 仅发出延伸到新块的匹配，按会话和端口标识。限制暂存条目为 24，避免重复 ANSI 清理|
|P2|关闭详情时每条命令仍重算整组历史摘要。超长软换行让摘要扫描整个回滚区|[工作区](../apps/frontend/src/components/terminal/TerminalWorkspace.tsx) 仅为当前可见详情按帧取快照。[历史](../apps/frontend/src/components/terminal/terminal-command-history.ts) 在预算边界舍弃不完整逻辑行，保留首尾整行和省略提示。完整复制仍读全部输出|
|P2|粘贴变换遇到超长空白或换行时反复回溯|[粘贴转换](../apps/frontend/src/components/terminal/terminal-clipboard.ts) 仅在空白段起点尝试匹配，末尾换行从后向前处理|

## 不变量和证据等级

### 输出确认的归纳论证

对同一存活会话，设 R 为已计入原生发送的字节，P 为 xterm 已解析的字节，A 为已采纳的累计确认。假设数据按序投递一次、解析回调一次、计数未溢出、同一会话只使用累计协议。命题为 `0 ≤ A ≤ P ≤ R`。初态全零。读取只增加 R，解析只对已收到的字节增加 P。任意一个确认携带历史时刻的 P 值 t。原生拒绝 t 大于 R 的确认，其余通过原子 fetch_max 将 A 更新为 max(A,t)，所以不等式保持。实际减量为 max(0,t−A旧)。按原子操作的顺序求和，中间值相消，减量总和等于最终 A。所有已受理的减量落地后，未确认数为 R−A。重复和迟到事件均无额外减量。

前端只有一个在途请求。确认失败将该批字节归还待发队列，累计值只在响应成功后推进。重试等待上限为 5.12 秒。活性还要求 IPC 最终返回、事件循环得到调度、端点恢复。永久挂起的调用、旧客户端的增量确认、混合协议和异常数据通道不在证明中。Rust 测试枚举 216 种短确认顺序，前端测试另外覆盖连续失败、重试期间新增输出、绑定前数据、注销计时器。

### 分屏和输入

- 组集合起初为空。建组前去重，并从其他组删除新组成员和对应隔离记录。加入仅接受存在的组和无其他归属的窗格。移除、解散只删成员。隔离和恢复只修改成员的隔离标志。因此各组成员两两不交，隔离集合始终为成员子集。广播目标定义为已启用组的未隔离成员减去来源，未分组或被隔离来源的目标为空。对三窗格和七种指定动作的四步组合枚举 2,401 条轨迹。该枚举不覆盖任意异步交错。
- 写入器按 FIFO 取字节，最多保留 1 MiB 输入。某事件的最后一段被写入成功后才允许调用其完成回调。源端失败会清空队列并暂停。测试覆盖写入失败后的回车、切换会话、快捷命令取消和参数变化。分屏不是分布式事务，已写入源窗格后无法保证其他主机同时成功。
- 粘贴确认和快捷命令只对对应文本、上下文和目标有效。输入法预编辑由系统处理。空闲时才恢复遗失的导航键，绝不从 229 事件合成回车。录入测试使用合成键盘事件，无法证明所有输入法和远程程序行为。
- 密码提示符和 shell 标记属于界面线索。手工在本地 shell 中启动 SSH 时，程序未必提供目标主机身份或可信的空行信号。无法仅凭终端文本保证识别所有敏感输入。普通未标记文本可按用户开启的分屏设置广播。
- 历史快照以当前详情目标标识区分，每次重新打开和切换会使旧快照失效。原始命令历史仍归对应 xterm 管理。摘要取样按字符和行数设限，私钥边界保留额外 16 KiB 级扫描窗口供后续脱敏。摘要仅供阅读，完整输出应使用复制功能。文本脱敏无法识别所有未知格式的秘密。

## 本机性能

macOS arm64，Node 24.18.0，Vitest 4.1.10。使用同一 xterm ESM 和 jsdom，七次采样取中位数，计时不包括用例初始化。变换用例在每个样本内循环至少 10 ms。工作区用例预热 500 条，再测每批 500 条。未连接公网 SSH，未测独显绘制、真实按键到屏幕或网络往返延迟。

|操作|修改前 ms|修改后 ms|解读|
|---|---:|---:|---|
|单行转换，中间 16,384 空格|134.2522|0.05533|约 2,426 倍，输出等长|
|去末尾换行，中间 16,384 个换行|130.4247|0.00156|异常输入的微基准，输出等长|
|单行转换，普通 20 组短命令|0.00144|0.00136|接近测量噪声|
|8,000 字符摘要，20,000 个软换行行段|11.2069|0.04212|约 266 倍。原实现越界返回 1,600,013 字符，修复后取首尾完整行及省略标记，共 39 字符。两者输出不同|
|工作区解析 500 条短命令，详情关闭|23.0331|9.8326|约 2.34 倍，含 xterm 解析和 React 工作区更新|

持续复测可运行以下命令。基线包含审查前未提交的工作区内容，不能单靠检出提交复原全部基线。

```sh
NODAL_TERMINAL_BENCH=1 pnpm --filter @nodalstudio/frontend exec vitest run src/components/terminal/terminal-xterm.test.ts -t 'measures paste transforms|measures a live workspace' --silent=false
cargo test -p nodalstudio-desktop --lib terminal:: -- --test-threads=2
```

本地 SSH 验收使用仓库自带的 [OpenSSH 测试](../Scripts/fixtures/ssh-screenshot/check.py)，临时密钥和测试目录。macOS 上直接通过管道启动 sshd 无法创建审计会话，实测使用一次性本机回环连接为 sshd 提供本机对端地址。远程目录、文件传输、截图与离线清理通过。没有使用用户的 SSH 主机、凭据或 Claude 会话。

## 最终验收与残余风险

- 当前工作区的 24 个前端测试文件通过，344 项通过，4 项按配置跳过。两项终端基准另行运行，两项 Agent 性能基准未运行。原生终端测试 49 项通过，另 3 项 OpenSSH 测试使用真实本机连接单独通过。TypeScript、改动文件 ESLint、终端 CSS 的 Stylelint、改动 Rust 文件的 rustfmt 和 git diff 空白检查通过。
- 在当前工作区重新构建独立的 macOS 调试包 Nodal Studio Terminal Audit 1.9.7。打开本地 zsh 后，⌘⇧P 打开命令面板，向上选择跳到末项，Esc 返回终端输入。粘贴带 ANSI 颜色的单行样例会禁止发送，清除控制字符后文本正确且允许粘贴，撤销后恢复禁止。取消后提示符为空且焦点在终端。样例未执行。
- 仍需真实用户环境验证远程 Claude、实际中文输入法、Windows ConPTY、高延迟网络、图形渲染及长时间负载。归纳论证和有限枚举只覆盖以上明确列出的模型。没有证明整个应用的所有时序，也没有测得整个终端提速 100 倍。
