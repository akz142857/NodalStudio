# 模型模式修复验收

2026-12-31 · `review/model-mode` · 基于 `81b026b9`

> 后续已在 `1330ba26` 上用原生应用复验。详见[三库验收与最终回归结果](NATIVE_ACCEPTANCE.md)。

[原始评估](README.md)记录了改动前的复现结果。[交互原型](review-demo.html)用于对照。下图均来自改造后的 React 应用，数据由本地合成快照提供。

[![宽窗口下的结构复核。左侧是带操作和风险的队列，右侧并排显示同名外键的新旧目标。](images/final-review.png)](images/final-review.png)

[窄窗口与深色模式](images/final-narrow.png) · [订单示例](images/sample.png) · [字段定位](images/loc4.png) · [变更表与一跳邻表](images/change-neighbors.png)

## 三项发布风险的复验

| 原风险 | 已验证的行为 | 复验入口 |
|---|---|---|
| 新变化沿用旧决定 | 内存 SQLite 中先建立默认值 0 的起点，改为 1 并标记已阅，再改成 2。独立探针得到新的事项标识和待复核状态，直接完成被拒绝。无关改动不重开已阅字段。PostgreSQL 序列、扩展和自定义类型的增删改均产生操作。 | [原探针](evidence-probe.rs) · [复核回归](../../../crates/snapshot-store/src/change_review.rs) · [差异计算](../../../crates/schema-diff/src/lib.rs) |
| 缺失证据被解释成零风险 | 同一组 8 项变化，3 项按选择批量确认，5 项高风险逐项确认。草稿与完成后重新复制均为 8 项变化、5 项高风险，起点与目标相同且方向一致。模拟比较失败时无可复制正文，重试成功。模拟剪贴板拒绝后不报告成功，允许重试。单快照预检单独保存。 | [比较失败](images/verified-failure.png) · [批量确认](images/verified-batch.png) · [完成后再预览](images/verified-completed.png) · [前端回归](../../../apps/frontend/src/components/github/__tests__/ModelEvidence.test.tsx) |
| 历史浏览写入当前关系 | 历史和比较视图不开放关系写入。进入历史前保存的回调也会被拦截。桌面命令携带快照 ID，存储事务核对数据源和最新快照，相关同步事件与关系写入一同提交或回滚。批次继续校验预览版本。 | [应用层回归](../../../apps/frontend/src/App.layouts.test.tsx) · [事务实现](../../../crates/snapshot-store/src/lib.rs) · [批次实现](../../../crates/snapshot-store/src/relationship_batches.rs) |

## 产品验收

- 首屏可连接数据库或试用订单示例。示例的决定只保留在本次体验中，退出或重置后清除。
- 结构变化按风险和状态筛选。全轮统计独立于当前页。替换同名外键时，两条操作都按高风险处理，并同时展示两侧定义。单独新增外键沿用原风险分级。
- 在 960 × 640、125% 缩放下验证单项详情、固定操作区、填写记录、暂缓和列表焦点恢复。定位新增列时关系图会高亮该列，返回后保留原筛选、所选事项和草稿。对已移除的列可打开只读起点定义。
- 100 表样例切换至变更表与一跳邻表后显示 6 表，再次切换恢复 100 表。保存视图仅显示 2 表时，[导出确认](images/verified-export.png)明确提示完整快照含 8 表和已保存的语义信息。

## 验证范围

| 检查 | 结果 |
|---|---|
| 前端 Vitest 全量 | 334 个测试文件通过，2 个文件跳过。3,153 项通过，10 项跳过。导出数量接入后另复跑 128 项相关用例，均通过。 |
| schema-model、schema-diff、snapshot-store | 248 项通过，2 项忽略。严格 Clippy 和 Rust 格式检查通过。 |
| 桌面端 Rust 库 | 1,016 项通过，35 项忽略。 |
| 工程检查 | Node 24、TypeScript 与 Vite 生产构建、变更文件 ESLint 和 Stylelint、Git 空白检查通过。构建仍有大包、IIFE 名称和 CSS 高亮伪元素警告。部分编辑器测试输出 jsdom 缺少画布或文本测量接口的诊断。 |

前端使用 Chromium、真实应用组件和模拟桌面接口。Rust 验证使用测试存储和合成元数据。没有连接生产数据库、发布真实 PR 或执行迁移。未覆盖原生 WebView 实机联调或旧客户端回退读取新增 PostgreSQL 操作。

## 升级注意事项

- 历史决定保留。旧摘要不足以验证完整定义时，该结构项会重新进入待复核。缺少采集收据时需先刷新数据库，SSH 跳板身份变化时需显式重建起点。
- 已完成轮次保留原始快照对与风险摘要。旧轮次缺少原始快照对，或其起点已被保留策略清理时，阻止重新导出该轮比较。不会将当前快照与自身比较。

## 复跑

```sh
pnpm --filter @nodalstudio/frontend exec vitest run --maxWorkers=4
pnpm --filter @nodalstudio/frontend build
cargo test --offline --locked -p schema-model -p schema-diff -p snapshot-store
cargo test --offline --locked -p nodalstudio-desktop --lib
```

独立探针的编译步骤见[初始验证记录](VERIFICATION.md#可复验命令)。重新运行可与该文档末尾的基线结果对照。
