# v1-core 收敛与阶段汇总

分支：`refactor/v1-core`｜基准提交：`608984ae265a9069ac2458bc427286bae5d416bb`（Increment 2: Scoped EvolutionRequest）

## 已完成任务索引

- **Task A–B**：两阶段遗忘、owner 私聊确认销毁、全存储层残差校验与 `PURGE_INCOMPLETE` 失败闭合。
- **Task C–D**：Bridge 契约锁定、恢复演练、备份重放与墓碑防复活。
- **Task E**：Dreaming 增量归档游标与确定性模型路由。
- **Task F1–F2**：双时间语义、Proposal 修订链、检索评测负例、显式计划跟进与 Bridge 退避。
- **Task F3**：`ConversationArchive` 存储布局守卫（拒绝 `legacy-archive` 写入）、文档对账与契约测试。
- **增量 1（Supervisor Ledger）**：无原文、有界留存（上限 200 条）、只读咨询建议与严格参数校验的 Bridge 观测接口。
- **增量 2（EvolutionRequest）**：`proposed → approved → executed`，owner_dm 授权、scope digest 绑定、单次使用、模型明确拒绝/过期/拒绝状态与 Supervisor Ledger 审计。
- **增量 3（本地优先部署接口）**：local-only liveness/readiness probes、owner-gated structured supervision snapshot、owner-gated graceful shutdown；无网络监听、无实际 deploy 写入。
- **离线校准合同（Python 辅助数学）**：`offline_calibration.py` + `docs/offline-calibration-contract.md`，两阶段（injection budget → cooling）advisory-only; zero-leak/zero-resurrection 硬约束、train/val、plateau 与 content-free buckets。

## 关键边界与不变量

- **单引擎权威**：TS Core 为正式记忆状态唯一权威，Python 仅作薄宿主和离线辅助计算，不自动调参。
- **旧归档只读**：`legacy-archive` 禁止写入/追加/清理且无静默回退；历史归档物理清理需另行授权。
- **监督账本脱敏**：仅存机器码、ID 引用、游标与延迟，不存记忆原文或自动改写阈值。
- **EvolutionRequest**：request → approve → execute；requestId 单次、不可继承；管理员聊天语句不是授权；不匹配 scope digest 即 rejected。
- **本地接口**：只走本机 stdio bridge；probes 无原文；supervision snapshot 需 owner_dm；graceful shutdown 仅由 owner 发起。
- **硬约束**：本轮不执行 `git push`、变基或合并；不修改 `backups/`、`.temp/`、前端控制台或历史归档；版本 tag 需另获明确授权。

## 最新门禁基线

- `tools/check.py`：8 steps 全过。
- TS：**242 passed**（行 91.77% / 分支 80.03% / 函数 88.80%）；Python：**77 passed**（行 94.84% / 分支 91.44% / 合并 93.95% / `main.py` 100%）。
- 详见 `verification.md` 的「Final increment」节。

## Post-push full parameter screening plan（尚未执行；需先明确批准 push/tag）

1. **冻结**：push 并打 tag 成功后记录 commit SHA/tag、构建产物、配置快照哈希；先跑 CI 全量 gate；不在此轮改任何默认值。
2. **内容-free 数据集**：只从评估结果／Supervisor Ledger 取数值 aggregates；按会话/日期哈希分组 train/validation（同场景不跨 split），附 `leakCount`、`resurrectionCount`、`repeatHits`、`degradedCount`、`latencyP95Ms` 等 buckets；禁止 raw text/query。
3. **Stage A 注入预算**：枚举 `(slots,totalChars,perItemChars)`；任何 split 中 `leakCount>0` 或 `resurrectionCount>0` 的候选直接淘汰；按 validation hit-rate 做 plateau，选取 plateau 中最低预算的候选并冻结。
4. **Stage B 冷却时长**：仅评估 `budgetId` 等于 Stage A 选择的候选；同样的零泄漏/零复活硬约束、同一个 train/validation split 与 plateau epsilon；plateau 内选最大 cooldown。
5. **输出**：保存 `inputSha256`、候选/淘汰数、plateauIds、选中参数；运行 `python offline_calibration.py --input <json>`，结果 `advisoryOnly:true`、`applied:false`，无自动写入。
6. **变更控制**：审查后如需应用，另开 Scoped EvolutionRequest（scope 仅限所选参数）→ owner 批准 → execute；当前 `execute` 也只记录协议，实际 deploy 仍属下一层。
7. **回滚/监测**：保存旧参数与指标快照；按 content-free buckets 监控 leak、resurrection、degraded、latency、repeat；出现零泄漏回归立即回滚并停止筛选。Gate/tombstone/audience/persistence 阈值不在筛选范围。

## Post-push 参数盘点 checklist（待执行）

- [ ] 冻结 SHA/tag 与 CI 8-step 结果；确认 push/tag 已有明确批准。
- [ ] 记录当前 injection defaults：slots=4 / maxChars=420 / per-item=80 / cooldown=25min。
- [ ] 盘点相关 env：`JJ_MEMORY_INJECT_SLOTS`、`JJ_MEMORY_INJECT_MAX_CHARS`、`JJ_MEMORY_INJECT_COOLDOWN_MINUTES`、`JJ_MEMORY_RETRIEVAL_EVAL_SAMPLE`、`JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS`、`JJ_MEMORY_DREAM_INTERVAL_MINUTES`、`JJ_MEMORY_AUTO_SINK_EVERY`、`JJ_MEMORY_TS_TIMEOUT`、`JJ_MEMORY_TS_LOCAL_TIMEOUT_MS`、`JJ_MEMORY_TS_RETRY_BACKOFF_SECONDS`。
- [ ] 检查这些参数是否仅影响排序/注入预算而不绕过 constitution、tombstone、storage registry、audience/leak、单次 EvolutionRequest 约束。
- [ ] 导出 train/validation 的 content-free aggregates（无原文/查询；固定 datasetId 与 hash）；确认硬约束零容差。
- [ ] 运行 Stage A；保存 plateau 证据和淘汰原因；冻结 selectedBudgetId。
- [ ] 仅对冻结的 budgetId 运行 Stage B；保存 plateau 与最终建议。
- [ ] 人工审查（owner）；需要应用时单开 EvolutionRequest scope 审批；不接受自由文本授权。
- [ ] 记录回滚快照与监控 buckets；不触碰备份/历史归档，不自动调参。
