# v1-core 收敛与阶段汇总

分支：`main`（历史收敛基线 `refactor/v1-core` @ `4658ac9f`）｜当前代码基线：`0cc173a`（Harness 阶段规格以对话归档为准）

## 已完成任务索引

- **Task A–F3 & 增量 1–3**：两阶段遗忘、Bridge 契约与恢复防复活、Dreaming 游标、双时间与布局守卫、Supervisor Ledger（`c9f8aa00`）、EvolutionRequest（`608984a`）、本地部署探针与离线标定契约（`4658ac9`）。
- **P0-B**：单库 `StorageLayout` 物理路径隔离、托管产物清理与范围收口已验收（未提交/未推送）。
- **Task B Stage 1 / 1.5（设计已验收，未切流）**：单库 `memory.sqlite3` 分表；`secure_delete=ON` 回读与 `VACUUM INTO` 校验；恢复先过滤后写入（防复活）；群聊 7 天留存、历史 `summary` 丢弃与 UTF-16 `evidenceSpan` 校验；Stage 2 白名单已锁定。

## 关键边界与不变量

- **单引擎权威**：TS Core 为唯一状态权威，Python 仅作薄宿主与校验。
- **旧库与调参隔离**：`ledger.db` 只读封存（零 `ATTACH`/迁移/清理）；调参严格按 `~/Desktop/MemoryCommit_Tuning_TODO.md` 在建库与基线锁定后启动。
- **脱敏与前端暂缓**：监督账本不存原文；前端控制台暂缓。

## 门禁与后续计划

- **最新门禁**：`tools/check.py` 8 步全过；TS 313 passed（92.15% / 79.77% / 89.59%）；Python 96 passed（92.88% / 88.46% / 91.69%）。
- **下一步**：执行 Task B Stage 2 白名单内 Schema / Dry-Run / Retention Plan 与单测 → 重跑全量门禁验收 → 再评估 Stage 3 切口与调参。
