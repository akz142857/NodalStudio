# 模型迁移证据与任务附件验证

[返回评估](README.md) · [原始问题复现](VERIFICATION.md)

2026-12-31，基于 `1330ba26` 的模型评估工作树。本文记录修复后的前端约束。比较、快照、复核、GitHub、剪贴板和工作树接口使用测试替身，任务记录来自内存存储。没有访问真实账号、推送分支、发布评论或创建 PR。

## 可复现反例与处理

| 反例 | 现在的处理 | 验证位置 |
|---|---|---|
| 完成后基线推进到当前快照，取基线和目标会形成自比 | 已完成轮只读 `completedComparison`。缺少原对、起点被裁剪、终点不符或仍有待办时停止。草稿只用独立的起点和目标。 | [来源判定与重读](../../../apps/frontend/src/components/github/migration-evidence.ts) |
| 页面筛选掉采集失败项，或旧客户端缺少覆盖标记 | 需要整轮报告明确给出受支持覆盖、无阻塞、身份未变。读不到标记时拒绝复核证据。历史快照比较明确标为历史，不能代替当前复核。 | [复核模型测试](../../../apps/frontend/src/components/github/__tests__/EvidenceInvariants.test.ts) |
| 旧历史记录为零，新比较器已发现变化 | 用当前比较器重算，核对两端身份、操作、风险汇总。差异不一致时停止。单快照预检单独描述，不产生变更计数，也不清空原比较。 | [预览及附件测试](../../../apps/frontend/src/components/github/__tests__/ModelEvidence.test.tsx) |
| 用户排队附加时任务被切换、重新绑定、关闭或删除 | 队列出队后再次验证比较，并从原任务作用域重读记录。保存前检查当前会话和目标身份，旧回调不会重建已删除任务。 | [任务并发测试](../../../apps/frontend/src/components/github/__tests__/ActiveTask.test.tsx) |
| 旧附件缺少比较来源，或预览后发生新一轮、快照清理或采集失败 | 未验证的历史文本可在本地查看。自动带入 PR 需要有效任务关联、核对工作树和快照，并重构同一份证据文本。复核附件另须匹配来源、轮次、版本和完成状态。 | [发布前核验](../../../apps/frontend/src/components/github/publication-evidence.ts) |
| PR 地址没变但提交已变化，或用户在草稿改写了附件的一行 | 任务、PR、基线与目标提交纳入身份。手改正文后仍核验最初选入的附件。模型迁移证据随自动推送时指定已验证的提交，推送后再次检查再建草稿。切到另一任务时抛弃迟到的复制结果。 | [草稿和评论测试](../../../apps/frontend/src/components/code-view/github/CodeTasksPanel.test.tsx) |

工作树路径仅用于本地会话和核对。关联字段保存任务标识和规范化路径的摘要，不把设备路径复制到附件中。摘要用于检测误配，不授予信任。缺少工作树标识、提交、差异指纹或摘要时，历史比较仍可重开，不能自动附加为已验证的迁移数据。预检独立绑定任务，分享时核对保存的预检文本，不声称重新采集了数据库。

## 有限状态验证

[可执行用例](../../../apps/frontend/src/components/github/__tests__/EvidenceInvariants.test.ts)直接调用生产函数，枚举范围如下。

| 模型 | 输入域 | 接受条件与结果 |
|---|---|---|
| 复核资格 | 草稿和已完成分别以有效样例为起点，每类 14 个故障开关，遍历 2 × 16,384 组掩码 | 每类只有无故障的 1 组通过。修复前两类分别放过 8 和 16 组，含有效对照。 |
| 操作期间的变化 | 2 种轮次 × 7 种状态 × 3 个时点，共 42 条序列。状态为正常、裁剪、采集失败、比较对改变、来源改变、版本改变或时间改变。时点为预览前、比较中、预览后执行写入校验时。 | 仅正常的 6 条序列可走到写入。另测附加后再次比较期间发生裁剪，拒绝继续分享。 |
| 任务绑定 | 固定一个关联 PR 的任务，按 16 个字段各取原值或一个不同值，遍历 65,536 组掩码 | 只有全原值的 1 组允许复用该任务预检。设备路径另测改变时迁移验证失败。 |

资格开关覆盖初始化、身份变化、采集状态、全局阻塞、来源、目标、轮次、版本、快照对、风险汇总、计数、时间与旧字段缺失。部分开关作用于同一字段，因此统计的是输入掩码数。任务开关包括任务 ID、仓库作用域、任务修订、起止提交、主机、仓库 ID、所有者、仓库名、外部对象类型、编号、地址、PR 的两个提交、关联 PR 编号和地址。所有非零掩码都必须被拒绝，零掩码必须可用，防止通过一律拒绝满足负例。

## 复验

本次专项运行 17 个文件，193 项全部通过。前端类型检查与本次修改文件的 ESLint 检查通过。以下命令在工作树根目录使用 Bash 或 Zsh 执行。前三个测试文件覆盖有限模型和两类异步交互，后续文件覆盖任务附件及相关视图。

```sh
cd apps/frontend
node_modules/.bin/vitest run --maxWorkers=2 \
  src/components/github/__tests__/EvidenceInvariants.test.ts \
  src/components/github/__tests__/ActiveTask.test.tsx \
  src/components/code-view/github/CodeTasksPanel.test.tsx \
  src/components/github/__tests__/ModelEvidence.test.tsx \
  src/components/github/github-evidence.test.ts \
  src/components/agents/{TaskMission.test.tsx,TaskReviewHandoff.test.tsx,task-evidence.test.ts} \
  src/components/{SchemaChangesPanel,SchemaPreflightPanel,StructureTools,HistoryPanel}.test.tsx \
  src/components/change-review/ChangeReviewWorkspace.test.tsx \
  src/components/code-graph/CodeBlastRadiusSection.test.tsx \
  src/App.{offline-viewer,changes,operations}.test.tsx
node_modules/.bin/tsc --noEmit -p tsconfig.app.json
```

## 保证边界

有限枚举只覆盖上表给定值、组合与次序，不能证明所有并发调度、旧客户端实现或任意数据均安全。它假设平台对同一快照 ID 和指纹返回不可变内容，并使用匹配版本的比较器。验证的是已采集结构元数据，不能据此断言未采集对象、数据行、实际迁移执行、回填、回滚或远端分支内容。

任务读取与写入、最后一次本地核验与外部副作用之间依然存在时间窗口。客户端无法撤回已完成的剪贴板写入或推送。PR 评论接口校验预期的两个提交，建草稿接口按分支名接收请求，手动推送和远端分支并发变化没有原子保证。包含迁移证据时自动推送沿用指定提交的路径，不自动设定上游。手工输入的任意 Markdown 不属于自动生成证据的验证范围。
