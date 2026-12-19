# v1-core 收敛与阶段汇总

分支：`refactor/v1-core`｜基准提交：`4658ac9f5f23e8a473797a3884e2bb6c230b7ba1`（Increment 3: Local Deployment Interface & Offline Calibration Contract）

## 已完成任务索引

- **Task A–B**：两阶段遗忘、owner 私聊确认销毁、全存储层残差校验与 `PURGE_INCOMPLETE` 失败闭合。
- **Task C–D**：Bridge 契约锁定、恢复演练、备份重放与墓碑防复活。
- **Task E**：Dreaming 增量归档游标与确定性模型路由。
- **Task F1–F2**：双时间语义、Proposal 修订链、检索评测负例、显式计划跟进与 Bridge 退避。
- **Task F3**：`ConversationArchive` 存储布局守卫（拒绝 `legacy-archive` 写入）、文档对账与契约测试。
- **增量 1（Supervisor Ledger）**：无原文、有界留存（上限 200 条）、只读咨询建议与严格参数校验的 Bridge 观测接口（`c9f8aa00`）。
- **增量 2（EvolutionRequest）**：`proposed → approved → executed`，owner_dm 授权、scope digest 绑定、单次使用、模型明确拒绝/过期/拒绝状态与 Supervisor Ledger 审计（`608984a`，契约见 `memorycommit/docs/evolution-request.md`）。
- **增量 3（本地部署接口与离线标定契约）**：local-only 存活性/就绪探针、owner_dm 门控只读监督快照、优雅退出与 Python 两阶段离线标定辅助工具（`4658ac9`，契约见 `memorycommit/docs/local-deployment-interface.md` 与 `memorycommit/docs/offline-calibration-contract.md`）。

## 关键边界与不变量

- **单引擎权威**：TS Core 为正式记忆状态唯一权威，Python 仅作薄宿主与辅助数学校验，不自动调参。
- **旧归档只读**：`legacy-archive` 禁止写入/追加/清理且无静默回退；历史归档物理清理需另行授权。
- **监督账本脱敏**：仅存机器码、ID 引用、游标与延迟，不存记忆原文或自动改写阈值。
- **前端暂缓**：前端控制台目录与契约包已清理并暂缓搭建。

## 门禁与后续计划

- **最新基线（P0-A 可恢复验证清除 + archive 原子性 close-out）**：`tools/check.py` 8 步全过；TS 252 passed（行 91.73% / 分支 80.04% / 函数 88.79%）；Python 77 passed（行 94.84% / 分支 91.44% / 合并 93.95% / `main.py` 100%）。
- **发版与 Push 后动作**：推送 `refactor/v1-core` 分支与大版本 Tag（`v1.0.0`）；Push 后基于无原文监控统计开展全量参数筛查与回灌（`offline_calibration.py` 仅输出建议，不自动改写默认值）。
