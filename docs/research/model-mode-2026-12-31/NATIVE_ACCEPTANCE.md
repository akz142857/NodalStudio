# 模型模式原生验收

2026-12-31 · macOS arm64 · Nodal Studio 1.11.0 · `review/model-mode` 基于主干 `1330ba26`

[原始评估](README.md) · [修复与视觉验收](ACCEPTANCE.md) · [关系写入](RELATIONSHIPS.md) · [证据与任务](EVIDENCE.md) · [存储性能](PERFORMANCE.md)

## 结论和适用范围

真实 Tauri WebView 使用项目的 React 应用和桌面命令，连到 3 个临时数据库。测试脚本只创建空表，由独立的夹具所有者执行 DDL。应用的 PostgreSQL、MySQL 账户只获授业务表 SELECT 权限，三条连接都开启只读锁。SQLite 使用本机临时文件。没有连接用户数据源、调用远程 PR 写入、写系统剪贴板或启动生产同步。

| 数据库 | 初次变化 | 已验证 |
| --- | --- | --- |
| SQLite 3.51.3 | 5 项，含表定义变化 | 中文界面、文件连接、三次采集、复核与关系回写约束 |
| PostgreSQL 17.12 | 4 项 | 英文界面、只读事务账户、三次采集、复核与关系回写约束 |
| MySQL 8.4.13 | 4 项 | 英文界面、全新账户的 TLS 提示、TLS 已加密、三次采集、复核与关系回写约束 |

首轮测试暴露了一个连接诊断问题。使用尚未登录的 MySQL 8.4 账户和禁用 TLS 的配置时，当前驱动返回认证传输配置错误。界面原先误报元数据权限。现在匹配具体配置错误，给出开启 TLS 的重试入口。原生用例先断言 `mysqlLoginRequiresTls`，再显式选用 Require 并检查 `sslActive`。此处没有验证自定义 CA 或服务器主机名。用户的 TLS 设置不会被后台改写。

## 在桌面上执行了什么

1. [启动器](../../../Scripts/fixtures/model-review/native.mjs)在回环地址开启独立 Vite 服务，仅对测试进程替换入口。[WebView 脚本](../../../Scripts/fixtures/model-review/webview.js)通过实际平台接口测试、保存并采集数据库。复核起点为 `orders.total DEFAULT 0`，外键 `fk_owner` 指向 `users`。
2. 夹具将同名外键目标改成 `partners`，默认值改成 1，并增加 `priority`。验证复核同时报告删除和新增外键，禁止提前完成。读取历史两端、重新计算比较并验证迁移证据预览。
3. 按保存的来源进入真实 App，等待 ER 图渲染。通过 WebView 中的按钮切换到复核，输入草稿、切到其他项并返回，定位到画布的 `orders.priority` 后返回原事项。检查草稿隔离与保留、列聚焦、面板无水平溢出、确认决定和待办减一。窗口内容区为 1728 × 920。按钮使用 DOM 事件，原生连接表单和系统文件选择器由平台 API 代替，未做系统级鼠标或屏幕阅读器验收。
4. 对已解决项用新操作 ID 重复已阅和暂缓均失败。旧预览失效。再确认默认值并将它从 1 改到 2，加入 `plan_code`。过期决定失败，默认值重新待核对，`priority` 的决定保留。完成后重读仍使用最初起点和第三次采集的快照，重新生成的迁移证据包含非空变更。
5. 用旧快照创建和删除关系均失败。同一快照内先改名，再用旧版本更新或删除也均失败。重读确认当前关系未受损，使用最新版本可以正常删除。每次使用新 UUID，清理测试账户的临时凭据与测试连接。脚本不读写正式应用的配置目录。

## 有界状态检验

一个反例发生在单项已阅之后。使用新操作 ID 和最新修订再次执行已阅，会多写一条审计事件。改为暂缓还可以重开原事项。修复后，在当前证据已解决时，单项决定与批量决定执行相同的拒绝规则。旧操作用原 ID 与原参数重试仍然成功，不新增事件。

[事务状态机测试](../../../crates/snapshot-store/src/change_review.rs)以单列默认值变化建立工作区。设状态集合为 `{open, deferred, resolved, complete}`，每一步使用全新操作 ID。在下一张表中，拒绝表示不改变修订、事件总数或业务状态。刷新总是产生新证据。

| 当前状态 | 已阅 | 暂缓并记录原因 | 完成 | 刷新 |
| --- | --- | --- | --- | --- |
| open | resolved | deferred | 拒绝 | open |
| deferred | resolved | deferred | 拒绝 | open |
| resolved | 拒绝 | 拒绝 | complete | open |
| complete | 拒绝 | 拒绝 | 拒绝 | open，开启新轮次 |

每条轨迹从 open 出发。测试枚举 `4³ = 64` 条长度为 3 的轨迹，并检查所有 192 次前缀转换。每次成功决定都再用相同请求重试。独立状态表确定预期转移，SQLite 事务返回的轮次、修订、基线、目标、对比端点、事件数、事项状态和摘要逐步对照。对任意已枚举前缀，初始状态与夹具一致，下一步的预期值只取决于上一状态和输入。逐步相等即证明这组有限前缀上的观测一致性。多列、旧数据、并发和失效还由专项测试覆盖。

另有批次撤销 54 条序列、复核资格 32,768 种组合、任务身份 65,536 种组合与异步时序 42 条。这些检验不覆盖任意长输入、全部操作系统、所有线程交错或外部服务在最后一次核验后发生的变化。尤其建草稿的远端接口按分支操作，提交与远端分支之间仍存在时间窗口。

## 桌面耗时

同机顺序运行保留的优化前二进制和本次候选二进制。两份均为关闭调试符号的 Cargo dev 构建，测试入口、平台接口和数据生成方式相同。每次重建临时文件库，建 1,000 张表，每张 4 个列默认值由 0 改到 1。SQLite 还报告表定义变化，合计 5,000 个结构事项。页面为 50 项，搜索匹配 5 项，没有逻辑关系。计时从 WebView 调用平台 API 到收到完整响应，包括桌面 IPC，不含后续 React 绘制、数据库采集或请求之间的断言。

每类先请求一次作为校验对照，再连续计时 30 次。每个响应与同次运行的对照逐字段核对。下表以毫秒记录第 15 与第 29 个有序值，倍数用相同分位数相除。WebView 的时钟分辨率为 1 毫秒，读数为零时不计算倍数。[逐次计时](native-read-samples.csv)

| 请求 | 优化前 p50 / p95 | 优化后 p50 / p95 | 提速 p50 / p95 |
| --- | ---: | ---: | ---: |
| 待办摘要 | 438 / 467 | <1 / 1 | 低于计时精度 / 467.0× |
| 结构首页 | 485 / 506 | 3 / 4 | 161.7× / 126.5× |
| 下一页 | 450 / 461 | 3 / 4 | 150.0× / 115.3× |
| 搜索 bench_931 | 447 / 886 | 1 / 2 | 447.0× / 443.0× |

每个进程在预热前另测了一次初次读页，分别为 521 和 521 毫秒。单次数据不能说明冷读分布。[release 存储对照](PERFORMANCE.md)使用不同规模和计时边界，文件库首次读页中位数由 44.28 增到 51.35 毫秒。提速适用于可复用的读取。历史、逻辑关系校验、决定写入、超出缓存上限及失效后的重算不承诺同等提速。

## 复跑

在 macOS 图形登录会话下，从仓库根目录运行。需要已安装的工作区依赖、Node 24、Rust 1.95、可用的系统钥匙串和本机已存在的 `postgres:17-alpine`、`mysql:8.4` 镜像。脚本不会拉取镜像。只跑性能时不需要 Docker 或数据库凭据。

```sh
export CARGO_TARGET_DIR="$(mktemp -d)/target"
export CARGO_PROFILE_DEV_DEBUG=0
export TAURI_CONFIG='{"identifier":"com.claycosmos.nodalstudio.modelqa","build":{"devUrl":"http://127.0.0.1:16589"}}'
cargo build --locked -p nodalstudio-desktop
node Scripts/fixtures/model-review/native.mjs "$CARGO_TARGET_DIR/debug/nodalstudio-desktop"
node Scripts/fixtures/model-review/native.mjs "$CARGO_TARGET_DIR/debug/nodalstudio-desktop" --perf
cargo test --locked -p snapshot-store single_item_decisions_follow_the_round_state_machine
```

## 合并前检查

- 前端全套 Vitest 339 个文件，3,233 项通过，11 项按配置跳过。另行启用 `NODAL_SEARCH_BENCH=1` 后，含 1,200 表搜索的文件 12 项通过。第一次全量执行期间改动了迁移证据的推送参数，旧组件与新断言不一致。源码稳定后从新进程重跑通过，未放宽断言或等待时间。
- `cargo test --workspace --locked` 合计 1,500 项通过，45 项默认忽略，含原生桌面 1,021 项通过。再按 CI 分别运行桌面 code-extensions 的代码工作区测试，221 项通过、5 项默认忽略，以及 mac-app-store 的扩展检查，2 项通过。
- 临时容器另行通过 PostgreSQL、MySQL 的结构采集、只读查询、写入回滚、对象目录以及本地云端工作流共 12 项。另跑两库 DDL 刷新和支付订单业务口径复核 4 项。专项执行与工作区用例有重叠，不累加为独立用例数。
- 前端 TypeScript、生产构建、ESLint 与 Stylelint 通过，Vite 仍有部分压缩后分块超过 500 kB 的提示。Rust 格式检查、全工作区 Clippy 和桌面 updater-smoke-test、mac-app-store、code-extensions 三种配置的 Clippy 通过，均使用 `-D warnings`。仓库脚本 Node 3 项、Python 59 项、Mac App Store 静态检查 9 项通过。
- 默认跳过的其他跨平台、外部账号和专用环境用例没有逐项执行。未发布安装包、连接正式云端或向外部代码托管平台写入。
