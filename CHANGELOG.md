# Changelog

本项目在 2.0.0 完成语言迁移与引擎归一化：唯一记忆引擎是 `memorycommit/` 下的 TypeScript MemoryCore。

## 2.0.0 复核修复 — 2026-12-17

- 修复复核确认的安全/一致性问题：bridge forget/deny 接线；assistant Source ID 碰撞；非 BMP 证据 UTF-16；删除/遗忘级联 purge 与确认复活、旧备份撤销墓碑；JsonFileStore 跨进程锁+锁内重读；候选回复泄漏检查接入 on_llm_response（阻断→safeResponse、异常 fail-closed）；CLI legacy 路径防护与当前 message_id/正文绑定。
- [已被 2.0.0 验收修正取代] 回归：TS 137 passed，Python 50 passed；源码行覆盖 Python 96.00%、TS 91.48%；coverage_check gate pass。
- 第二轮补齐宿主入口：到期自动 housekeeping（确认/假设）、批量确认、误报复审列表与提交、旧档只读查询、持久化 roleplay frame；迁移 accounting 改为实际计算并修了 denial→tombstone 漏计。
- Dreaming 自动周期调度：MemoryCore.runDreamingCycle 冻结快照→严格 JSON 模型→既有 commitProposal；DreamingCycleGuard 预算、quote 校验、无模型 no-op；state.meta 持久节流；/记忆 做梦 手动入口。
- 长期检索质量评测 retrieval_eval.py：只读 state copy、self-recall + golden cases、JSONL 趋势；handle_request housekeeping 默认每 24h 后台跑，不阻塞回复。

## 2026-12-18 工程化门禁 — lint / check / githooks / CI-CD

- Repo lint `tools/lint.py` (staged or all): UTF-8/LF/BOM/trailing whitespace/final newline/conflict markers/private data suffixes; Python compile, JSON/TOML parse, .mjs node --check.
- TS lint `tsconfig.lint.json` + `npm run lint` (unused locals/params, noImplicitReturns); 16 existing unused imports/locals removed; `npm run check` = lint + typecheck + test:coverage.
- `tools/check.py` runs repo lint → TS lint → typecheck → TS tests → Python tests → coverage gate → git diff check; actual run ALL PASSED (8 steps).
- githooks: pre-commit = private-data guard + staged lint + TS lint; new pre-push = full tools/check.py. Setup messages synced.
- GitHub Actions: `ci.yml` on push/PR/workflow_dispatch; `release.yml` on v* tags builds zip+SHA256SUMS and creates a GitHub Release after check. Added requirements-dev.txt, .editorconfig.
- Final: TS 152 passed, Python 55 passed; TS coverage 91.28%/75.39%/85.57%; Python 96.04%/92.93%/95.24%; gate pass.

## 2.0.0 Round-3 验收修正 — 2026-12-17

- Legacy promotion pins: promoteCandidatesToActive(..., {pin:true}) sets corePinned, records promotionAudits[].pinned; CLI passes pin:true; commitProposal/forgetItem remain available on pinned items; live-copy verified 895 promoted+pinned, 128 prior pinned retained, planFlush 0.
- Precision: 50-case test renamed, 10 realistic single-shingle replies (严重过敏 / 花生严重) with exactly one 4-gram and one indirect.* rule.
- English distinctive_token: 19-word English stopword list, stopword stripping before literal matching, token rule precedence; three required probes pass.
- Flush NaN guard: non-finite lastAccessSeq maps to eventSeq (pressure 0); missing createdSeq no longer defaults to 0.
- Live-scale hot data: 900 items/60 sources/300KB migrationReports; 3212309→1914299 B, ratio .5959; verification list formatting fixed; Round-2 temp report removed.
- Tests: TS 152 passed, Python 55 passed; coverage gate pass (Python 96.04% line, TS 91.28% line).

## 2.0.0 Round-2 验收修正 — 2026-12-17

- Owner identity: GroupMessage UMO is never owner (even if listed in owners.json/JJ_MEMORY_OWNERS); owner commands and LLM tools are private-chat only; group egress still runs.
- Legacy candidates batch promotion: audited promotionAudits, skipped reasons, clock updatedAtUtc; scripts/promote_legacy_candidates.mjs --dry-run; live-copy verified 895 promoted.
- Leak precision: long_substring 10/8, CJK distinctive_token removed, single-shingle anchor retained; 50 distinct labeled precision cases + must-block probes.
- Sidecar robustness: ColdClueGraphUnavailableError (path/digest/importBackup recovery), 60s-grace cleanup of superseded clue files, live-scale sidecar split test.
- Degraded surfacing: throttled warning per UMO 10min; status/唤起 text fixed; spec/adapter/verification/README sync; 147 TS /55 Python; gate pass.

## 2.0.0 验收修正 — 2026-12-17

- A–J：去掉 request-side 无模型全关闸（owner_dm 有/无模型均可注入）；candidate-output 只扫描受限 audience 的 withheld items；泄漏 indirect 规则需 literal anchor；quote 必填为 verbatim substring 并构建 UTF-16 span；candidate 仅 owner_dm 注入并标 [unconfirmed]；JsonFileStore cold clue graph sidecar、fsync、stat cache；selfEcho/ golden-only Recall / golden-gated auto eval；group 非 owner 默认不记录（JJ_MEMORY_RECORD_GROUP=1 opt-in）；timeout env 6000ms、CJK token 估算；清理 policy dead defaults / hash manifest / BOM。
- 测试: TS 142 passed, Python 53 passed; coverage gate pass (Python line 95.98%, TS line 91.37%).

## 2.0.0 — 2026-12-17 — TS Core 单引擎

- 新增 TS MemoryCore（工程方案全套）：写闸、CAS、墓碑、指纹、确认队列、audience/egress、
  leak fail-closed、persona core/self、Dreaming 快照/预算、L-A..L-H 迁移、审计、
  storage registry/purge、搜索、bridge dispatcher/CLI。
- 新增 AstrBot 薄宿主：`main.py` 只注册 `/记忆` 命令、`memory_search`/`memory_propose`
  两个 LLM 工具、on_llm_request/on_llm_response hooks；逻辑在 `ts_core_integration.py`，
  Node 子进程客户端在 `ts_core_bridge.py`，状态走 `D:\jingjingMemory\active\state.json`。
- 删除旧 Python 系统：Ledger 全部模块、memory_core/、adapter.py、memory_commands.py、
  persona_cmd.py、sink.py、旧 tests/docs/tools。无第二引擎、无双写。
- 旧数据目录/旧档案未删；`legacy-archive` 仍只读。升级前源文件快照在 backups/。
- 2026-12-17 实迁 `legacy-archive/jingjing-memory/ledger.db` → TS active：初始 1076 candidate；按 L-H 将 181 条 auto_sink 改为 legacySummaryViews 后为 895 candidate + 181 summaryViews，61 source、1 tombstone、5 persona，audit unaccounted=0。
- 旧线索/联想图谱迁入 TS（1514 clue / 4543 memory_clue / 17163 link）；search 加 clue 权重和最多两跳 graph 扩展。
- 补回 `/记忆 导出`（Markdown 到 DATA_DIR/exports）与 `/记忆 唤起`（只读预览，显示 clue/graph match）。
- 本地模型只留部署接口：health.leakCheckerConfigured、local-model:check 探活脚本、env 模板与部署文档；不实际部署。
- 补回 `/记忆 链 [N]`（最近提交回执/拒绝）、`/记忆 访问 [N]`（accessCount 排行）与完整 `/记忆 自检`（orphan refs / invalid spans / audit / eventSeq）。
- 旧维护功能迁回 TS：BM25+30天半衰期搜索、working memory（容量/换班）、信息冲刷、
  auto-sink 摘要索引、JSONL 备份/导入（不恢复旧 Python 引擎）。
- 补回旧 6 LLM tools：memory_write（同 proposal 闸，importanceHint 只作提示）、memory_forget（tombstone + purged）、memory_deny（contested 降权+proactive过滤）、memory_profile（candidate kind=profile）、memory_persona（list 只读，模型不能改 self）；main.py 仍 62 行。
- 注入预算：旧 3 槽 420 字不直接引用；Python 实测 200 条真实历史 user 查询后采用 4 槽 / 420 字 / 80 字条目截断（均 321.5 字，p95 355，满槽 100%），25min 冷却为未实测 env 可调初值。
- [已被 2.0.0 验收修正取代] 测试：TS `npm test` 137 passed；Python host `pytest` 50 passed；main.py 47 stmts /100% branch coverage。
- 全项目单元覆盖率门禁：Python 源码 line 96.00%（branch 92.49%, combined95.11%），TS 源码 line 91.48%（branch 74.49%, funcs 85.27%）；`tools/coverage_check.py` 要求两语言源码 line≥90%，main.py 100%。
- 千问未部署：leakCheckerHealthy=false → 出口 fail-closed，不注入记忆。（已被上方"2.0.0 验收修正"取代）

1.7.0 及更早历史见 git 历史与 backups/pre_ts_convergence_20261217_1930.zip。
