> 2026-12-19 Task F3 reconciliation: numbers/counts in the historical sections below are checkpoints from earlier rounds; the current baseline is the Task F3 section at the end of this file.

# 验证记录 — TS Core 单引擎收敛（2.0.0）

日期：2026-12-17（Asia/Taipei）
阶段：从「Python 旧 Ledger + Python memory_core + TS bridge 试接」收敛为只保留 TS Core 的
唯一引擎；Python 只剩 AstrBot 必需薄宿主。

## 结果

| 检查 | 结果 |
|---|---|
| `cd memorycommit; npm run typecheck` | 通过 |
| `npm run build` | 通过（`dist/bridge/cli.js` 已重建） |
| `npm test` | **152 passed / 0 failed** |
| 全量 Python `pytest -q` | **55 passed** |
| Python 源码覆盖率（main + bridge + integration） | **96.04% 行** / 92.93% branch / 95.24% combined（1061 stmts, 42 miss） |
| TS 源码覆盖率（dist JS，排除 tests/scripts） | **91.28% 行** / 75.39% branch / 85.57% funcs |
| main.py 门禁 | **100%**：47 stmts / 0 branch / Miss 0 |
| `python tools/coverage_check.py` | 全部门禁通过（Python ≥90 行 + main 100% + TS ≥90 行） |
| `git diff --check` | 通过 |
| 所有文本文件行尾 | LF，CR=0 |

覆盖命令（完整权限，venv）：
`$py tools/coverage_check.py`（里面会跑 `coverage run --branch --source=. -m pytest -q`、main.py 100 门禁、SOURCE JSON 检查，以及 Node `--experimental-test-coverage` 的 TS 源行 ≥90 检查）
也可以单跑 TS：`cd memorycommit; npm run test:coverage`

## 删旧 / 收敛（已实际删除）

- 删除旧 Python 引擎：`ledger.py`、`ledger_*.py`（11 个）、`adapter.py`、`memory_commands.py`、
  `persona_cmd.py`、`sink.py`、`memory_core/`（Python V1.1 子系统）、`uv.lock`。
- 删除旧 docs（4 个）、旧 tools 脚本、旧 tests（约 100 个文件）与 fixtures。
- git status：**96 个 tracked 文件 D**；剩余 tracked 修改为 README.md / conftest.py / main.py /
  metadata.yaml / pyproject.toml（加 CHANGELOG.md / .gitignore 清理）。
- 新增（untracked）：`memorycommit/`、`ts_core_bridge.py`、`ts_core_integration.py`、
  `tests/test_ts_core_bridge.py`、`tests/test_ts_core_bridge_plugin.py`、`tests/test_package_import.py`、
  `tools/coverage_check.py`。
- **只有一个引擎**：main.py 不再 import / 调用旧 Ledger 或 Python memory_core；
  `memory_core` 目录不存在；`grep ledger` 仅剩历史文档/说明中说明被删除的内容。
- `main.py` 从 42k 减到约 3.8k、65 行（只注册命令/工具/hooks，不做逻辑）。
- 数据目录：`D:\jingjingMemory\legacy-archive` 只读未动；2026-12-17 已把 ledger 真实迁入 `D:\jingjingMemory\active\state.json`（见文末迁移节）。
- 旧数据/旧 DB 未删；只删源码和工作树里的旧实现。

## 回滚

- 改动前完整源文件快照：`backups/pre_ts_convergence_20261217_1930.zip`（1.39 MB，277 entries，
  sha256=4331b9476d52f38d9d61d6d54adb519ce4628be52d804fbf05b711d2c642317a）。
- 修复前 git HEAD 仍在：`git log -1` → d044d84；可用 `git diff` 查看删除/修改。
- 回滚 = 解压快照或 `git checkout d044d84 -- <old path>`；旧数据另存，不受影响。

## 本轮新增的 TS/宿主测试

- TS 新增 `src/tests/unit/search.test.ts`（确定性检索 + suppression/status 过滤）与
  bridge 新 ops 测试（search/get_source/list_sources/persona_*），此前为 106 个 TS 测试。
- 本轮（维护功能）新增 `src/tests/unit/maintenance.test.ts` 9 条：BM25、30 天半衰期、working memory、冲刷、
  auto-sink、JSONL 备份 → 合计 **127** 个 TS 测试；Python host 增 2 条 → **35 passed**。
- Python 换新：`tests/test_package_import.py`（包相对导入）、`tests/test_ts_core_bridge.py`
  （真实 Node bridge 端到端 + source/context 映射）、`tests/test_ts_core_bridge_plugin.py`
  （薄宿主 / 新命令 / hooks / 错误吞咽），共 **35 passed**。
- 旧系统测试随旧系统一并删除（它们只覆盖已删代码，无意义）。

## 当前诚实状态

- 千问小模型未部署：`health.leakCheckerHealthy=false`。**验收修正后** request-side owner_dm 仍按 audience 注入；candidate-output 只跑 deterministic 并标 degraded，不再是“无模型就绝对不注入”。
- 旧 Python 的 BM25 / 工作记忆 / 信息冲刷 / 自动沉淀 / 备份 JSONL 已在 TS 重做（见下节）。
- L-A..L-H 迁移模块已就绪；2026-12-17 已真实导入 `jingjing-memory/ledger.db`，见文末。
- R13 独立蕴含复核 / R17 微调 taint 未做流水线（Lean 范围注明）。
- 手维护逐文件哈希清单已移除（容易随内容漂移）；如需校验，CI 重新生成，不在仓内手改。


## 维护功能（旧 BM25 等 TS 重做）

- `src/core/search.ts`：BM25 k1=1.5,b=0.75 + 30 天半衰期（访问数对数级拉长，最多 5x）；
  中文双字滑窗；搜索会 touch accessCount/lastAccessSeq，并记 accessLog。
- `src/core/working-memory.ts`：默认容量 3；tier1 + 最近 3 天 hit≥2 的 tier0 按 activation 排名抢座；
  `/记忆 容量 [N|确认]` 查看/换班。CoreState 新增 eventSeq / workingCapacity / accessLog。
- `src/core/flush.ts`：retentionIndex、flushPressure（FLUSH_K=6）；pressure≥1 才处理，
  一次一级：tier1→0，tier0→archived；corePinned 才受保护（importanceHint 不做硬规则）。
- `src/core/auto-sink.ts` + MemoryCore.autoSink：摘要索引（experience，autoSink=true，重要性提示 0.45），
  cursor 按会话记在 meta；注入排除在 search/egress/Dreaming/working/flush 之外。
  自动触发：`JJ_MEMORY_AUTO_SINK_EVERY=N`（每条 assistant reply 计数），或 `/记忆 沉淀`。
- `src/core/backup.ts`：JSONL header/state/eof + sha256；`/记忆 备份 [文件名]` / `/记忆 导入 <文件名>`
  （BACKUP_DIR=DATA_DIR/backup）。
- 未恢复旧 Python 引擎；所有实现和测试都是 TS。


## 2026-12-17 真实 legacy-ledger 迁移（runId=legacy-ledger-20261217-v1）

- 来源：`D:\jingjingMemory\legacy-archive\jingjing-memory\ledger.db`（只读，迁移前后 sha256 均为 `9335A9AE…525CAE`）。
- 初始结果：legacy rows 1077 → items **1076**（1071 memory + 5 profile）。随后按 L-H 把 181 条旧 auto_sink 改为 **non-MemoryItem legacySummaryViews**（2026-12-17 L-H rebuild）：
  最终 items **895**（全部 candidate，L-B 833 / anchored 62）、summary views **181**、sources 61、tombstones 1、persona_self 5。
  `unaccountedCount=0`；`eventSeq=1093`；selfCheck ok。旧 state 备份在 `active/logs/state-before-lh-reclassify-20261217.json`。
- metadata 保留：autoSink 181、importanceHint/corePinned 128、workingTier=1 147、accessCount/lastAccessSeq/createdSeq、legacyTags（检索也会用）。
- 唯一 denied 内容 m222 从 commit_row 历史恢复文本后生成 `legacy_denial` tombstone（m783 的撤销否认按 latest memory_status 视为 active，仅保留作历史）。
- 5 条旧 core_rule(self) → persona_self；旧的 profile 5 条 → candidate kind=profile（private→D0）。
- active 文件：`D:\jingjingMemory\active\state.json`（6,270,453 B，L-H 重分类后；sha256 `ded93964…511a940`）；audit: `D:\jingjingMemory\active\logs\legacy-ledger-20261217-v1.report.json`。
- 重复同 runId 为 no-op。`bilibili_ai_bot` / `companion-946` 旧档未迁。
- [已被 2.0.0 验收修正取代] 迁移实现：`src/migrate/legacy-ledger.ts` + `legacy-ledger-runner.ts`；新增 2 条 TS 测试（127 passed）。

## 补回旧入口：链 / 访问 / 自检（2026-12-17）

- `/记忆 链 [N]` → `MemoryCore.getCommitLog`：最近提交回执 receipts + rejections（只读，按时间倒序）。
- `/记忆 访问 [N]` → `MemoryCore.getAccessSummary`：按 accessCount 排行，迁移带入旧 access_count。
- `/记忆 自检` 现在除 bridge health 外，还跑 `MemoryCore.selfCheck`：orphanSourceRefs / invalidEvidenceSpans / orphanAccessLogEntries / auditUnaccounted / eventSeqAtLeastMaxCreatedSeq。
- [已被 2.0.0 验收修正取代] TS 测试 127 passed，Python host 35 passed；新增 1 条 TS view 测试 + 1 条 host fake bridge 测试。

## 本地模型部署接口（不实际部署）

- [已被 2.0.0 验收修正取代] `health` 新增 `leakCheckerConfigured`：区分未接与接了不健康；`leakCheckerHealthy` 仍是唯一注射开关。
- 新增 `scripts/check-local-model.mjs`（`npm run local-model:check` / `:smoke`）与 `config/local-model.env.example`；部署步骤在 `docs/local-model-deploy.md`。
- [已被 2.0.0 验收修正取代] 没设置 `JJ_MEMORY_TS_LOCAL_ENDPOINT` 时不发任何网络请求；当前仍 fail-closed，注入 0。
- [已被 2.0.0 验收修正取代] TS 测试增至 127 passed（新增 configured/unhealthy 区分测试）。

## 线索 / 联想图谱迁入（2026-12-17）

- 从 legacy ledger 只读提取 `clue` 1514、`memory_clue` 4543（L-H 后）、`memory_link` 17163 条；按 migration report 的 primaryKeyMap 映射到 TS item id，写入 `state.legacyClueGraph`。
- `src/core/clue-graph.ts`：query→clue→memory 的 IDF 线索加权（稀有线索高；高频线索压到 0.1 附近）；`memory_link` 双向展开，最多 2 跳，0.35 / 0.175 递减。
- search hit 带 `match`（direct / direct+clue / clue / graph）与 clue 字段；线索命中不绕过 status / suppression / expiry / autoSink 过滤。
- 旧 autoSink 仍不进搜索；线索图 1514/4543/17163（L-H 后；原 4866 中 323 条属于 L-H 条目，随重分类移除）。
- [已被 2.0.0 验收修正取代] TS 测试 127 passed。

## 补回 /记忆 导出 与 /记忆 唤起 预览（2026-12-18 前）

- `/记忆 导出 [文件名]` 把 `bridge.list_items` 导出为 Markdown 到 `DATA_DIR/exports`，同名不覆盖、拒绝路径分隔符。
- `/记忆 唤起 <query>` 只读搜索预览；search hit 显示 `match`（direct / direct+clue / clue / graph）与 clue。（2026-12-17 验收修正后 owner_dm 无模型仍可注入。）
- [已被 2.0.0 验收修正取代] Python host 测试增至 35 passed（新增 export/awaken 测试）；TS 仍 127 passed。

## 路径统一到 D:\jingjingMemory（2026-12-17）

- 唯一默认根：`D:\jingjingMemory`（`JJ_STORAGE_ROOT`）；新库为 `D:\jingjingMemory\active\state.json`。
- 旧库 `D:\jingjingMemory\legacy-archive` 仅只读；`legacy-ledger` 读取映射不变。
- Python `DATA_DIR` 默认从 `~/.local/share/jingjing-memory` 改为 `D:\jingjingMemory`：`owners.json`、`backup/`、`exports/` 均在根内。
- 修正隐藏冲突：TS `JJ_MEMORY_DIR` 不再改写 legacy 路径（改用 `JJ_LEGACY_JINGJING_DIR`），避免该 env 被误当旧库路径。
- [已被 2.0.0 验收修正取代] TS 测试 127 passed（新增 layout 回归测试）；Python 35 passed。

## LLM 旧工具 + 注入预算/冷却 + L-H 重分类（2026-12-17 续）

- main.py 重新注册旧 6 LLM tools：memory_write/search/forget/deny/profile/persona；memory_write→同一 commitProposal 闸；memory_forget 写 tombstone+purged；memory_deny→contested（搜索×0.3，proactive 过滤）；memory_profile→candidate kind=profile；memory_persona 只列 self、写操作安全拒绝（模型不能自改）。
- `MemoryCore.forgetItem/denyItem` + bridge `forget_item/deny_item` 新增；main 仍 62 行。
- 注入预算：`src/core/gate-egress/injection-budget.ts`；每轮 slots 4 / max_chars 420 / 每项 80 字 clip；25 分钟冷却存在 `state.injectionRecency`（重启保留）；`bridge.egress` 现在真的返回 promptBlock（之前漏了），并保持 itemIds 搜索排名顺序。
- Python 实测：tools/tune_injection_budget.py 200 条真实历史 user 消息；3槽420只均238字，4槽420均321.5字/p95355/满槽100%/top1 100%；采用 4/420。详见 docs/injection-budget-tuning.md。25min 未实测，仅可配置初值。
- L-H：extractor 设 isMachineSummary←auto_sink；重建后 items 895（全部 candidate、L-B 833/anchored 62）、legacySummaryViews 181、sources61、tombstones1、persona5、eventSeq1093、clue 1514/memory_clue 4543/links17163。旧 state 备份 active/logs/state-before-lh-reclassify-20261217.json；最终 state sha ded93964…511a940。
- [已被 2.0.0 验收修正取代] 测试：TS 127 passed；Python host 35 passed；main.py 47 stmts /100% branch coverage；

## 全项目单元覆盖率提升（2026-12-17）

- 新增 `tests/test_ts_core_bridge_surface.py`（bridge 所有便捷包装方法、超时/退出/错误分支）与覆盖补充测试（owners 文件、文本格式化、persona/memory_command 边界、旧工具异常与验证分支），Python 测试 18 → **35 passed**。
- Python 源码（`main.py` + `ts_core_integration.py` + `ts_core_bridge.py`）：行覆盖 637/808 → **808/808 = 100.00%**；branch 96.32%；coverage.py combined 99.07%。
- TS 源码（编译后 dist JS，排除 `dist/tests/**` 与 `scripts/**`）：**line 91.82% / branch 74.52% / funcs 86.23%**（Node `--experimental-test-coverage`）。
- 门禁从“仅 main.py 100%”扩为：**Python 源码行 ≥90% + TS 源码行 ≥90% + main.py statements/branches 100%**。
  `tools/coverage_check.py` 一次跑完两种覆盖率；Node gate 也做成了 `npm run test:coverage`。
- 为让 coverage_check 的 Python→Node 子进程写测试 temp，把 Node 的 TEMP/TMP 指到工作区 `.temp`（系统 TEMP 经该链路会 mkdtemp EPERM）。


## 2026-12-17 安全复核修复（review regressions）

- `ts_core_bridge.py` 补回 `forget_item` / `deny_item` 包装，真实 Node bridge 回归验证 `memory_forget` / `memory_deny` 可用。
- AstrBot assistant Source ID 追加 `:assistant`，同一事件的 user/assistant 两条 Source 不再撞 ID，回复可落链。
- Python evidence offset 改用 UTF-16 code-unit 长度（`_utf16_len`），含 emoji 的原文可过 evidence guard。
- `addTombstone` 按 content hash 清退现有条目并走 StorageRegistry cascade purge（clue graph、accessLog、injectionRecency、confirmation queue、snapshots 等）；`forgetItem` 复用该路径；旧 pending confirmation 不会复活已遗忘条目（approve 另加 target 必须 pending_confirm 的防御检查）。
- `importBackup` 合并当前墓碑/suppression 后过滤被 block 的旧条目，返回 `blockedByTombstone`；旧备份不能撤销删除。
- `JsonFileStore` 加跨进程 `.lock` 文件锁，每次 transact 在锁内重读盘上最新 state；`read()` 按 mtime/size 刷新。双 bridge 不再丢写。
- [已被 2.0.0 验收修正取代] - `on_llm_response` 在写 assistant Source 前用上轮 allowedItems + candidateOutput 调 `bridge.egress`；`candidateAllowed=false` 时把 `resp.completion_text` 改写为 safeResponse 再落链；egress 抛错时 fail-closed 写安全文本。
- `JsonFileStore.open` 无 layout 时也 `assertWritableStoragePath`，CLI 不能写 legacy-archive；`handle_request` 写入 `_event_message_id`，提案时 message_id 或正文不匹配直接拒绝，旧消息不能再借上轮 Source。
- [已被 2.0.0 验收修正取代] - 新增 TS 回归 `src/tests/unit/security-regressions.test.ts`（5 条）与 Python 端到端 `tests/test_review_regressions.py`（9 条），另有 egress 异常 fail-closed 回归 1 条。
- 复核后：TS **132 passed**，Python **45 passed**；Python 源 line **99.53%** / branch 96.13% / combined 98.68%（851 stmts, 4 miss）；TS line **91.97%** / branch 74.83% / funcs 85.56%。`tools/coverage_check.py` 通过。
- 真实 `D:\jingjingMemory\active\state.json` 未修改（sha256 `ded93964…511a940` 未变）。


## 2026-12-17 复核修复第二轮（宿主入口补齐）

- `handle_request` 每 5 分钟（按 state path 节流）自动调用 `expire_confirmations` 与 `expire_hypotheses`；新增 `expire_hypotheses` bridge op。
- `确认 <queueId>` 支持 `/记忆 批量确认 <id1,id2>`；新增 `approve_confirmations` bridge op，继续沿用 Core 的高影响整批拒绝规则。
- 新增泄漏阻断列表 `/记忆 误报`（`list_leak_blocks`）和 `/记忆 误报 <passageKey> [说明]`（`request_false_positive_review`）；候选回复被阻断时记下 passageKey。
- 新增 `/记忆 旧档 <关键词>` → `legacy_search`（对 `jingjing-memory/ledger.db` 只读调用 `readLegacyLedger`）；实测 223 条命中且旧 DB sha256 前后一致。
- 角色扮演持久状态：`state.meta[roleplay:<session>]`；`/记忆 扮演 进入|退出` 控制，开启后 user/assistant Source 均为 `frame=roleplay`、`isRoleplaySegment=true`，新 bridge 进程也能看到。
- 迁移审计不再写死 `unaccountedCount=0` / `accountedCount=legacyCount`：由 `primaryKeyMap`、excluded 与 converted tombstone ID 实际计算；这抓出了 denial→tombstone 行原先未入任何 bucket 的真实计数错误并已修正。
- `DerivedLayer` 不再一律 `residualMatches=0`：confirmation-queue 对 diff.after 与证据 quotedText 做 salted hash 实际扫描。仅存不透明 id/digest 的层仍无正文可匹配。
- 本轮：TS **133 passed**，Python **47 passed**；Python 源 line **97.80%** / branch 93.90% / combined 96.80%（954 stmts, 21 miss）；TS line **91.62%** / branch 74.92% / funcs 85.12%。`tools/coverage_check.py` 通过。


## 2026-12-17 Dreaming 自动周期调度（本地模型可选）

- `MemoryCore.runDreamingCycle()`：模型健康且已配置时才运行；先 `captureSnapshot`（small maxItems 20 / large 60），把这一份冻结快照交给 `QwenLocalModelClient.runFencedJsonTask`，strict JSON schema（proposals 数量≤budget，evidence 只允许 sourceId+quotedText），解析为完整 offsets 后全部走既有 `commitProposal`。
- `DreamingCycleGuard` 实际用于预算：small 30 proposals / 120s / 6000 tokens，超过任一项立即 `budget_exceeded` 且不提交任何提案；模型输出 quote 不匹配则 rejected，不留部分 item。
- 自动调度：`handle_request` 的 5 分钟 housekeeping 调 `dreaming_tick`；`JJ_MEMORY_DREAM_INTERVAL_MINUTES` 默认 360（>0 时启用），`JJ_MEMORY_DREAM_CYCLE` 默认 small。上次尝试时刻存于 `state.meta['dreaming:lastAttemptAtUtc']`（重启保持）；同一时刻不会重复，force 可强跑。
- 无本地模型 / 模型不健康：`skipped_model_unavailable` / `skipped_model_unhealthy`，不发网络请求、不写 meta、不制造记忆。没有请求活动时不会跑（不是独立 cron）。
- 手动：`/记忆 做梦 [small|large]`；`/记忆 状态` 不变。
- [已被 2.0.0 验收修正取代] 测试：新增 `src/tests/unit/dreaming-cycle.test.ts` 5 条（成功、坏 quote、预算超、无模型 no-op、节流/force）；TS **137 passed**，Python **48 passed**。
- 覆盖率：Python line **97.04%** / branch 93.20% / combined 96.05%（980 stmts, 29 miss）；TS line **91.48%** / branch 74.49% / funcs 85.27%；`tools/coverage_check.py` 通过。


## 2026-12-17 长期检索质量评测脚本（retrieval-eval/v1）

- 新增根模块 `retrieval_eval.py` 与文档 `memorycommit/docs/retrieval-eval.md`。每次把 state 复制到临时目录，`search` 带 `touch:false`，并比较运行前后原 state SHA-256，stateUnchanged 必须 true。
- 自动 self-recall 抽样按 item id 哈希稳定取 30 条（env 可调）：query=item.content，expected=item.id；产出 Recall@5/10、top1、MRR、mean/p95 latency；结果追加 `evaluation/retrieval-eval.jsonl`，latest 保留每条 case。
- 支持人工 golden：`evaluation/golden_cases.jsonl`，每行 `{query, expectedItemIds, note}`，分 golden 指标组。
- 自动调度：`handle_request` 的 5 分钟 housekeeping 检查 `JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS`（默认 24；0 关闭）；到期用 `asyncio.create_task(asyncio.to_thread(...))` 后台跑，不阻塞回复；按 jsonl mtime 节流并进程内防重入。无请求不会跑。
- [已被 2.0.0 验收修正取代] 测试：`tests/test_retrieval_eval.py` 2 条（状态不变+golden+趋势、housekeeping 调度节流）；TS 137 passed、Python 50 passed；Python line 96.00%/branch 92.49%/combined95.11%；TS line91.48%/branch74.49%/funcs85.27%；coverage gate 通过。
- 真实 state 副本 smoke：30 条 self-recall top1=100%、MRR=1.0、mean=151.17ms、p95=179.65ms；state hash 不变。注意 self-recall 是回归基线，不代表真实满意度。


## 2026-12-17 验收修正 A–J（真正召回、去掉反向闸与 tautology）

- A/B `egress-pipeline.ts` + `ts_core_integration.py`：request-side 只看 audience，不再被 leakCheckerHealthy 全关；owner_dm 无模型可注入。candidateOutput 只检查 audience 判为 withheld 的 restricted item（只存 withheld ids 在 `_last_egress`）；owner_dm 不再改写自己的注入记忆；group 等受限 audience 的 withheld echo 才阻塞，safeResponse 改中文。
- C `leak-checker.ts`：indirect 正则必须与 restricted item 有 literal anchor（共享 4-gram / token）才生效；无 item/无内容重叠不误拦。新增 50 条良性中文回复 precision 回归；20 条间接 hints 仍需 anchored 才命中。
- D `main.py` + `ts_core_integration.py`：memory_propose / memory_write / memory_profile 必须带 quote；quote 必须为当前 source rawText 的 verbatim substring，用 UTF-16 offset 生成 span，禁止 implicit full-message span。
- E `audience-policy.ts` + `egress-pipeline.ts`：candidate 只准 owner_dm 注入并渲染 `[unconfirmed]`；受限 audience 的 candidate 一律 withheld，active D3 仍可过。
- F `store/db.ts`：`legacyClueGraph` 改内容寻址 cold sidecar + digest 引用（主 state 不再每 turn 序列化 3MB graph；单文件旧 state 兼容读取并自动外置）；`writeFile→fsync→rename→dir fsync`；写后 stat cache 同步不再 reset；新增 2000-item bounded test + beforeRename crash 测试。
- G `retrieval_eval.py` + housekeeping：self-case 改名为 `selfEcho`（只报 top1/MRR/latency，不称 Recall）；golden 才报 Recall/MRR；自动 24h 调度仅在 golden_cases.jsonl 有有效 case 时才排程。
- H `ts_core_integration.py`：group 非 owner 参与者消息/assistant 回复默认不记录；`JJ_MEMORY_RECORD_GROUP=1` 显式 opt-in。
- I：删除 dead `loadPolicyDefaults` + `config/policy.defaults.json`（DEFAULT_POLICY 为唯一源）；删除手维护 sha256 manifest 引用；strip `pytest.ini` / `memorycommit/.gitignore` 的 BOM；修 README 旧 35→实际 53 测试数。
- J `local-model-client.ts`/`cli.ts`：`JJ_MEMORY_TS_LOCAL_TIMEOUT_MS`，默认 6000ms（3×6s<20s bridge timeout）；Dreaming token estimate 改 CJK 逐字≈1 + 非CJK ceil(len/4)，测试覆盖。
- 最终测试：TS **142 passed**、Python **53 passed**；Python 源 line 95.98%/branch92.50%/combined95.09%（1046 stmts, 42 miss）；TS line91.37%/branch74.47%/funcs85.59%；`tools/coverage_check.py` 通过。


## 2026-12-17 Round-2 harness 验收修正（owner / legacy promotion / precision / sidecar / degraded / spec）

- A：`is_owner` 对任何含 GroupMessage 的 UMO 永远 false；`memory_command` 也按 session_id 拒绝 group。owner 命令/LLM 工具 private-chat only；group handle_request/response 与 opt-in source recording 保持。
- B：Core `promoteCandidatesToActive` 单事务 candidate→active，skipped reason、注入 clock updatedAtUtc、`promotionAudits`（actor/count/itemIds）；`selectLegacyImportCandidateIds` + `scripts/promote_legacy_candidates.mjs`（--dry-run、路径护栏）。
- C：long_substring 10/8；CJK distinctive_token 删除；单 4-gram 仅作 indirect anchor；50 条不重复 precision cases（30 benign-unanchored / 10 benign-single-shingle / 10 echo-conservative）覆盖 peanut/stress/English；must-block probes 保留。
- D：missing/digest-mismatch sidecar 抛 `ColdClueGraphUnavailableError`（path+digest+importBackup JSONL recovery）；hot rename 后清理 >60s 旧 sidecar（exclude current）；live-scale 1500/4000/15000 inline graph test（before 1577976 B → after 1088 B）。
- E：response egress degraded 同 UMO 10min 一次 warning（内存 map）；_status_text 本地模型 state（未接入（注入照常；候选回复检查=仅确定性规则））；/记忆 唤起 文案只读预览不注入。
- F：spec Egress 规则按现实改写；adapter owner/fail-closed 文本、README 147、verification superseded 前缀、CHANGELOG superseded 后缀。grep 指定旧词已无未标记的错误断言（32 hits 全为正确新语义或已标 superseded 的历史日志）。
- 最终：TS **147 passed**（+5），Python **55 passed**（+2）；Python line96.04%/branch92.93%/combined95.24%（1061 stmts, 42 miss）；TS line91.37%/branch74.99%/funcs85.69%；coverage gate pass。
- live copy verification（.temp/promote_verify，删后）：dry-run selected=895；real promoted=895 skipped=0；active=895 candidate=0 eventSeq=1093；graph 1514 clues /4543 memoryClues /17163 links，reopen hydrated；hot 6270453→2090267 B；sidecar state.json.clue-<digest>.json 3047878 B；owner_dm promptBlock 无 [unconfirmed]；原 state hash 仍 ded93964…511a940。


## 2026-12-17 Round-3 harness 验收修正（promotion pin / precision / English token / flush guard / hot-scale）

- A：`promoteCandidatesToActive(..., { pin: true })` 给 promoted items 置 `corePinned=true`，`promotionAudits[].pinned` 记录数；CLI 打印 pinned=；默认（pin omitted）corePinned 不变；128 pre-pinned live 项仍 corePinned；commitProposal / forgetItem 不受 corePinned 阻挡。
- B：50-case 测试改名并改为 10 条真实 single-shingle（严重过敏×5、花生严重×5），每条恰好 1 个 4-gram + 恰好 1 个 indirect.*；stress/English negative 和 must-block 保持。
- C：ENGLISH_STOPWORDS 19 条（保留中文 entries），literal 匹配前 strip 英文 stopword；distinctive_token 在 long/ngram 前判定，所以英文 positives 归 literal.distinctive_token；`the user interface changed` → []。
- D：`flushPressure` 把 undefined/non-finite lastAccessSeq 归为 eventSeq → pressure=0；`planFlush` 不再把缺失 createdSeq 默认 0；lastAccessSeq:0 且 eventSeq:10 仍进入 plan。
- E：live-scale test 加 900 hot items + 60 sources + 300KB migrationReports；before 3212309 B → after 1914299 B，ratio .5959（40–60%，≈2MB）；verification 标记错位和 orphan blockquote 修复；`.temp/promote_verify_report.mjs` 及本轮 live-copy 删除。
- 最终：TS **152 passed**，Python **55 passed**；Python line96.04%/branch92.93%/combined95.24%；TS line91.28%/branch75.39%/funcs85.57%；coverage gate pass。
- live-copy（已删）：before active0 / candidate895 / pinned128 / planFlush596 / maxPressure193.212 / eventSeq1093；dry-run selected895；promoted895 pinned895 skipped0；after active895 / candidate0 / pinned895 / planFlush0 / audit.pinned895；128/128 pre-pinned 仍 corePinned；forgetItem 命中 promoted legacy item m9，tomb_000001 新增（tombstones1→2）；原 state hash ded93964…511a940 未变。before planFlush 596 而非题述601：D guard 使 5 个 lastAccessSeq/createdSeq 双缺 candidate（非 pinned）不再进入 plan。


## 2026-12-18 工程化门禁（lint / check / githooks / CI-CD）

- 新增 `tools/lint.py`（full repo 或 `--staged`）：UTF-8/LF、BOM、尾空、末换行、冲突标记、禁入数据后缀；Python compile、JSON/TOML parse、`.mjs` node --check。
- 新增 `memorycommit/tsconfig.lint.json` + `npm run lint`（noUnusedLocals/noUnusedParameters/noImplicitReturns）；清除16个存量 unused import/local；新增 `npm run check`（TS lint + typecheck + test:coverage）。
- 新增 `tools/check.py`：repo lint → TS lint → typecheck → TS tests → Python tests → coverage gate → git diff check；本机实际运行 **ALL PASSED (8 steps)**。
- githooks：pre-commit 在隐私数据拦截后跑 `tools/lint.py --staged` + `npm run lint`；新增 pre-push 跑完整 `python tools/check.py`；setup hook 提示同步。
- CI/CD：`.github/workflows/ci.yml`（push/PR/workflow_dispatch 跑 tools/check.py）；`.github/workflows/release.yml`（v* tag → 复验 → zip + SHA256SUMS → gh release create）。新增 requirements-dev.txt 与 .editorconfig。
- 当前：TS 152 passed、Python 55 passed；Python 96.04/92.93/95.24；TS 91.28/75.39/85.57；coverage gate pass。

- 实际运行：`python tools/check.py` ALL PASSED (8 steps)；`npm run check` pass；Git Bash 真跑 pre-commit pass（26 staged），staged 尾空探针 exit1，unused local TS 探针 exit1；pre-push 首次因 `.editorconfig` 尾空行被 `git diff --cached --check` 拒绝，修复后 ALL PASSED；两份 workflow YAML 解析成功（ci 1 job/6 steps，release 1 job/8 steps）。

## 2026-12-19 — Task F3 current baseline (07c1633 base)

Current state at Task F3 gate: TS 231 passed, Python 68 passed; Python source coverage line 94.83%, branch 92.09%, combined 94.12%, main.py 100%; TS source coverage line 92.09%, branch 80.22%, function 88.70%. tools/check.py -> ALL PASSED (8 steps).

- Legacy archive write boundary: ConversationArchive rejects legacy-archive paths on construct/append/purge with LegacyArchiveReadOnlyError; LegacyHistoryReader remains readOnly:true + query_only; layout guards prevent silent legacy fallback. Historical data and offline legacy modules were not deleted.
- Owner-confirmed purge: confirm_forget_request requires authenticated owner private-chat actor; failures use OWNER_CHANNEL_REQUIRED; pending request + full layer + conversation-archive residual verification; success receipt includes purgeReports with residualMatches 0, confirmedAtUtc/tombstoneId/purgeReports persisted; replay yields DELETION_REQUEST_NOT_PENDING.
- Docs: README main.py line count and /记忆 计划 command were reconciled; see task-f3-legacy-retirement-contract.md. Task F3 contract test also asserts this section and README contract markers.
- Completed since earlier baselines: Task A two-stage forgetting/model trust; Task B verified purge; Task C bridge contract; Task D backup replay drill; Task E archive cursor + deterministic routing; Task F1 dual-time + update/supersede + sanitized eval v4; Task F2 explicit owner follow-ups + bounded bridge backoff; Task F3 retirement guard + contract/doc reconciliation.

## 2026-12-19 — Increment 1 Supervisor Ledger (current after Task F3)

- Added bounded content-free CoreState.supervisorLedger (max 200 events; counters survive retention), internal instrumentation for gate/CAS/tombstone/egress blocks, degraded/latency counters, archive cursor advance/stall, and advisory-only offline recommendations.
- Read-only bridge ops: list_supervisor_events (strict limit/kind/code validation, unknown args rejected) and summarize_supervisor_ledger (no args); Python wrappers are thin pass-throughs.
- Gate: TS 235 passed, Python 69 passed; TS line 92.22%, branch 80.61%, function 88.92%; Python line 94.87%, branch 92.17%, combined 94.16%, main.py 100%; tools/check.py ALL PASSED (8 steps).
- See docs/supervisor-ledger.md. No gate threshold, memory item, policy, historical archive, backup or frontend change was made.

## 2026-12-19 — Increment 2 Scoped EvolutionRequest Protocol

- CoreState.evolutionRequests + statuses proposed/declined/approved/executed/expired/rejected; scope {kind,targets} with sha256 canonical digest; approve and execute must present exact scopeDigest and owner private-chat actor.
- Scope mismatch marks request rejected (EVOLUTION_SCOPE_MISMATCH); admin natural-language replies are never authorization; requestIds are single-use and non-inheritable. Explicit model refusal (modelObjection submit flag or model-actor decline) results in declined/MODEL_OBJECTION.
- Five bridge ops submit/approve/execute/decline/list with allowlisted args and actor parsing; Python wrappers are thin pass-throughs. Supervisor Ledger records content-free kind=evolution_request events (IDs/codes only) and evolutionEvents/evolutionDecisionCodes counters.
- Gate: TS 239 passed, Python 70 passed; TS line 91.77%, branch 80.06%, function 88.90%; Python line 94.86%, branch 91.59%, combined 94.01%, main.py 100%; tools/check.py ALL PASSED (8 steps).
- See docs/evolution-request.md. Local Deploy Interface remains Increment 3; no gate, threshold, memory item or historical archive change.

## 2026-12-19 — Increment 3 local-first deployment interface + offline calibration contract (after 608984a)

- Added LocalDeploymentInterface: liveness_probe, readiness_probe (state/tombstone/local-model checks, degraded separate), owner-gated read-only supervision_snapshot (structured local-supervision/v1, no raw content/statePath/titles), owner-gated request_graceful_shutdown (CLI returns response, closes readline and exits; readiness flips, liveness stays true while alive).
- Host /记忆 监督 returns the same structured snapshot only for owner private chat (existing owner gate; group denied). Python bridge wrappers are thin pass-throughs.
- Offline calibration contract added (Python auxiliary math): offline_calibration.py, tests, docs/offline-calibration-contract.md. Stage A injection budget (slots/totalChars/perItemChars) -> frozen budget -> Stage B cooldown; train/validation split, zero-leakage/zero-resurrection hard filters, plateau selection, content-free buckets; advisoryOnly true/applied false; no auto-tuning.
- Summary/README/evolution-request card updated: v1-core-release-summary.md records HEAD 608984a Increment 2 plus post-push full parameter screening plan; evolution-request.md is now a compact protocol invariant card.
- Gate: TS 242 passed, Python 77 passed; TS line 91.77%, branch 80.03%, function 88.80%; Python line 94.84%, branch 91.44%, combined 93.95%, main.py 100%; tools/check.py ALL PASSED (8 steps).

## 2026-12-19 — P0-A resumable verified purge (starting commit aff7a78)

- Confirmed defect: confirmForgetRequest derived its salted hash and residual ids from the live MemoryItem after the primary-state purge layer had already deleted it; a later layer failure left the request pending but retry returned DELETION_TARGET_MISSING. Partial layer reports were not persisted.
- DeletionRequestRecord now carries content-free purgePlan {saltedContentHash,topicSlot,purgeIds} (captured by requestForget) and purgeProgress {startedAtUtc,attempts,lastAttemptAtUtc,completedLayers,lastAttemptReports}. StorageRegistry and MemoryCore.purgeByIds accept an optional per-layer report callback; the report is persisted after each zero-residual layer, including conversation-archive.
- Owner confirmation now persists the plan/progress before the first destructive layer. Retry (including after JsonFileStore reopen) uses the plan, not the item; got primary-state/post-multi-layer/archive failures remain pending with no tombstone and resume; repeating purge layers is idempotent. Final minimal tombstone (same six keys, no raw content/reason) is created only after residual checks pass.
- New regression tests: memorycommit/src/tests/unit/p0a-purge-recovery.test.ts (3 tests: failure before layer; post-primary-state restart resume; post-registry archive failure + idempotent repeat). Existing 242 TS and 77 Python tests unchanged/pass. Contract doc: memorycommit/docs/purge-recovery.md.
- Gate: TS 245 passed, Python 77 passed; TS line 91.70%, branch 80.09%, function 88.75%; Python line 94.84%, branch 91.44%, combined 93.95%, main.py 100%; tools/check.py ALL PASSED (8 steps). Only P0-A scope changed; no push performed.

## 2026-12-19 — P0-A close-out: archive purge atomicity and verification recovery (after e999837)

- Fixed ConversationArchive.purgeByIds ordering: calculate kept records locally, write full replacement temp, atomic rename, only then update records/byId. Temp write/rename failure preserves original cache/index, cleans up temp, propagates the error; no false success.
- File-backed countResidualHashes/countResiduals now reread the JSONL rather than trusting cached records. Post-purge residual check exceptions return PURGE_INCOMPLETE pending; final transaction errors inspect committed state and report success only when the request is confirmed with the tombstone.
- Added p0a-archive-atomicity.test.ts: actual file-backed replacement failure (memory+disk unchanged), same-instance retry, reopen after retry, failure after all registry layers with state/Archive reopen, verification exception retry, ambiguous post-commit success, and a file-backed counter check that detects disk bytes absent from cache. Existing P0-A tests unchanged.
- Gate: TS 252 passed, Python 77 passed; TS line 91.73%, branch 80.04%, function 88.79%; Python line 94.84%, branch 91.44%, combined 93.95%, main.py 100%; tools/check.py ALL PASSED (8 steps). No push.

## 2026-12-19 — P0-B full purge scope audit and closure (after 0cc173a; pending user acceptance)

- Fixed remaining CoreState residue: conversationSessions.lastUserText/source-message-linked sessions and summaries now purged (or guard withheld ids filtered); legacySummaryViews removed by sourceId; target-keyed meta removed in primary-state. Residual counting includes lastUserText.
- Added managed-artifact scope (configured backup/export/evaluation/log roots plus state-local sidecars/temp files). Purges backups only when parsed state contains target content, exports/logs matching target ids, all evaluation dataset/artifact files (golden queries can contain raw memory), old clue sidecars, and state/archive temp files. Delete results are re-read and verified; symlinks/junctions and unreadable backups fail closed.
- Added checksum-verified post-purge backup before final tombstone, plus excludedLocations receipt for sealed legacy archive, AstrBot-managed history, manual external files and other external copies, and persisted postPurgeBackup receipt. Host confirm message now prints layers, exclusions and backup status.
- Added six TS P0-B tests (state residue, artifact cleanup+backup, unreadable layer reopen/retry, legacy fixture byte-identical isolation, junction escape, scope boundary) plus one Python receipt-disclosure test. No legacy DB was modified.
- Gate: TS 258 passed, Python 78 passed; TS line 91.61%, branch 79.90%, function 88.69%; Python line 94.58%, branch 90.93%, combined 93.62%, main.py 100%; tools/check.py ALL PASSED (8 steps). No commit/push yet (awaiting acceptance).

## 2026-12-19 — P0-B follow-up: physical path validation and persistent purge-scope enforcement (after 0cc173a; pending acceptance)

- Added resolvePhysicalPath/StoragePathResolutionError; classifyStorageRole now compares physical destinations (legacy precedence, configured+default legacy roots, root-wide alias guard) while isPathUnder stays lexical. JsonFileStore captures resolved layout, exposes stateFilePath, revalidates before lock/temp writes; ConversationArchive revalidates before replacement writes/cleanup. Managed artifact scope validates physical boundaries at resolution and before every operation.
- Persistent JsonFileStore-backed MemoryCore now requires a matching validated managedArtifactScope (constructor throws without it or with mismatched statePath/physical legacy scope); in-memory stores remain allowed. CLI/openMemoryCore pass scope + same storageLayout. Existing task-f2 direct persistence setup switched to openMemoryCore without assertion changes.
- Added 5 follow-up TS tests (JJ_MEMORY_DIR/explicit state alias, JJ_STORAGE_ROOT junction, post-open retarget before lockfile, persistent scope requirement/in-memory allowance, arbitrary/scope retarget rejection); all legacy fixtures byte-identical after attempts.
- Gate: TS 263 passed, Python 78 passed; TS line 91.61%, branch 79.97%, function 88.72%; Python line 94.58%, branch 90.93%, combined 93.62%, main.py 100%; tools/check.py ALL PASSED (8 steps). No commit/push (awaiting acceptance).

## 2026-12-19 — P0-B final follow-up: one Store-authoritative StorageLayout (after 0cc173a; pending acceptance)

- Reproduced before fix: JsonFileStore opened under layout A accepted a separate Core storageLayout B plus a managed artifact scope under A's legacy archive; openMemoryCore accepted conflicting layout A/storageLayout B. After fix both reject; Store exposes the frozen layout actually used for its boundary.
- Added storageLayoutsEqual/freezeStorageLayout; JsonFileStore gains frozen read-only storageLayout getter. MemoryCore persistent branch rejects conflicting caller storageLayout and uses Store layout for scope validation + ManagedArtifactPurge. openMemoryCore validates conflicts before opening, opens once with the effective layout, and derives scope from store.storageLayout. CLI passes store layout to archive/scope and no competing Core layout.
- Added 2 final regression tests (frozen Store layout + conflicting Core layout/scope rejection; openMemoryCore conflict rejected before file creation), total 265 TS tests.
- Gate: TS 265 passed, Python 78 passed; TS line 91.67%, branch 79.99%, function 88.77%; Python line 94.58%, branch 90.93%, combined 93.62%, main.py 100%; tools/check.py ALL PASSED (8 steps). No commit/push.

## 2026-12-19 — P0-B final audit: single trusted StorageLayout matrix close-out (after 0cc173a; pending acceptance)

- Audited current working-tree Store-authority fix: no further source gap found. JsonFileStore exposes only a deep-frozen storageLayout; persistent MemoryCore validates supplied storageLayout with storageLayoutsEqual then uses store.storageLayout for scope validation and ManagedArtifactPurge; openMemoryCore rejects conflicting options before JsonFileStore.open and opens once; CLI passes store.storageLayout to archive/managed scope and no second Core layout.
- Matrix expanded: openMemoryCore layout-only, storageLayout-only, matching pair, conflicting pair (state directory remains empty), and omitted (uses env-derived Store layout); Layout B conflict + Store-legacy scope + byte-identical legacy snapshot; real CLI/Bridge (JJ_STORAGE_ROOT tmp root) confirm-forget writes managed layers and post-purge backup under the same root. In-memory/inMemory remain scope-free.
- Audit also closed one caller-supplied fork: ConversationArchive now freezes/exposes storageLayout, and a persistent MemoryCore rejects a file-backed archive whose layout differs from store.storageLayout (even one constructed with Layout B pointing at A legacy). Test fixture snapshot remains byte-identical.
- Final run after archive close: npm run typecheck exit 0; npm test 265 passed; .venv pytest -q 79 passed; tools/check.py ALL PASSED (8 steps). TS line 91.68%, branch 80.02%, function 88.78%; Python line 94.58%, branch 90.93%, combined 93.62%, main.py 100%. No commit or push.

- Mutation check for the archive-layout assertion: applying `!storageLayoutsEqual(...)` → false made the 7-test file fail only the persistent Store layout test (expected regex not met), while restoring the source byte-identical (SHA-256 `3671030bc90cd2d79a4f4f228348d563597643196b71026033ad4d1349a16b0d` before and after) and rebuilding returned TS 265/265 green.

## 2026-12-19 — Task B Stage 2: SQLite schema / pure group-retention planner / in-memory dry-run prototype (pending acceptance)

- Added allowlisted Stage 2 modules sqlite-schema.ts, sqlite-group-retention-plan.ts, sqlite-migration-dry-run.ts and three unit test files; no runtime call sites, no storage default change, no cutover. sqlite-schema bootstraps the ten logical tables in memory with versioned checksum metadata and fail-closed validation; the pure planner enforces 7-day group expiry, opt-out precedence, group summary drop with integer-only audit counts and exact UTF-16 archive excerpt rules; dry-run loads only state.json + matching clue sidecar + sibling archive, runs in-memory SQLite and returns a content-free aggregate report without filesystem writes.
- 17 new Stage 2 TS tests (total 282 passed); Python 79 passed. Gate: npm run typecheck exit 0; npm test exit 0; .venv pytest -q exit 0; tools/check.py ALL PASSED (8 steps), TS line 91.96% / branch 80.33% / function 89.32%, Python line 94.58% / branch 90.93% / combined 93.62%, main.py 100%. No commit or push.

## 2026-12-19 — Task B Stage 3: isolated SQLite staging write + guard-first comparison verification

- Added `sqlite-staging-verify.ts` and `task-b-stage3-sqlite-staging.test.ts` only; no runtime imports/cutover. Guard union is applied before any staging insert (tombstones, suppressions, deletion requests, monotonic group_optouts), then 7-day retention/exact UTF-16 excerpt planner and group-summary drop; existing in-memory purge cascade handles derived state. Staging directory must be fresh/isolated; staging DB uses WAL checkpoint truncate + VACUUM + VACUUM INTO backup verification with row/HWM/cursor/optout digest comparisons and main+backup integrity/foreign-key checks. Any failure or source drift removes staging artifacts and refuses a report.
- 5 new Stage 3 TS tests (total 287 passed); Python 79 passed. Gate: npm run typecheck exit 0; npm test exit 0; pytest exit 0; tools/check.py ALL PASSED (8 steps). TS coverage 91.96% line / 80.11% branch / 89.43% function; Python line 94.58% / branch 90.93% / combined 93.62%, main.py 100%. No commit or push.

## 2026-12-20 — pre-tuning audit, isolated cutover/rollback drill & v1 parameter externalization

- Security audit: existing evidence tests re-run (forget-security 7, architecture-boundaries 7, frame-evidence-security 3, model-trust 6, p0b-purge-scope 6; all pass) and `retrieval_eval.py` now invalidates golden cases expected to reference confirmed-purged IDs (excluded from recall denominator; regression test added). Audit/cutover report: docs/pre-tuning-audit-cutover-report.md.
- Cutover drill: 4 new tests (JSON→isolated SQLite parity across all tables + 4 golden queries with 0 differences, dual-time unknown exclusion, UTC-only timestamps, cursor watermark no reprocess across restart, post-purge secure_delete/freelist0/WAL0/artifact cleanup, tombstone-first restore guard, timed rollback with equal before/after state hash). Mocked only with temp directories; production default unchanged. Ledger.db SHA-256 before/after unchanged 9335a9ae9da3be97cf1fe37fb28c7c6f3981b06485348368a0b327bfcc525cae.
- Config v1 externalized: memorycommit/config/retrieval-injection.v1.json + src/core/retrieval-config.ts; min_score_threshold default 0, half-life knobs, injection slots/maxChars/maxItemChars/cooldown. File<env<code override; Python host reads same file defaults. BM25 k1/b unchanged. Config is frozen; tuning gates documented (Dreaming blocked until local model + >=20 real cycles; P2 injection deferred; soft negatives >=30 not met; hard negatives zero-failure separate).
- Final gate: npm run typecheck exit 0; npm test 295 passed; pytest -q 81 passed; tools/check.py ALL PASSED (8 steps). TS coverage 92.11% line / 80.17% branch / 89.65% function; Python line 94.19% / branch 90.57% / combined 93.25%; main.py 100%. No push.

## 2026-12-20 — 自主只读旧库查询（LLM memory_search）

- Added memory_core.db read-only legacy reader (DatabaseSync readOnly + PRAGMA query_only) + ledger/memory_core merged legacy_search; LLM `memory_search` / `/记忆 搜索` now append archive-labelled read-only old records. `/记忆 唤起` remains active-only preview; active `migrationRunId` exclusion unchanged; owner gates unchanged.
- TS 298 passed; Python 83 passed; full gate ALL PASSED; TS coverage 92.23% line / 80.09% branch / 89.72% function; Python line 94.19% / branch 90.52% / combined 93.23%.
- Evidence: legacy-history-reader tests cover missing/invalid DB soft failure and byte-identical DB after reads; Python fake-bridge tests confirm owner gate and legacy error fallback. Production: legacy_search available=true; old memory_core 1002 read-only (incl. 107 without v2 active counterpart).

## 2026-12-20 — retrieval_eval ModuleNotFoundError fix

- Production AstrBot did not put plugin root on sys.path; `_maybe_schedule_retrieval_eval` imported sibling `retrieval_eval` directly and emitted repeated WARN (63 lines seen; evaluation never scheduled). Added `_import_retrieval_eval()` to insert plugin dir on sys.path before importing; added regression that removes plugin dir from sys.path and confirms load.
- Full gate ALL PASSED: TS 298 passed; Python 84 passed; TS coverage 92.27% line / 80.12% branch / 89.82% function; Python line 94.22% / branch 90.56% / combined 93.27%. No golden_cases existed in `D:\jingjingMemory\active\evaluation`, so evaluation remains correctly idle after the fix (warning stops; no fake eval output).

## 2026-12-20 — owner-confirmed legacy-import graduation (895 ledger + 107 memory_core -> active)

- `promoteCandidatesToActive` now removes `migrationRunId`; new `importLegacyMemoryCoreExtras` imports only unseen memory_core rows (107), flags 67 auto_sink, no fabricated evidence, MigrationAuditReport; actual backup state-before-legacy-graduation-20261220_123449.json (SHA 663C6B...80AB). After: 1006 items, active 1002, candidate 4, migrationRunId 0, autoSink 67, selfCheck ok.
- TS 300 passed; Python 84 passed; full gate ALL PASSED; TS 92.30% line / 79.99% branch / 89.80% function, Python 94.22% / 90.56% / 93.27%.

## 2026-12-20 — speaker identity restored (history labels + memory source speakerName)

- Fixed `sender_of` to use AstrBot getter methods; added optional `MemorySource.speakerName` through Python builder, TS adapter, and recordSource materializer; owner-DM history user turns now have `[说话人: name (id=...)]`, assistant turns `[说话人: 助手（自己）]`; memory search hits show speaker from evidence sources; group history not misattributed.
- Repaired 4 unknown live sources to `2070859779` / `哈.` from logs; backup state-before-speaker-repair-20261220_130402.json SHA 6D057E...058B → after EEB717...5D8; selfCheck ok; 61 legacy sources remain without a real sender (old memory_speaker table had 0 rows).
- Full gate ALL PASSED: TS 301 passed, Python 88 passed; TS 92.43% line / 80.00% branch / 89.90% function, Python 94.10% / 90.20% / 93.06%.

### Speaker labels in auto-injected promptBlock (same day)

- Added `buildSpeakerLabels(items, sources)` used by ConversationRuntime.prepareRequest and bridge egress; prompt lines are `- [D1] [说话人: 小明 (id=42)] ...` (assistant → `助手（自己）`, no source → `未记录`). Injection budget now counts label characters (`budgetInjectionResult` optional speakerLabels map). New tests assert the promptBlock label from actual sources.
- Full gate ALL PASSED: TS 303 passed, Python 88 passed; TS 92.30% line / 80.00% branch / 89.82% function, Python 94.10% / 90.20% / 93.06%.

## 2026-12-20 — security self-audit (speaker-label spoof, nickname injection, empty-audience fail-open, unbounded search limit)

- Fixed exact-prefix speaker label idempotence (user cannot spoof an assistant label), sanitized speaker names/ids before prompt interpolation, made empty-participant owner_dm contexts fail-closed, and clamped LLM memory_search limit to 1..20 (real state query `的` returned 797 hits at 1e6 before clamp).
- Added regression tests; full gate ALL PASSED: TS 305 passed, Python 90 passed; TS 92.31% line / 80.00% branch / 89.82% function, Python 93.99% / 90.20% / 92.98%.

## 2026-12-20 — v1.7 gap restoration Round 1 (A1–A4)

- Restored no-query activation, zero-hit fallback cap slots//2, route-aware touch (search increments access; activate/fallback observation-only), and automatic 6h working-memory rebalance in housekeeping.
- Full gate ALL PASSED: TS 308 passed, Python 91 passed; TS 92.36% line / 80.02% branch / 89.89% function, Python 93.85% / 90.28% / 92.91%.

## 2026-12-20 — v1.7 gap restoration Round 2 (A5–A7)

- Restored legacy message chain verification + 200→2000 expanded 原话 search + old message access; added inject-log (counts only) and daily 记忆账本.md export + access_log prune in housekeeping.
- Old 4,679-chain verify ok; bridge e2e total 4793/scanned 314/expanded/truncated/verification ok count4679.
- Full gate ALL PASSED: TS 311 passed, Python 94 passed; TS 92.14% line / 79.67% branch / 89.59% function, Python 93.59% / 90.11% / 92.68%.

## 2026-12-21 — real-conversation regression found lost speakerName in proposal materialization

- Reviewed last-night real use (22 turns, 44 archive messages, 22 inject-log entries: 21 injected incl. 2 fallback, 1 no_hit). Both fallbacks were query `在吗` (rendered 2, withheld 1); all 22 touch matches found within ±2s.
- Found: the new live source had speakerName in ConversationArchive (`哈.`) but state.sources lacked it. Root cause: `proposeFromUserMessage` rebuilt the RecordSourceInput field-by-field without copying `archived.speakerName`. Added the copy + regression test; state backfilled from archive evidence from one missing source. Backup: state-before-speakerName-backfill-20261221_102439.json; SHA before A1933583...6E3C89 → after D6AB75F8...59B2BF3; only the source speakerName changed; selfCheck ok.
- TS now 312 passed after regression test; full gate re-run recorded below.

## 2026-12-21 — daily maintenance test pollution fix (export path)

- Last night real run produced `exports/记忆账本.md` 1,162,901 bytes; after running production-cwd gate at 10:30 and 10:44 it became 37B `items: 0` (CreationTime reset). Root cause: `_maybe_daily_maintenance` always wrote to global production EXPORT_DIR even for throwaway states used by `test_retrieval_eval.py` and `test_review_regressions.py` via `_housekeeping`.
- Fixed: `_daily_export_dir(bridge)` derives exports from the state path: only the real `DATA_DIR/active/state.json` uses production EXPORT_DIR; temp states (including test active layouts) use their own `<root>/exports`. Test now sets EXPORT_DIR to a wrong trap path and asserts temp `exports/记忆账本.md` exists while trap does not. Production-cwd gate no longer touches real daily export.
- Test count unchanged: TS312/Python94.

## 2026-12-21 — context loss root cause, quote preservation, candidate owner path

- Real AstrBot conversations content is list-of-parts; old `_astrbot_history` kept only strings (46 -> 28, losing all 17 assistant + structured user). We also overwrote `req.contexts` with the 4096-token window; AstrBot initializes `run_context.messages` from it and persists that back via `_save_to_history`, so the overwrite permanently truncated history. Fixed both: structured text flattening (excludes think), stop overwriting req.contexts; use `get_message_outline()` to capture Reply quote text. Add `/记忆 候选` + `/记忆 确认候选` via bridge promote_candidates -> audited promoteCandidatesToActive. `[D1]` is disclosure (not relative date); `The message is empty` lines were normal tool-loop intermediate rounds.
- Tests: TS313, Python96; full gate ALL PASSED; coverage TS 92.15/79.77/89.59, Python 92.88/88.46/91.69.
