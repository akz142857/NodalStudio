# Nodal Studio 四模式深度评审与整改记录

2026-12-12 · 基线 `8fac0d5`（1.8.9）· 范围为桌面端 Code、Terminal、Model、Database，以及它们与 Agents 的交接。本文记录同一工作区的修改、可检验的命题和仍然成立的反例。

## 整改复核 · 2026-12-12

第一轮基线为 `8fac0d5`，第一轮成果为 `82973a8`。本次沿用该分支，补做 P1、P2 和结构拆分中的具体修复。以下为当前状态。后文保留初评的失效条件、证明边界和第一轮数字，便于按原始问题复查。

|范围|现在的行为|复查入口|
|---|---|---|
|代码|评论区显示工作树末段和当前短 HEAD，可查看完整路径和提交号。附件携带采集时的路径和版本。跨工作树附件找不到匹配会话时明确拒绝，保留来源内容。|[评论面板](../apps/frontend/src/components/code-view/CodeReviewCommentsPanel.tsx) · [目标解析](../apps/frontend/src/components/agents/agent-handoff.ts)|
|终端|写入失败与积压超限分别提示。新面板必须确认插入，展示本机、目录、会话和命令。无括号粘贴支持时多行只可复制或取消。命令退路不再自行改写剪贴板。|[命令投递](../apps/frontend/src/components/terminal/command-delivery.ts) · [输入测试](../apps/frontend/src/components/terminal/command-delivery.test.ts) · [真实 xterm 组件测试](../apps/frontend/src/components/terminal/terminal-xterm.test.ts)|
|模型|带点名称改用版本化身份，连线、定位、视图和布局一致。无法唯一归属的子变更显示数量。拟合使用实际工具栏和导出按钮位置，减少动态效果时关闭导航动画。|[身份与迁移测试](../apps/frontend/src/graph/table-identity.test.ts) · [拟合测试](../apps/frontend/src/components/canvas-fit.test.ts) · [整改后截图](evidence/four-mode-2026-12-12/after-model.png)|
|数据库|局部提示区分全局、父服务器、缺失父级和当前连接，保留环境标记。执行前重验权限，写入中重新锁定时提示核实结果。写 SQL 操作号贯穿确认、执行、取消和审计。审计失败独立通知，不自动重试业务写入。|[确认测试](../apps/frontend/src/components/query/QueryPage.write-review.test.tsx) · [锁来源测试](../apps/frontend/src/components/TableDataPreview.edit.test.tsx) · [整改后截图](evidence/four-mode-2026-12-12/after-preview.png)|
|Agent|交接按序号显示排队、草稿、上下文已加入、请求执行或拒绝。发送、排队和中断前复核目标、来源、正文、引用、附件、变更路径和结构上下文，支持删附件、移除选表、排除整类上下文和返回编辑。|[确认框](../apps/frontend/src/components/agents/HandoffReview.tsx) · [容量与目标测试](../apps/frontend/src/components/agents/agent-handoff.test.ts) · [跨模式测试](../apps/frontend/src/components/agents/AgentsWorkspace.test.tsx)|
|壳层|模型和数据库在逻辑宽度不超过 930 时默认收起右栏，手动展开为覆盖面板，宽屏偏好独立。模型和终端标签菜单共用缩放、碰撞、子菜单对齐和焦点归还。高对比或减少透明度时增加实底和焦点轮廓。|[布局状态](../apps/frontend/src/components/use-compact-inspector.ts) · [菜单定位](../apps/frontend/src/components/popup-layout.ts) · [样式](../apps/frontend/src/styles/late-overrides.css)|

### 修复后可验证的性质

**T2 · 有界接纳。** 记 P 为队列中尚未取出的字节，F 为已取出但等待 IPC 完成的字节，B = 1,048,576。初始 P = F = 0。接纳长度为 n 的输入事件的必要条件为 `n ≤ B − P − F` 且待处理条目少于 4,096。取走批次 k 时 `(P,F) → (P−k,k)`，仅单个消费者且取前 F = 0。完成时 F 清零，失败还清空 P 并暂停。故按转移归纳 `0 ≤ P + F ≤ B`，超限事件贡献零字节，恢复前的回车同样被拒绝。上界只计写入器中的有效负载，未覆盖 xterm、编码临时内存、系统缓冲或拆成多个事件的粘贴。已提交部分不能撤回。

**T3 · 不把启动时间当作授权。** 已存在的本地空闲提示符沿用原先的严格复用条件。新建面板等待启动后先展示内容，插入时重读活动面板、会话、目录和编辑序号。任一失配、输入暂停、已有输入、运行命令或 SSH 都无法沿确认路径插入。跨面板切换和输入使待处理操作失效。底层还拒绝备用屏幕和无保护的多行。外部程序可伪造提示符或改变按键解释，仍不能从标记推导出进程身份或零副作用。

**M2 · 编码单射和迁移边界。** 设两元组为 (s,t)。两个分量均无点时沿用 `s.t`，恰含一个点，可唯一拆回。其余使用 `v2_` 加 JSON 二元组的 URI 编码，再将原样的点替换为 `%2E`。原始百分号已编码为 `%25`，解码后可还原 JSON。新分支不含点，和所有旧拼接键的值域分离。因此任意两组不同名称不会生成同一节点 ID。迁移在筛选之前按全部已知候选计数，仅一个拥有者时才接受旧坐标，优先读取新键。保存保留有效旧点号坐标，冲突时重新布局。若历史库缺失另一拥有者，无法用现存数据推断旧记录真正属于谁。老版本只能读回保留的旧坐标，无法理解后来对 v2 节点的移动。

**D2 · 写入的授权时点。** 令 g 为进程内全局锁版本，p 为来源配置，e 为父子合成策略。[许可](../apps/desktop/src-tauri/src/write_guard.rs)记录 g 和 e，调用方保存 p。设置全局锁和检测到超时会推进 g。准备连接或文件访问后，重新读取来源、父级、组织策略及全局锁，分派要求 `¬locked ∧ ¬forced ∧ g′=g ∧ p′=p ∧ e′=e`。在版本不回绕且最后一次观察后策略保持稳定的假设下，重新锁定再解锁也不能使旧许可复活。测试直接推进截止时间并更改父级环境、目标库或组织策略。检查点覆盖网络 SQL、表编辑、结构和对象 DDL、MySQL 事件、建库及 SQLite 文件写入口。多次读取不构成跨存储原子快照，父策略改变又恢复可能不可辨识。分派后远端提交可能仍然成功。

**D2 · 操作身份和审计。** 写 SQL 在生成确认框时分配 UUID，界面显示短号，完整值用于后端登记、取消、审计摘要和审计失败通知。审计行另有独立主键。旧反例为执行结束先删除登记 → DDL 刷新期间同号新任务注册 → 旧任务退出再次删除该号。现改为 `空闲 → 已登记 → 收尾 → 空闲`，驱动返回后转收尾，拒绝取消与复用，仅拥有任务释放登记。准备失败可从已登记直接退出。审计落盘失败只广播编号，界面提醒核实实际结果，未把 SQL、连接凭据或原始错误放入该事件。通知依赖可用的主窗口和内存通道，退出、监听未就绪或消费者滞后时仍可能遗漏。

**A1–A4 · 交接、复核和恢复。** 在同一进程内，入队时同步分配递增编号，长度小于 16 才追加。只有匹配队首的确认才能移除一个元素，重置不复用编号。由归纳可得队长至多 16，旧确认不会弹出新队首，第 17 次请求得到拒绝。按 ID 合并的不同附件超过 8 个时整批拒绝。若发送失败时用户已加入新附件，恢复保留两组 ID，同 ID 以新编辑为准，超限时禁止再次发送，直到用户删减。回执中的请求执行仅表示发起调用，实际结果以会话为准。排队及回执不跨进程持久化。

表交接记录来源、快照和指纹。发送前发现快照变更需重新查看或排除结构。队列投递还会重取授权、快照和表集合，静态上下文变更就暂停。确认框列出解析后的表名，运行记录附加快照指纹、表数量、有可用摘要算法时的排序清单摘要及动态查询范围，避免额外长期复制完整表名清单。摘要只支持核对候选集合，无法反推原文。移除结构不会自动删去正文中的表名或 SQL，用户可返回草稿编辑。预览覆盖用户交接内容，运行时角色提示、任务说明、工具调用和外部模型处理仍有独立边界，不能承诺自动脱敏。

### 可执行的小状态模型

运行 `python3 docs/evidence/four-mode-2026-12-12/check_protocols.py`。该[状态枚举脚本](evidence/four-mode-2026-12-12/check_protocols.py)从初始状态按广度优先搜索，同一状态只展开一次，旧规则必须出现违反断言的轨迹，新规则须遍历至没有新状态。模型对真实容量进行了缩小，独立于应用实现。生产代码对应的边界由上表的测试直接覆盖。

|模型和假设|旧规则的最短反例|新规则遍历的状态数|
|---|---|---:|
|A3，容量 2，最多 5 次请求，可重置与重复确认|连续投递 1、2、3，未确认的 1 被挤出|31|
|T2，容量 4 字节，批次最多 2 字节|一次接纳 5 字节|24|
|D2，两个源请求复用同一个编号|A 完成驱动调用，B 登记，A 再次清理编号|4|
|D2，单个有效许可，版本不回绕|重新锁定、解锁、用旧许可分派|3|

### 第二轮验证记录

- 最终前端全量测试 243 个文件，242 通过、1 跳过。2,035 项通过、0 失败、3 跳过，耗时 231.22 秒。跳过的性能基准已单独执行。
- 真实 React 组件搭配隔离的模拟桌面适配器。在 1140×760、中文深色、125% 缩放下走完代码 → 终端 → 模型 → 数据库 → 终端。五项导航文字均未超出按钮，模型及数据库的右侧覆盖面板可展开和关闭，宽度分别为 350 和 400 屏幕像素。三表样例中自动与手动拟合后，最下方卡片与工具栏均相隔 17.25 像素。英文浅色下生成 SQL 执行次数为 0，明确预览触发一次只读查询。开发服务器热更新连接受本地浏览器限制，页面通过 HTTP 加载。
- 桌面库 546 通过、0 失败、19 忽略，包含本机 PTY、读写登记隔离、过期解锁、策略变更和审计存储关闭。未连接生产数据库、外部 Agent 或真实 SSH。未在原生 macOS 和 Windows WebView、真实输入法、读屏及全套对比度设置上逐项复测。
- 差分复测覆盖 8 项操作的全部子集，有无 before 快照共 512 组，另测无变更与失配快照，以及 1,000 组确定性混合路径。无歧义样例先验证新增计数为 0、旧键别名为空，再比较所有原有字段，投影与基线一致。含点名称及歧义输入按新规则独立测试。
- 验证过程中纠正了将加表操作误用作子变更的测试数据，为发送确认测试补上了可执行的项目工作树。曾在运行中修改模块，旧进程中新增的操作编号断言失败。独立重载确认框后，写入评审 10 项均通过。
- TypeScript、ESLint、Stylelint、Rust 格式、Clippy 严格警告与生产构建均通过。主入口约 1,886 kB，gzip 后约 559 kB。仍有超过 500 kB 的分块和 IIFE 导出名称提示。未调整告警阈值。第二轮应用目录改动含新测试，约新增 1,390 行、删除 351 行。没有用删行数替代回归验收。

### 整改后同机复测

沿用第四节的输入、预热和采样规则，在全量回归结束后顺序执行两轮。每格为基线和当前版本的中位数，单位为毫秒。倍率按各轮中位数相除。[本次 120 个样本](performance/four-mode-2026-12-12-recheck.json)与第一轮记录分别保存。

|对象|配对一 ms|配对二 ms|两轮倍率|
|---|---:|---:|---:|
|50 个同名标签|0.163 → 0.037|0.187 → 0.054|4.41× / 3.46×|
|1,500 个同名标签|95.625 → 0.802|95.194 → 1.309|119.23× / 72.72×|
|100 表比较|0.605 → 0.265|0.642 → 0.442|2.28× / 1.45×|
|100 表构图|0.866 → 0.516|0.874 → 0.998|1.68× / 0.88×|
|5,000 表比较|975.933 → 9.929|963.713 → 12.903|98.29× / 74.69×|
|5,000 表构图|620.146 → 24.793|616.452 → 29.237|25.01× / 21.08×|

1,500 个同名标签在一组中超过 100 倍，另一组约 73 倍。5,000 表比较约 75–98 倍。100 表构图的第二组耗时增加 0.124 ms，小规模用例存在波动。没有稳定达到全局 100 倍的证据，仍需用实际工作负载评估。

### 交替复测与对照组

**高倍率集中在大量同名文件或海量变更同时出现时。** [标签栏](../apps/frontend/src/components/code-view/CodeTabBar.tsx)按打开的标签计算名称，仓库里有 1,500 个文件并不会自动触发这个压力场景。模型压力样例为每张表 5 列全部变更，无旧快照。旧实现针对每张表筛选全部操作，5,000 × 25,000 即 1.25 亿次候选判断。新实现先索引归属。[画布](../apps/frontend/src/components/SchemaCanvas.tsx)的构图已含比较步骤，两个倍率不能相乘，且不含 ELK 布局、React 绘制、IPC 或数据库请求。5,000 表无变更或只有 50 项变更时，构图差距很小。

同一进程加载基线和本次实现，先对返回内容做深比较。对新增的图诊断字段先断言歧义数为零、旧键别名为空，再比较原有字段。预热两对后交替改变先后顺序，实测十对，各版取每次调用耗时中位数。小输入每样本批量调用以降低计时噪声。保留[完整采样顺序和数据](performance/four-mode-2026-12-12-alternating.json)及[复测脚本](evidence/four-mode-2026-12-12/verify.test.ts.txt)。

|合成输入|基线 ms|本次 ms|倍率|
|---|---:|---:|---:|
|1,500 个标签，全部同名|101.2975|0.7972|127.07×|
|30 个标签，10 种文件名|0.0156|0.0109|1.43×|
|1,500 个标签，文件名各异|0.4319|0.4280|1.01×|
|比较 5,000 表，25,000 项变更|778.3190|10.2001|76.30×|
|构图 5,000 表，25,000 项变更|628.1116|24.4389|25.70×|
|比较 100 表，500 项变更|0.3883|0.1467|2.65×|
|构图 100 表，500 项变更|0.5329|0.3415|1.56×|
|构图 5,000 表，无变更集|12.8083|12.4730|1.03×|
|比较 5,000 表，50 项变更，有旧快照|38.3019|36.7830|1.04×|
|构图 5,000 表，50 项变更，有旧快照|54.7802|54.0038|1.01×|
|构图 500 表，10 项变更，有旧快照和 499 个外键|6.4854|6.4599|1.00×|

在第五节复现命令创建的临时基线目录上执行一次。

```sh
cp -R apps/frontend/src "$baseline/apps/frontend/revised"
cp docs/evidence/four-mode-2026-12-12/verify.test.ts.txt "$baseline/apps/frontend/src/benchmarks/verify.test.ts"
(cd "$baseline/apps/frontend" && ./node_modules/.bin/vitest run src/benchmarks/verify.test.ts)
```

## 一、初评时的产品判断与整改次序

我把 Nodal Studio 定位为本地优先的开发与数据工作台。用户应当能从某个工作树的一处修改出发，查清涉及哪些表，预览真实数据，交给 Agent 分析，再带着可审核的 SQL 或命令返回原任务。每次交接都要能回答三个问题——对象属于哪个项目或库，操作会产生什么副作用，未完成的工作如何找回。

最危险的故障是操作看似成功，却落在错误的对象上。其次是丢失输入、会话或拒绝响应。以这两个判断排序，本轮先改权限、身份和事件边界，再改随数据量放大的算法。没有执行按行数减半的重写，也没有修改用户数据库、Git 索引格式、历史布局格式或发布配置。

|级别|触发条件和影响|处置与证据|
|---|---|---|
|P0|子库引用的服务器无法加载，原先可能按无父级解释，生产确认或只读策略缺失|[写保护](../apps/desktop/src-tauri/src/write_guard.rs)拒绝缺失父级，[写 SQL](../apps/desktop/src-tauri/src/commands/query.rs)重新加载后再验锁，[前端](../apps/frontend/src/platform/database-server.ts)显示较严格策略。见 D1–D2|
|P0|PTY 因高水位准备睡眠时恰好关闭，最后一次唤醒丢失|[关闭路径](../apps/desktop/src-tauri/src/terminal/session.rs)和等待使用同一互斥量。见 T1|
|P0|已有提示符里输入了一半，或新终端启动后用户先输入，外部命令可能拼到用户文本后|[面板](../apps/frontend/src/components/terminal/TerminalPane.tsx)记录编辑状态，[工作区](../apps/frontend/src/components/terminal/TerminalWorkspace.tsx)延迟投递时复核目标。见 T3|
|P0|模型中的订单表请求排队时换库，另一个库恰好有同名表|[发起端](../apps/frontend/src/App.tsx)携带来源和快照，[接收端](../apps/frontend/src/components/agents/AgentsWorkspace.tsx)发现失配时提示并消费请求，不挂载。见 A1|
|P0|输入法候选键触发切页或删关系，结果行吞掉按钮的 Enter|[代码](../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx)、[画布](../apps/frontend/src/components/SchemaCanvas.tsx)、[分段控件](../apps/frontend/src/components/Segmented.tsx)、[结果行](../apps/frontend/src/components/query/QueryResultGrid.tsx)等补齐事件边界。见 U1|
|P1|表卡片两个菜单都只生成 SQL，缩略卡还把未改的字段计为变化|[表卡片](../apps/frontend/src/components/TableNode.tsx)拆开两条路径，按有效状态计数。见 M3|
|P1|同名文件和大变更集使切页、比较迟滞，结果第一页处理了全部页的 JSON|[标签](../apps/frontend/src/components/code-view/code-review-tabs.ts)、[变更归属](../apps/frontend/src/graph/model-table-changes.ts)、[结果网格](../apps/frontend/src/components/query/QueryResultGrid.tsx)分别按路径段、表、当前页组织工作。见性能表|
|P1|跨模式追加上下文会覆盖未发送的草稿，顶部回退分支在延迟执行时读共享计数器|目标草稿追加，普通交接取消跨键复制，回退复用统一入队。附件、任务及显式替换另有规则。见 A2–A3|
|P1 第二轮已处理|带点标识符的画布身份、Agent 队列溢出、终端积压、敏感内容交接仍有反例|见 M2、A3、T2、A4，涉及持久化兼容或新的产品交互|
|P2 第二轮已处理|多套菜单的焦点恢复、透明度与动态效果回退，窄屏多栏和高缩放下的可达性|见第二节，未完成原生全矩阵验收|

## 二、初评时的界面和使用路径

### 壳层与信息结构

[App](../apps/frontend/src/App.tsx) 管理五个入口，默认依次为代码、Agents、终端、模型、数据库。结构变更属于模型流程。四模式的工作对象分别是仓库与路径、会话与面板、快照与对象、连接与查询标签。建议在交接前后始终露出这四种身份，尤其在同名库、同名分支或带多个分屏时。一个模式的可见性不能用作后台任务存活的判据。

|模式|当前任务路径与保留规则|人机交互判断及下一步|
|---|---|---|
|代码|项目或临时草稿 → 快速打开 → 预览、固定、分组 → 评审与暂存 → 交接评论。切换模式时保留工作区，键盘监听需服从可见性|同名文件优先显示最短可分辨目录，重复规范路径仍要靠完整路径和工作树识别。切换工作树时应持续展示评论依据的版本|
|终端|本机或 SSH → 标签与分屏 → 命令、选区或历史输出 → Agent。离开时保留 PTY，后台注意标记与当前焦点分开|关闭标签涉及真实进程。建议在投递前显示目标目录和主机，无 shell 集成时提供用户确认的插入操作，失败提供主动复制|
|模型|对象树 → 画布 → 表卡片、关系和检查器 → 预览、SQL 草稿或上下文。临时工作区覆盖画布时暂停后台定位|缩略态先表达变化和关系，全量细节按缩放与选择展开。历史、已删除和当前对象需有不同的操作能力。歧义变更宜展示未归属数量|
|数据库|对象树 → 表数据或 SQL 标签 → 执行、结果与行检查 → 写入确认。按来源保存标签与查询状态|保留预览标签和固定标签的差异。写入时应持续展示库、环境、SQL 与预计影响，断连或换源后旧确认失效。长结果的滚动与选择应局限于当前网格|

**布局。** [共享尺寸](../apps/frontend/src/design-system/workspace-layout.ts)采用 322 逻辑像素左侧基准，活动栏 40，详情 282。读取持久化宽度时检查有限值、取整和限幅，写入失败仍保持内存状态。[SidebarRail](../apps/frontend/src/components/SidebarRail.tsx)支持键盘每次调整 16 像素。右侧代码预览、模型检查器与 Agent 上下文承担不同密度的任务，可有独立宽度。分隔线保留 [壳层样式](../apps/frontend/src/styles/app-shell.css) 的 1px 视觉线，拖动热区单独处理。优先在窄屏折叠次要检查器，保留当前对象和返回入口。

**键盘。** [快捷键定义](../apps/frontend/src/components/command-shortcuts.ts)中顶层为 Mod+1–5，允许调整入口顺序。内层数字切换在 Apple 键盘为 ⌘⌥1–9，其他平台为 Alt+1–9，另有 ⌘⇧[ 和 ⌘⇧]。代码使用 Ctrl+Tab / Ctrl+Shift+Tab。终端新建在 Apple 上用 ⌘T，其他平台用 Ctrl+Shift+T，数据库支持 Mod+N / Mod+T。不要将终端的 Ctrl 字符统一截获到壳层。组合输入、AltGraph、模态框和编辑器必须先得到本地处理机会。

**菜单、图标与复用。** 模型对象与终端标签仍有独立菜单实现，已在 [SchemaObjectMenu](../apps/frontend/src/components/SchemaObjectMenu.tsx) 和 [TerminalTabMenu](../apps/frontend/src/components/terminal/TerminalTabMenu.tsx) 对齐组合输入判断。保留代码编辑器和终端右键选区语义。代码树、标签及快速打开应继续使用 [CodeFileIcon](../apps/frontend/src/components/code-view/CodeFileIcon.tsx)，数据库对象和 SSH 主机应保留类型信息。建议只抽出定位、碰撞检测、焦点归还、分隔线和菜单项材质，动作及选区由业务控件拥有。工作区之间复用 PTY 控制器与输入通道，避免在 Agent 或代码内另建一套简化终端。

<details>
<summary>菜单静态盘点，按组件文件列出 role="menu" 或 onContextMenu= 命中项</summary>

- [ConnectionManager.tsx](../apps/frontend/src/components/ConnectionManager.tsx)
- [ConnectionPanel.tsx](../apps/frontend/src/components/ConnectionPanel.tsx)
- [DataSourcePicker.tsx](../apps/frontend/src/components/DataSourcePicker.tsx)
- [GlobalNote.tsx](../apps/frontend/src/components/GlobalNote.tsx)
- [GlobalSearch.tsx](../apps/frontend/src/components/GlobalSearch.tsx)
- [SchemaObjectMenu.tsx](../apps/frontend/src/components/SchemaObjectMenu.tsx)
- [SchemaTree.tsx](../apps/frontend/src/components/SchemaTree.tsx)
- [Segmented.tsx](../apps/frontend/src/components/Segmented.tsx)
- [SqliteTableWorkspace.tsx](../apps/frontend/src/components/SqliteTableWorkspace.tsx)
- [StructureTools.tsx](../apps/frontend/src/components/StructureTools.tsx)
- [TopbarModeStash.tsx](../apps/frontend/src/components/TopbarModeStash.tsx)
- [agents/AgentMessageQueue.tsx](../apps/frontend/src/components/agents/AgentMessageQueue.tsx)
- [agents/AgentsWorkspace.tsx](../apps/frontend/src/components/agents/AgentsWorkspace.tsx)
- [agents/ConversationList.tsx](../apps/frontend/src/components/agents/ConversationList.tsx)
- [code-view/CodeChangesNavigation.tsx](../apps/frontend/src/components/code-view/CodeChangesNavigation.tsx)
- [code-view/CodeDirectoryTree.tsx](../apps/frontend/src/components/code-view/CodeDirectoryTree.tsx)
- [code-view/CodeProjectsPanel.tsx](../apps/frontend/src/components/code-view/CodeProjectsPanel.tsx)
- [code-view/CodeQuickOpen.tsx](../apps/frontend/src/components/code-view/CodeQuickOpen.tsx)
- [code-view/CodeReviewReader.tsx](../apps/frontend/src/components/code-view/CodeReviewReader.tsx)
- [code-view/CodeReviewWorkspace.tsx](../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx)
- [code-view/CodeTabBar.tsx](../apps/frontend/src/components/code-view/CodeTabBar.tsx)
- [code-view/github/CodeTasksPanel.tsx](../apps/frontend/src/components/code-view/github/CodeTasksPanel.tsx)
- [database/DatabaseTabBar.tsx](../apps/frontend/src/components/database/DatabaseTabBar.tsx)
- [query/QueryResultGrid.tsx](../apps/frontend/src/components/query/QueryResultGrid.tsx)
- [query/QueryRunControls.tsx](../apps/frontend/src/components/query/QueryRunControls.tsx)
- [query/SqlEditor.tsx](../apps/frontend/src/components/query/SqlEditor.tsx)
- [terminal/TerminalRemoteFiles.tsx](../apps/frontend/src/components/terminal/TerminalRemoteFiles.tsx)
- [terminal/TerminalTabBar.tsx](../apps/frontend/src/components/terminal/TerminalTabBar.tsx)
- [terminal/TerminalTabMenu.tsx](../apps/frontend/src/components/terminal/TerminalTabMenu.tsx)
- [terminal/ops/OpsActivityRail.tsx](../apps/frontend/src/components/terminal/ops/OpsActivityRail.tsx)
- [terminal/ops/OpsSshSidebar.tsx](../apps/frontend/src/components/terminal/ops/OpsSshSidebar.tsx)

共 31 个文件。命中包含触发器和原生菜单拦截。静态盘点不能证明每个浮层的毛玻璃、强调色悬停、分隔线、键盘回焦和国际化在每个平台均一致。

</details>

## 三、第一轮不变量、证明与反例

下面把“安全”拆成可证伪的命题。**推导**依据实现和列出的前提，**穷举**只覆盖明确给出的有限域，**反例**给出输入或事件序列，**观察**来自执行。手工证明没有经过定理证明器校验，也不覆盖全部 OS 调度、插件、Shell、驱动和外部服务。带有“旧版”的反例说明修复动机，其余反例仍须处理。

### U1 · 一个按键只能由合适的控件处理

令 `C(e)` 为 [isKeyboardComposing](../apps/frontend/src/components/keyboard-composition.ts) 的返回值，包含浏览器组合标记、229、已注册的编辑器或活动候选层。对于本轮修改的导航、删除和菜单处理分支，`C(e) ⇒ 本分支无动作`。证明是逐入口检查，守卫在改变状态或阻止默认动作之前返回。结果行还要求 `target === currentTarget`。旧版反例为 JSON 按钮获得焦点后按 Enter，事件冒泡至行导航，默认激活被阻止。现在由按钮处理。

此性质限于上述处理器。终端 [输入层](../apps/frontend/src/components/terminal/terminal-input.ts) 对 WebKit 的 229 另有兼容处理，不能将所有 229 都当作已提交字符吞掉。合成事件不能替代原生中文输入法的候选、切换输入源和按键重复实测。回归见 [分段键盘](../apps/frontend/src/components/Segmented.test.tsx)、[菜单](../apps/frontend/src/components/SchemaObjectMenu.test.tsx)、[关系操作](../apps/frontend/src/components/SchemaCanvas.relationships.test.tsx)、[代码](../apps/frontend/src/components/code-view/CodeReviewWorkspace.test.tsx) 和 [网格](../apps/frontend/src/components/query/QueryResultGrid.test.tsx)。

### C1 · 标签顺序与组成员保持

设打开路径序列为 O，固定序列为 P，两者各自无重复，分组为路径到单个有效组的偏函数。布局输出应是 O 的排列，前缀为 P 中仍打开的项，同组连续且组内按 O 排序。对 [buildTabBarLayout](../apps/frontend/src/components/code-view/code-review-tabs.ts) 扫描前 k 项归纳。固定项已被单独收集，跳过。普通项只追加一次。分组项首次出现创建唯一段，之后只向该段追加。三类互斥且覆盖每一步，因此结论对整个序列成立。折叠影响可见性，逻辑次序仍保留成员。

旧版反例为名叫 `__proto__` 的合法文件加入组，在普通对象上赋字符串可能不建立自有属性，`constructor` 还可读到继承值。改用无原型字典并保持复制路径一致。[测试](../apps/frontend/src/components/code-view/code-review-tabs.test.tsx)遍历三标签各取普通、固定、A 组、B 组的 4³ 种状态，另测特殊文件名、拖动和固定。未证明外部损坏的持久化状态满足无重复前提。

### C2 · 最短可分辨目录

规范化分隔符并去掉空段，对同一 basename 组按父目录从近到远建树。节点 v 表示一个有序目录后缀，计数 `n(v)` 等于具有该后缀的路径数。空树成立，每次插入恰使所经各节点加一，不影响其他节点，归纳成立。查询遇到的首个 `n(v)=1` 即最短唯一后缀，更短节点计数均大于一。若走到根目录仍不唯一，返回完整父目录，无父目录则只给 basename。

“每个显示标签都唯一”有反例，`q/a/x` 与 `q\\a\\x` 规范化后相同，即使键不同也无唯一后缀。业务定位必须继续用独立键。[测试](../apps/frontend/src/components/code-view/code-review-tabs.test.tsx)对 7 个输入的 127 个非空子集用直接定义作为独立判据。设总路径字符数为 S，在平均常数哈希访问下，建树与查询按段各走至多一次，字符串处理与最终输出为 O(S)，短期内需为不同后缀分配节点。

### C3 · 文件和索引的发布边界

[文件读取](../apps/desktop/src-tauri/src/code_view/files.rs)检查目录组件并提供不跟随符号链接的普通文件读取路径。[索引](../apps/desktop/src-tauri/src/code_view/review_index.rs)在真实索引锁下使用临时副本和期望版本。定义保护投影 G 为 gitlink 以及批量暂存时带 skip-worktree 的条目序列，元素含路径、对象、模式和标志。由 `change_all` 返回成功之前显式校验 `G(after)=G(before)` 可得保护性质。比如目录替换为同名文件使子条目消失，比较失败，不能沿成功路径发布。该证明只覆盖这个发布协议，不能推导外部程序不会改工作树，也不保证预览内容与后续磁盘内容永远相同。

### T1 · PTY 输出有界与关闭可达

对 [FlowControl](../apps/desktop/src-tauri/src/terminal/session.rs) 假设单读线程，单次读取不超过 C=16,384 字节，高水位 H=262,144，低水位 L=65,536。设 U 为未确认计数，初始 0。允许读时 U≤H−1，记录前其他线程只能通过 ACK 使 U 减小，记账后 U≤H−1+C=278,527。ACK 饱和减法给出 U≥0。按事件归纳得到计数界。真实在途数据量还需要 ACK 诚实且不重复，这个界不含内核、xterm 历史与渲染队列。

旧版反例为读线程持锁读到 U≥H 且未关闭，关闭线程写 closed 并广播，读线程随后才开始等待，再无 ACK。新版关闭先取得同一把锁。若关闭先完成，等待谓词为假。若读线程先检查，条件变量原子释放锁并进入等待后关闭方才能广播。循环复核谓词可处理虚假唤醒。因此在公平调度下，关闭不会因丢失这次通知永久卡在该条件变量。系统调用本身的阻塞不在结论内。[回归](../apps/desktop/src-tauri/src/terminal/mod.rs)检查满水位、无 ACK 关闭、重复等待与超额 ACK。

### T2 · 输入有序不等于积压有界

[输入写入器](../apps/frontend/src/components/terminal/terminal-input.ts)只有一个 flush 消费者，从队首按偏移取字节，按序等待 send。若所有发送成功且会话存活，已发送串总是入队串的前缀。单次最多 32 KiB。失败可能发生在部分写入之后，因此暂停并清掉后续输入，避免自动重放回车。**反例**为第一个 send 永不返回，此后持续输入，pendingBytes 仍可增长。建议设总积压阈值，在接纳整次粘贴前提示，允许取消或恢复，避免静默截断 UTF-8 或命令。

### T3 · 提示符与投递意图

旧版反例为收到 OSC 133 A → 用户键入半行 → Agent 要求粘贴。提示符状态仍为真。新增编辑标志后，观察到编辑至下一次提示符或会话初始化前，`edited ⇒ pasteCommand=false`。现有面板复用还要求本地、目录符合请求、正常缓冲区、运行中、已识别提示符且无待处理粘贴。新建面板的延迟回调重读活动面板及输入状态，切走或出现输入则取消。不会主动追加 Enter，多行要求 bracketed paste。见 [xterm 测试](../apps/frontend/src/components/terminal/terminal-xterm.test.ts) 和 [工作区测试](../apps/frontend/src/components/terminal/TerminalWorkspace.test.tsx)。

**反例**为新会话启动脚本进入交互程序，或程序自行输出提示符标记。单行文本没有附加回车，接收程序仍可逐键产生副作用。提示符只是一条信号。[终端剪贴板](../apps/frontend/src/components/terminal/terminal-clipboard.ts)区分主动复制、指针选区与 OSC 52，后者需焦点及允许写入。现有命令重试用尽后仍可能写系统剪贴板，这次修正了复制失败时的成功反馈，尚未改为显式复制。

### M1 · 比较数据只属于指定快照

[比较投影](../apps/frontend/src/graph/schema-comparison.ts)先验证 `changes.afterSnapshotId = after.id`，否则只映射当前表。仅在 `before.id = changes.beforeSnapshotId` 时接收基线。设每个快照的表键唯一，输出顺序为 after 的全部表，再按原序追加 before 独有表。Map 保持插入顺序，追加前排除已存在键，故每键一次。旧表仅作历史展示。[选择投影](../apps/frontend/src/graph/table-selection.ts)排除 deleted，并将每个候选映射回当前快照的规范键再去重，故结果是当前表集合的子集。缺少 SQLite 虚表模块时不从缺失列推导字段被删除。

### M2 · 表身份与歧义

对字符串二元组，`JSON.stringify([schema,name])` 可由 JSON 解析还原，因此映射为单射。[变更索引](../apps/frontend/src/graph/model-table-changes.ts)按二元组归属表级操作，子对象的旧格式只有拼接串。初始化时每个拼接串的状态按出现次数从缺失变为唯一键，再变为歧义，歧义态不再恢复。逐条扫描只将唯一可解的操作追加到对应表，保持原顺序。标注与业务域只在首次出现时写入，维持原 find 的优先级。[回归用例](../apps/frontend/src/graph/schema-comparison.test.ts)覆盖两者。

**反例**为 `("public","a.b")` 和 `("public.a","b")` 都生成 `public.a.b`。本次拒绝把不明确的子变更同时算给两张表。若候选集合本身不完整，无法恢复原始归属。[画布](../apps/frontend/src/graph/schema-graph.ts)的 tableNodeId、连线和历史布局仍依赖拼接键。建议引入带版本的结构化键，旧键仅在可唯一解析时迁移，冲突时保留原记录并重新布局。直接全局替换会丢失用户已有布局。

### M3 · 预览、生成与变更数

缩略态统计 `|{c ∈ columns : status(c) 有值}|`，原来对状态字典取键数，包含未变字段。[样例](../apps/frontend/src/components/TableNode.test.tsx)中 6 个条目只应显示 5 项变化。当前可查询的桌面快照中，“预览行”打开表数据标签，“在查询中打开”只准备 SQL。画布不给历史或已删除表注入实时预览入口。两种菜单的回调分别断言一次，并用浏览器观察请求，详见第五节。

### D1 · 环境和锁只能取更严格的组合

定义环境全序 `∅ < development < staging < production`，锁为布尔值。对子配置 c 和匹配父配置 p，策略为

```text
E(c,p) = max(Ec, Ep)
L(c,p) = Lc ∨ Lp
```

max 和 ∨ 分别是两个序上的最小上界，故合成策略同时支配父子策略。各坐标单调、交换、结合且幂等。独立连接以最低环境和未锁作为单位元。已声明父级却找不到它时，单位元假设不成立，前端置锁，后端解析失败。[前端用例](../apps/frontend/src/platform/database-server.test.ts)和 [Rust 用例](../apps/desktop/src-tauri/src/write_guard.rs)分别穷举 4×4×2×2=64 组，对照独立的等级序与锁真值，另测缺失父级。

旧版反例有二。父生产、子开发时，前端优先显示子级，后端按生产处理。子未锁、父本应锁定但记录缺失时，查询得到空值可能丢失父级限制。现在缺失父级的连接需从服务器重新打开后才能走受保护写路径。这个结论针对单层父子结构，不包含循环或多层非法配置。

### D2 · 写入意图、目标和时间

[确认 UI](../apps/frontend/src/components/query/QueryPage.tsx)用以下必要条件保留确认，任一失效即清理。

```text
activeConfirm ⇒ ¬readOnlyLock ∧ targetKey = savedTarget
                ∧ draft = savedDraft ∧ snapshotId = savedSnapshot
```

[网络写入口](../apps/desktop/src-tauri/src/commands/query.rs)按来源取得写许可，检查全局锁和含来源、类型、主机、端口、库、用户名及更新时间的指纹，要求具体数据库，复核继承锁，重新分类 SQL 和检查事务边界。确认风险必须不低于最高风险，分类要求目标确认时输入须匹配数据库名。任一检查失败均提前返回，不能通过此入口到达批执行。表格写入与 SQLite 另见 [网络表编辑](../apps/desktop/src-tauri/src/network_table_edit.rs)、[SQLite](../apps/desktop/src-tauri/src/sqlite_source.rs)，不能把网络 SQL 的证明直接外推。

**反例**为通过检查后，连接准备期间全局锁到期或父策略改变。写入许可并非与远程提交原子绑定，不能证明提交瞬间策略仍有效。建议先定义锁是否应撤销已受理写入，再考虑策略版本、执行前复核和运行中提示。另一个反例是业务写成功后本地审计存储关闭，[record_write_audit](../apps/desktop/src-tauri/src/write_guard.rs)忽略保存错误。审计目前尽力写入。应提示持久化失败，避免用户把重试审计误当成重跑 SQL。

### D3 · 只读查询与显示成本

[方言守卫](../crates/query-engine/src/guard.rs)限制单条只读查询或允许的诊断语句。[PostgreSQL](../crates/query-engine/src/postgres.rs) 和 [MySQL](../crates/query-engine/src/mysql.rs) 再使用只读事务。[限制定义](../crates/query-engine/src/lib.rs)默认 100 行、30 秒，上限 5,000 行、120 秒、单格 256 KiB、结果 25 MiB。不要据此推导所有自定义函数无外部副作用，或数据库扫描量受返回行数限制。

[表预览](../apps/frontend/src/components/query/table-query.ts)中来源 s 的第 i+1 个请求以第 i 个完成或失败后的 Promise 为前驱，启动前复查中止，清理时只删除仍指向自己的尾指针。按入队顺序归纳，同一模块内同源最多一个执行中的预览。前一个永不 settle 时后继也无法推进，取消不等于已结束。[工作台](../apps/frontend/src/components/database/database-workbench-store.ts)的标签与 [SQL 会话](../apps/frontend/src/components/query/query-state.ts)仍须按来源区分。

[网格](../apps/frontend/src/components/query/QueryResultGrid.tsx)的页长 P=200，第 p 页第 i 行的绝对下标为 pP+i。JSON 判断和这一页使用相同切片，选择、检查和复制保留绝对下标。对矩形 R×C 的结果，首页 JSON 探测次数从 RC 降至 min(P,R)C。5,000 行时少 96%，不代表查询或整体渲染快 25 倍。翻页会重新计算。通过第 201 行的访问探针验证首页未提前检查它。选择集合每次选择变化构建一次，按行查找，单格显示文字在标题和正文共享。

### A1 · 表上下文的来源一致性

定义请求 `r=(id, sourceId, snapshotId, tableIds)`，当前工作区为 w。[接收端](../apps/frontend/src/components/agents/AgentsWorkspace.tsx)先判断作用域是否准备完成，随后执行相等性守卫。

```text
mount(r,w) ⇒ r.sourceId = w.sourceId ∧ r.snapshotId = w.snapshotId
             ∧ ¬remoteAiBlocked ∧ databaseRemoteAiAllowed
```

证明依赖这条表请求路径中，守卫到创建绑定之间没有异步等待的任务分支。失配立即提示并返回，无 CLI 也提示。AI 策略不允许时只能形成含表名的本地文字草稿，不能增加结构挂载。历史快照不提供该入口。[用例](../apps/frontend/src/components/agents/AgentsWorkspace.test.tsx)分别改变来源和快照，验证空草稿、无已选表、没有 CLI 执行，以及正常挂载。此性质不适用于用户手写 SQL 中的对象名。

**期限。** 绑定保存来源与选中对象，不冻结整个快照。稍后执行队列会重取允许范围、工作树和可用对象。若同源同名表在此期间改变定义，最新结构仍可能进入上下文。需要可复现解释时，应记录送出时的快照指纹和最终对象清单。

### A2 · 草稿、挂载和执行是三个动作

[交接入口](../apps/frontend/src/App.tsx)将代码评论、终端片段、表、SQL 和错误带入 Agent。普通文字交接写入单个目标会话 `d' = d 空时取 prompt，否则 d + 两个换行 + prompt`，其他会话键不变。React 函数式更新按前一状态追加，连续请求不会只留下最后一条。附件合并、显式 replace_draft、GitHub 任务单独处理。[回归](../apps/frontend/src/components/agents/AgentsWorkspace.test.tsx)检查未发草稿和任务元数据。自动启动分支要求来源是显式 GitHub 任务并满足额外条件，所以该交接路径的一般请求不能直接启动 CLI。Agent 返回 SQL 的入口只开查询标签，仍需用户执行。以上不涵盖用户主动点击发送或独立的任务调度。

### A3 · 不能承诺无损或恰好一次

旧版顶部回退先递增共享序号，更新函数执行时再取它。若两个更新一起延迟执行，二者可能读到同一值。现在统一在入队之前生成带值的请求。**仍有反例**为消费者尚未准备时连续加入 17 个请求。队列保留最后 15 个再追加，第一项会消失。附件按 ID 合并后只保留最近 8 个，第 9 个不同附件会挤掉第一个。建议容量到达时在来源面板保留原文并显示拒绝原因，引入按请求号的可见回执，再讨论跨重启重试。

### A4 · 内容边界与保密

[上下文编译器](../apps/frontend/src/components/agents/agent-db-context.ts)使用逻辑库名、结构化表标识、预算分配和非可信元数据包裹，默认预算 12,000 字符。[数据库工具](../apps/desktop/src-tauri/src/commands/agent_orchestrator_mcp.rs)另外计算允许的表范围。包裹结构可以转义伪造结束标签，不能证明自然语言指令不会影响模型。权限应始终由工具端决定。

**反例**为 SQL 字面量、报错、终端历史或表注释本身就含个人信息。限制行数据、缩短语句预览、隐藏连接凭据均不能保证这些字符串已脱敏。此次修改中英文提示，明确进入草稿和检查敏感值。建议发送前列出目标会话、来源、附件、可见字段和实际文本，支持逐项移除。不同来源的文字即使保留在同一草稿也可能被一起发送。

## 四、第一轮性能测量与结构判断

同机 macOS arm64，Node 24.18.0，Vitest 4.1.10。使用 `git archive 8fac0d5` 导出的旧源码，在独立目录复用本机相同依赖和[同一基准文件](../apps/frontend/src/benchmarks/workspace-hotpaths.test.ts)。待前端复测和 Rust 编译结束后做两轮配对，每轮先旧后新。每项在计时区外生成输入，预热 2 次，实测 5 次，列出每轮中位数。结果按“旧 → 新”表示，单位为毫秒。[全部 120 个计时样本](performance/four-mode-2026-12-12.json)保留至小数点后三位。

|计算对象|第一轮 ms|第二轮 ms|加速范围|
|---|---:|---:|---:|
|50 个同名标签|0.166 → 0.035|0.147 → 0.032|4.6–4.7 倍|
|1,500 个同名标签|95.085 → 0.772|93.152 → 0.633|**123.2–147.2 倍**|
|100 表比较投影|0.613 → 0.269|0.631 → 0.267|2.3–2.4 倍|
|100 表构图|0.864 → 0.469|0.891 → 0.483|约 1.8 倍|
|5,000 表比较投影|971.841 → 9.532|933.248 → 8.934|**102.0–104.5 倍**|
|5,000 表构图|637.282 → 20.141|614.710 → 20.592|29.9–31.6 倍|

标签路径形如 `packages/p42/src/index.ts`。模型为单 schema，每表 5 列，每列一个 alterColumn 操作，共 500 或 25,000 个操作，不传 before 快照，无密集外键。计时区检查输出数量，内容正确性由独立语义测试覆盖。基准主动制造同名冲突和大量变更，普通小项目的收益可看表内小规模行。构图包括独立调用比较逻辑，二者是不同采样序列，受 JIT、分配及垃圾回收影响，不能相减估算其余步骤。保留五次样本以便识别波动，不以墙钟时间作为 CI 断言。

- **代码。** 消除同名组逐对比较，目录后缀树只遍历实际路径段。分组从每组重新筛选改为按首次出现顺序收集。
- **模型。** T 张表、D 条变更的归属阶段由 T×D 次候选检查改成建表和变更两趟扫描，平均 O(T+D)。建立新旧列名索引，注释和业务域按键取首项。关系推断候选表改为原位追加。列排序、外键匹配、重命名推断和局部逐列操作仍可能昂贵。无变更集的路径避免建比较索引。
- **数据库。** 改善首页 JSON 识别、行选择和单元格文本转换。网络、服务端计划、结果传输及图表分析需要另测。
- **终端。** 本轮改进关闭活性与输入隔离，没有键入到回显的延迟基准，也没有改变 PTY 吞吐上限。

**整体速度仍未知。** 若热路径占耗时比例 p，改善 k 倍后总加速为 `1 / (1 − p + p/k)`。即使 p=90%、k=100，整体也只有约 9.17 倍。这里没有测量完整 Tauri 冷启动、真实仓库检索、密集图布局、帧提交、SSH 或数据库往返，不能报告全应用快 100 倍。

### 构建与加载

Vite 生产构建通过，仍有超过 500 kB 的分块和 IIFE 导出缺少 output.name 的提示。缩小代码后、gzip 前的产物中，主入口约 1,882 kB，xterm 核心约 554 kB，第三方声明约 6,534 kB。[设置页](../apps/frontend/src/components/SettingsPage.tsx)已按需加载第三方声明，其体积不能直接算作首屏成本。建议在原生窗口记录首次可交互时间、首次切入每个模式的脚本解析时间和长任务，再决定拆分位置。不要通过上调告警阈值或删除许可文本改善报表。

### 第一轮结构与删减

第一轮结束时 [App](../apps/frontend/src/App.tsx) 3,992 行、[代码工作区](../apps/frontend/src/components/code-view/CodeReviewWorkspace.tsx) 5,500 行、[Agents](../apps/frontend/src/components/agents/AgentsWorkspace.tsx) 6,155 行、[终端面板](../apps/frontend/src/components/terminal/TerminalPane.tsx) 2,118 行。风险主要来自短生命周期的界面动作和长生命周期的会话、队列、权限同时存在。此次删去重复扫描和重复入队分支并增加守卫、测试与基准，代码总量有所增加。

初评提出以下拆分与验收顺序。实施结果见文首。

1. 从 App 和 Agents 提取交接请求、回执和目标解析，定义排队、拒绝、草稿已生成、已挂载、已执行五种用户可见状态。用连续 17 次请求、跨库同名表、跨工作树同路径和未发送草稿做验收。
2. 分离终端命令投递、剪贴板和 PTY 生命周期。把来源身份、编辑版本和目标面板绑定在同一个待处理对象中。验收覆盖切换面板、断连、后台输出、高水位关闭、用户先输入、发送中断。
3. 先给模型对象和布局键加版本，再迁移缓存和连线。用包含点号、引号、重复表名和缺失模块的快照做往返验证。按快照复用稳定索引，视口只负责可见节点。
4. 将查询确认、执行、取消和审计结果绑定到同一次操作。以换源、临时解锁过期、重复提交和审计存储关闭做验收。避免把数据库连接、Git 索引或终端历史的安全检查当成冗余代码。

## 五、第一轮验证与复现

### 交互观察

用本机 Chromium 加载实际 React 界面，替换平台适配器为隔离的模拟桌面运行时，使用 [diagramAfter](../apps/frontend/src/test/diagram-comparison-fixture.ts) 三表样例、模拟 PTY 与查询记录器。英文浅色，1320×810。依次进入代码空项目、终端、模型、数据库、终端，返回可见原提示符。模型和数据库左分隔位置一致。数据库预览状态另测 1024×768 和 1440×768，文档宽度等于视口宽度，五个导航项内容在各自宽度内。

1. 点击 orders 菜单的 Open in Query，编辑器出现 `SELECT * FROM "public"."orders" LIMIT 100`，执行记录为空。
2. 返回模型，点击 Preview rows，记录一次按 id 升序的只读请求，带游标列与 LIMIT 101，界面显示模拟返回值。额外一行用于判断下一页。
3. 中文深色、125% 缩放、1140×760 下重新循环四模式，文档宽度均为 1140，五个顶栏项均无水平溢出，返回终端后模拟提示符可见。截图见[代码](evidence/four-mode-2026-12-12/zh-code.png)、[终端](evidence/four-mode-2026-12-12/zh-terminal.png)、[模型](evidence/four-mode-2026-12-12/zh-explore.png)、[数据库](evidence/four-mode-2026-12-12/zh-database.png)。
4. 上述验证覆盖组件接线和桌面交互路径。模拟数据源未触达实际网络库。未在 Windows、macOS 原生 WebView、真实中文输入法、读屏、高对比、慢速 SSH 和外部 Agent 服务上做全链路验收。

**截图复核的两个 P2 问题。** 中文模型视图底部工具栏贴住 users 卡片下沿，拟合画布时宜按浮动工具栏实际高度留白。[英文表预览](evidence/four-mode-2026-12-12/preview.png)中全局只读、标题旁锁定文字、RO 标记及说明条同时出现。建议保留全局开关和一条能解释锁定来源的局部提示，明示当前由全局、父服务器还是子库限制。全局锁定时不要引导用户误改某个连接。

### 可执行的关闭协议模型

下列 Python 3 程序将 T1 的一次读者检查和一次关闭抽象成三步。初始高水位，没有其他 ACK，无虚假唤醒。R 为持锁检查，W 为原子释放并等待，C 为设置关闭并广播。若 C 先发生，R 直接退出，W 为空操作。旧协议三种排列中存在一个永久等待的反例。新协议排除了 R 与 W 之间的 C，两种剩余排列都能退出。此模型只检验丢唤醒窗口，Rust 回归另测实现。

```python
from itertools import permutations

def lost_wakes(shared_lock):
    failures = []
    for trace in permutations("RWC"):
        r, w, c = map(trace.index, "RWC")
        if r > w or (shared_lock and r < c < w):
            continue
        closed = waiting = should_wait = False
        for action in trace:
            if action == "R":
                should_wait = not closed
            elif action == "W":
                waiting = should_wait
            else:
                closed, waiting = True, False
        if waiting:
            failures.append("".join(trace))
    return failures

assert lost_wakes(False) == ["RCW"]
assert lost_wakes(True) == []
```

### 验证记录

|项目|本次结果及边界|
|---|---|
|前端完整套件|最终 239 个文件，238 通过，1 跳过。2,022 用例通过，0 失败，3 跳过。跳过项位于原生会话、schema 搜索和按需基准。基准另行启用执行|
|故障复查|首轮四 worker 与改动、编译交叠，出现 23 个失败，包括新旧模块不一致、测试夹具和界面等待问题。修正夹具并在代码稳定后单 worker 复跑 14 个失败文件和 2 个关联文件，352 通过、1 跳过。最后双 worker 整套通过，未删除失败用例或降低断言|
|原生桌面库|545 通过、0 失败、19 个按仓库标记忽略。包含真实本机 PTY 测试。忽略项涉及本地 LSP、外部 CLI、专用网络库、SSH、云服务和模型环境等|
|其他 Rust 库|query-engine、schema-diff、ai-context 合计 104 通过、0 失败|
|静态检查|TypeScript、ESLint、Stylelint、Rust 格式、Clippy 严格警告、git diff --check 均通过。本文关闭模型已执行|
|新旧差分|在临时目录载入两版实现，遍历三表样例全部 2⁸ 组操作子集，分别提供和省略 before，512 种输入的比较投影及图深度相等。另测无变更集和失配快照的显示结果。1,000 组固定种子的混合路径标签与基线一致。歧义带点表名按 M2 的新语义独立断言|

### 复现命令

从仓库根目录执行。Rust 桌面测试需要本机回环网络和 PTY。性能测试请与编译、完整套件分开运行，避免争用造成的测量偏差。

```sh
pnpm typecheck
pnpm lint
pnpm --filter @nodalstudio/frontend exec vite build --outDir "$(mktemp -d)"
pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=2 --testTimeout=45000
cargo fmt --check
cargo clippy --locked -j 2 -p nodalstudio-desktop --lib --tests -- -D warnings
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 cargo test --locked -p nodalstudio-desktop --lib -- --test-threads=4
cargo test --locked -p query-engine -p schema-diff -p ai-context --lib
git diff --check
```

以下对照只向临时目录解包旧源码，无需切换当前分支。每次运行输出已经升序排列，第三个值是中位数。

```sh
baseline=$(mktemp -d)
git archive 8fac0d5 apps/frontend/src apps/frontend/vite.config.ts apps/frontend/package.json apps/frontend/tsconfig.json apps/frontend/tsconfig.app.json apps/frontend/tsconfig.node.json packages/agent-renderer | tar -x -C "$baseline"
ln -s "$PWD/apps/frontend/node_modules" "$baseline/apps/frontend/node_modules"
cp apps/frontend/src/benchmarks/workspace-hotpaths.test.ts "$baseline/apps/frontend/src/benchmarks/"
for root in "$baseline" "$PWD"
do
  (cd "$root/apps/frontend" && VITE_WORKSPACE_BENCH=1 ./node_modules/.bin/vitest run src/benchmarks/workspace-hotpaths.test.ts)
done
```

## 六、交付判断

四模式的已知高风险交接和本轮列出的待办已逐项修复，适合进入原生集成验收。保留本地偏好、普通表键、旧点号坐标和写操作保护。未为减少行数删去业务能力。性能表仅适用于给定数据规模和计算步骤，未获得全应用百倍加速或零回归证明。进入发布前仍应验证真实网络库、慢速 SSH、原生 WebView、外部 Agent 和历史布局的跨版本往返。
