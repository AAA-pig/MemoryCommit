# Changelog

本项目在 2.0.0 完成语言迁移与引擎归一化：唯一记忆引擎是 `memorycommit/` 下的 TypeScript MemoryCore。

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
- 测试：TS `npm test` 127 passed；Python host `pytest` 35 passed；main.py 47 stmts /100% branch coverage。
- 全项目单元覆盖率门禁：Python 源码 line 100.00%（branch 96.32%, combined99.07%），TS 源码 line 91.82%（branch 74.52%, funcs 86.23%）；`tools/coverage_check.py` 要求两语言源码 line≥90%，main.py 100%。
- 千问未部署：leakCheckerHealthy=false → 出口 fail-closed，不注入记忆。

1.7.0 及更早历史见 git 历史与 backups/pre_ts_convergence_20261217_1930.zip。
