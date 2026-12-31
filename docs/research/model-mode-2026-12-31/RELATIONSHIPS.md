# 关系写入与撤销验证

[模型评估](README.md) · [验证附录](VERIFICATION.md)

2026-12-31，基于 Nodal Studio 主干 1330ba26 的独立工作树。测试使用合成模型、本地 SQLite 和模拟的桌面调用。这里的删除只涉及模型中的逻辑关系，不会修改源数据库的外键。

## 哪些操作必须失败

| 操作 | 修复前复现或风险 | 现在的约束与证据 |
|---|---|---|
| 进入历史或比较，再回到同一个实时快照 | 仅比较来源、快照 ID 或对象引用会重新接受旧回调 | [应用层测试](../../../apps/frontend/src/App.layouts.test.tsx)复用同一对象进入和退出历史。旧删除回调在历史中、返回后都失败，只有新回调进入平台。另测创建、编辑、忽略、恢复、批次应用和撤销的过期回调。 |
| 删除框打开时，另一个窗口生成新快照 | 只更新最新快照 ID 时，旧删除框仍能保留 | [画布测试](../../../apps/frontend/src/components/SchemaCanvas.relationships.test.tsx)先复现，再验证新快照到达后关闭旧操作。继续查看关系详情，历史和比较模式都不能编辑。 |
| 同一快照中，窗口甲确认删除前，窗口乙编辑了关系 | 删除原先只按来源和关系 ID 定位，能删掉乙刚保存的内容。更新也可能在提交时读到较新的版本 | [存储测试](../../../crates/snapshot-store/src/lib.rs)先复现过期删除。现在编辑和删除都需匹配打开时的版本。乙把内容改回原样，甲的旧操作仍失败，失败不产生同步事件。 |
| 同库两个连接同时更新、删除同一版本 | 先读后写之间另一个写入可能插入 | 在临时 SQLite 文件上，用两个独立连接并发操作。只允许一种意图提交，另一种须返回版本冲突。最终行、返回版本和唯一同步事件必须一致。 |
| 批量忽略，再撤销 | 修复前这两个操作合计新增两条上传事件 | [原有产品契约](../../REMAINING_P2_REVIEW_2026-12-29.md#L39)说明忽略与恢复保留在本机及便携备份中。[批次测试](../../../crates/snapshot-store/src/relationship_batches.rs)验证整个序列新增上传事件为零。确认两条逻辑关系后再修改其中一条，撤销仍保留两条保存事件，并只为未修改项新增一条删除事件。 |

## 写入边界

1. [应用](../../../apps/frontend/src/App.tsx)按快照、模式、历史状态和运行环境区分写会话。[画布](../../../apps/frontend/src/components/SchemaCanvas.tsx)在来源、快照或编辑权限变化时清空编辑草稿、批次管理器、连线和待删除项。相同快照也可以在历史中只读展示。
2. [桌面命令](../../../apps/desktop/src-tauri/src/commands/relationships.rs)使用编辑器看到的版本。读取时一次查询同时取出关系和本地版本，旧库中缺少版本记录的行从零开始。版本仅随桌面编辑数据返回，不写进关系正文、备份或团队模型。新建关系无需旧版本。
3. [存储事务](../../../crates/snapshot-store/src/lib.rs)先取得 SQLite 写锁，再核对来源和当前最新快照。更新与删除还需匹配行版本。状态刷新也要校验旧记录，迟到的刷新不得重建已删除的关系。手动关系写入与同步事件同时提交，事件写入失败则回滚。
4. [批次](../../../crates/snapshot-store/src/relationship_batches.rs)按预览时的请求、模型和版本记录校验提交。撤销时要求调用者处于最新快照，逐项核对写后内容与版本。可以在较新的实时快照中撤销旧批次中仍未变化的项。已修改或删除后重建的项列入跳过清单。重复请求沿用首次结果。

## 有界穷举与复现

批次撤销测试覆盖 2 × 3³ = 54 条路径。初始动作取批量忽略或批量恢复，随后三步各取不操作、单条忽略、单条恢复。写回相同内容仍算一次新决定，对已经不存在的项执行恢复则没有改变。每条路径都验证最终状态、是否应跳过、重复撤销、重放原批准请求和上传队列。

前端定向回归共 28 个文件、229 项通过。存储按下列过滤条件运行 13 项通过，其中 1 项同时覆盖复核缓存与关系校验。以下命令可在工作树根目录重跑关系专项，前端命令仅选取上述回归中的核心文件。

```sh
pnpm --dir apps/frontend exec vitest run src/App.layouts.test.tsx src/App.knowledge-reuse.test.tsx src/components/SchemaCanvas.relationships.test.tsx src/components/relationships/ src/platform/tauri-platform.relationships.test.ts --maxWorkers=3
cargo test --locked --offline -p snapshot-store --lib -- relationship ignored_candidates
cargo clippy --locked --offline -p snapshot-store --tests --no-deps -- -D warnings
```

这些断言覆盖指定长度的操作序列和两连接竞争。它们无法证明任意长度的所有并发交错都正确。已经交给后端的操作按事务执行时的来源、快照和版本裁决。单条忽略与恢复是本地偏好，仍按成功提交顺序生效。这里没有验证真实云服务、用户数据库或旧桌面二进制与新前端混用。
