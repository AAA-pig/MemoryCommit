# v1-core 收敛与阶段汇总

分支：`refactor/v1-core`｜基准提交：`c9f8aa0080e5dac72a1f8c98612a09a8accc5e63`（Increment 1: Supervisor Ledger）

## 已完成任务索引

- **Task A–B**：两阶段遗忘、owner 私聊确认销毁、全存储层残差校验与 `PURGE_INCOMPLETE` 失败闭合。
- **Task C–D**：Bridge 契约锁定、恢复演练、备份重放与墓碑防复活。
- **Task E**：Dreaming 增量归档游标与确定性模型路由。
- **Task F1–F2**：双时间语义、Proposal 修订链、检索评测负例、显式计划跟进与 Bridge 退避。
- **Task F3**：`ConversationArchive` 存储布局守卫（拒绝 `legacy-archive` 写入）、文档对账与契约测试。
- **增量 1（Supervisor Ledger）**：无原文、有界留存（上限 200 条）、只读咨询建议与严格参数校验的 Bridge 观测接口。

## 关键边界与不变量

- **单引擎权威**：TS Core 为正式记忆状态唯一权威，Python 仅作薄宿主。
- **旧归档只读**：`legacy-archive` 禁止写入/追加/清理且无静默回退；历史归档物理清理需另行授权。
- **监督账本脱敏**：仅存机器码、ID 引用、游标与延迟，不存记忆原文或自动改写阈值。
- **硬约束**：不执行 `git push`、变基或合并；不修改 `backups/`、`.temp/`、前端控制台或历史归档。

## 门禁与待办

- **最新基线（Task F3 / 增量 1）**：`tools/check.py` 8 步全过；TS 235 passed（行 92.22% / 分支 80.61% / 函数 88.92%）；Python 69 passed（行 94.87% / 分支 92.17% / `main.py` 100%）。
- **待推进**：增量 2（受控 `EvolutionRequest`）→ 增量 3（本地部署接口端）；后续 `push` 或发版可直接引用本汇总与 `verification.md`。
