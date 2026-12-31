# 工作台复审 · 不变量与反例

对照基线为 `25336adf`。本轮沿 Code、Terminal、Database 和 Model 的交互追踪实际写入位置。下表中“反例”指基线上可达的状态或审查中被测试击穿的中间实现。旧行为可能早于本轮合并。形式化推导只覆盖下文列出的模型与假设，不覆盖操作系统、服务端一致性和渲染器的全部状态。

| 路径 | 需要成立的条件 | 反例或判定 | 可重复验证 |
| --- | --- | --- | --- |
| 终端平铺 | 输入目标的内容区域可见，移动前后为同一终端实例和进程 | 960×640，16 格，右侧详情覆盖当前 SSH，回车执行了留在原终端的半行回显命令。改为并排布局，校验焦点、命中点和 PTY 身份 | [真实进程夹具](../../Scripts/fixtures/terminal-continuity/check.py) |
| 深分屏 | 缩放不能修改保存的分隔比例。输入目标优先获得可读空间 | 604 px 高的区域对半向下分 5 次，最后只剩 18.875 px。六格复测为 96 px | [布局及属性测试](../../apps/frontend/src/components/terminal/terminal-invariants.test.ts) |
| 广播 | SSH 仅在 active 时可入组。最大化不能隐式保留或开启广播。失效的组不能再启动镜像写入 | 未确认登录会收到字符与回车。分别阻塞源写、目标写，解组后晚到的回车仍可到达。恢复视图后要求显式重新开启 | [工作区测试](../../apps/frontend/src/components/terminal/TerminalWorkspace.test.tsx) · [队列测试](../../apps/frontend/src/components/terminal/command-delivery.test.ts) |
| 快捷命令 | 发送前重新核对目标，密码输入隔离。已开始发送的多字节帧不能因为切组被切断 | 预览后到写入前，目标可能出现交互提示。对每次镜像检查组和目标，失败停止后续广播 | [真实 xterm 测试](../../apps/frontend/src/components/terminal/terminal-xterm.test.ts) |
| 布局恢复 | 最多 32 个终端标签和 64 个窗格，活动终端优先，恢复不直接启动命令 | 打开 34 个标签重载后静默剩下 32 个。现有上限保留并在超限时显示提示 | [序列化](../../apps/frontend/src/components/terminal/terminal-persistence.ts) |
| 查询来源 | 行、执行时间、SQL、执行范围来自同一数据源的同一次运行。执行消息不随后续输入改变 | 执行 orders 后在响应前改为 customers，订单行仍被显示为当前结果。只读写入拦截后改写草稿还会改变回执标题 | [查询行为测试](../../apps/frontend/src/components/query/QueryPage.test.tsx) |
| 文档切换 | 普通编辑保留旧结果并标注。替换或恢复文档不能沿用旧结果、审计或画布交接引用 | 执行 A 后载入 B，仍可向画布交接 A。新文档等待在途执行完成，再清理关联信息 | [查询页](../../apps/frontend/src/components/query/QueryPage.tsx) |
| 结构复核 | 高风险、暂缓、已处理或含本地草稿的事项不能混入一键批量 | 订单示例中的运费调整被明确暂缓后仍由选择本页纳入，进度误达 4/4。现为 3/4，单项复核后才可完成 | [订单示例](../../apps/frontend/src/components/change-review/ModelReviewExample.test.tsx) · [存储事务](../../crates/snapshot-store/src/change_review.rs) |
| 说明与证据 | 文本不能因提交另一个字段而静默消失。证据只可按当前版本复制或附加 | 说明与理由共用单文本协议。按动作阻止冲突并保留文本。旧证据重载后需重新预览 | [复核测试](../../apps/frontend/src/components/change-review/ChangeReviewWorkspace.test.tsx) · [证据测试](../../apps/frontend/src/components/github/__tests__/ModelEvidence.test.tsx) |
| PR 结论 | 同一 HEAD 的重跑也会使旧检查失效。不能借用同名任务推导是否可合并 | 详情显示失败而审查仍显示 1/1。按检查集合与状态失效，保留审批、冲突、讨论和草稿。同名冲突转至 GitHub 核实 | [审查测试](../../apps/frontend/src/components/code-view/github/PrReviewPanel.test.tsx) |

## 分屏几何的归纳证明

假设根为有限二叉树，叶 ID 唯一，分割比例在 (0,1) 内，视口宽高均正。证明对象为[布局算法](../../apps/frontend/src/components/terminal/terminal-tree.ts)的归一化实数矩形。以宽度为例，高度交换横纵方向即可。

1. 叶节点需要一个单位。左右并排取两子树单位和，上下堆叠取最大值。设根需要 N 个单位。设活动单位 f = min(1/2, 128/视口宽)，普通单位 g 在 N=1 时为 f，否则为 min(f, (1−f)/(N−1))。因此 0 < g ≤ f，且 (N−1)g + f ≤ 1。
2. 节点 v 的最小宽度 m(v) = 单位数(v) × g + I(v 含活动叶) × (f−g)。活动叶至多一个。左右节点有 m(v) = m(L) + m(R)，上下节点有 m(v) ≥ max(m(L), m(R))。根满足 m(root) ≤ 1。
3. 若父节点实际宽度 W ≥ m(v)，左右切点限制在非空闭区间 [m(L), W−m(R)]，故两子节点都获得至少各自的最小宽度。上下分割继承相同宽度。归纳至叶节点得证。高度使用 96/视口高。若原始比例已使每个叶子满足最低预算，直接复用原布局也满足结论。
4. 每次切分只将一个矩形分成两个内部不相交、面积和不变的矩形，不增删叶子。布局只读取原树。属性测试遍历三个方向序列、深度 1 至 24、首尾两个输入目标，共 144 组，另检查浮点误差、重叠与原树不变。

边界为实际 CSS 像素舍入、字体、额外横幅和外部浮层。最小预算约束窗格外框。能看到终端正文还需浏览器命中测试。极小窗口或过多分屏时，非活动窗格可以低于预算。

## 队列、复核与执行快照

- **队列守恒**。设 Q 为未发字节数，F 为传输中的字节数，B 为容量。整条入队仅在 Q + F + n ≤ B 时成立。取消未开始的镜像帧时减去其全部长度。取出 k 个实际字节时同量从 Q 转入 F，完成后释放 F。单一 flush 循环保持 FIFO。组对象不可变，更换、解散或隔离后，旧对象不再属于当前组集合同一成员。首字节取出时重新校验，因此撤销后不能开始该镜像帧。已交给传输层的数据不能撤回，多 PTY 之间无原子提交保证。
- **批量子集**。令 E 为本页结构项中 open、允许 seen、风险属于中低或提示且不含本地记录的集合。实际提交为 E 与勾选键集合的交集。新增记录将该键从勾选中删除。Rust 在写入前重新验证版本、去重、1 至 100 项约束、类型、状态、动作与风险。任一项不通过时在应用动作前返回，已暂缓项无法经此动作完成。后端看不到未提交的本地草稿，因此草稿保护属于前端约束。
- **查询结果**。缓存按数据源和执行 ID 取出，再检查对象身份。运行时文档与回包时文档不同，或同一输出下文档被改动，均标为已编辑。撤销到原文后也保守保留提示，直到下一次运行。执行 SQL 只由有界缓存持有。重新载入文档清理关联，缓存淘汰不得根据当前草稿补造 SQL。
- **CI 快照**。对每项取名称、运行 ID、状态 ID、状态和结论，排序后与汇总状态一并编码。排序消除排列差异，保留重数。读取开始时保存此键，失配时隐藏检查汇总。相同键只能证明可见字段相等，不能证明远端必需检查已通过，尤其是不同来源的同名检查。
- **进度等价**。OSC 9 解析器输出为空或由 state 和可选的有限数值 value 组成。两字段逐一相等时，进度的所有可观察值相同。仅当补丁其他字段也相等时才跳过发布。测试枚举六个代表状态的 36 种转移，另覆盖混合补丁。进度结构扩展时必须同步更新比较器。

## 复验入口

在仓库根目录运行。浏览器夹具需要 Node 24、Python Playwright、Chromium 及可用的 OpenSSH。性能脚本在临时目录构建基线和当前工作树，输出全部配对样本。计时覆盖事件处理与微任务刷新，排除字节解析、网络、IPC 和绘制。

```sh
pnpm --dir apps/frontend test --maxWorkers=5
pnpm --dir apps/frontend typecheck
pnpm --dir apps/frontend lint
cargo fmt --all -- --check
cargo test --locked -p snapshot-store
cargo clippy --locked -p snapshot-store --all-targets -- -D warnings
python Scripts/fixtures/terminal-continuity/check.py mixed-16 mixed-4 local-2 ssh-2
python Scripts/fixtures/terminal-continuity/bench.py 25336adf
```
