# 记忆账本（astrbot_plugin_memory_commit）

AstrBot 外置记忆插件，**唯一记忆引擎是 `memorycommit/` 里的 TypeScript MemoryCore**。
旧 Python Ledger、Python `memory_core`、旧命令实现和旧测试已全部删除；没有并行引擎或双写。

## 结构

```
main.py                     AstrBot 薄宿主（61 行）：注册 /记忆 命令、7 个 LLM 工具、2 个 hook
ts_core_integration.py      owner 门、AstrBot source/context 映射、命令/工具文案、异常吞咽（只转发到 TS）
ts_core_bridge.py           Python → Node 的持久子进程 JSON-lines 客户端
memorycommit/               TS 唯一引擎；application/conversation 对话运行时 + 红队/单元测试 + docs
tests/                      新宿主的 Python 测试（bridge 端到端 / 薄 main / 包导入）
```

数据流：`AstrBot → main.py → ts_core_integration → ts_core_bridge → node
memorycommit/dist/bridge/cli.js → BridgeDispatcher → ConversationRuntime → MemoryCore（唯一裁决）`。

## 快速验证

```powershell
cd memorycommit
npm install
npm run build
npm test                       # 312 passed
cd ..
.\.venv\Scripts\python.exe -m pytest -q       # 84 passed
```

覆盖门禁：全项目源码行 ≥90%（当前 Python 源 93.59%、TS 源 92.14%），另保留 `main.py` 行+分支 100%（46 stmts, 0 branch）；`python tools/coverage_check.py` 或 `cd memorycommit; npm run test:coverage`。
TS 侧工程方案、R01–R22 红队、CI registry guard、迁移审计都在 `memorycommit/src/tests`。
目标架构与冲突清单：`memorycommit/docs/architecture-v2.md`。
阶段汇总（A–F3 + 增量 1–3）：`memorycommit/docs/v1-core-release-summary.md`。
Increment 1 Supervisor Ledger（content-free / bounded / advisory-only）：`memorycommit/docs/supervisor-ledger.md`。
Increment 2 Scoped EvolutionRequest 协议（request → approve → execute）：`memorycommit/docs/evolution-request.md`。
Increment 3 本地优先部署接口：`memorycommit/docs/local-deployment-interface.md`。
离线校准合同（advisory-only）：`memorycommit/docs/offline-calibration-contract.md`。
P0-A 可恢复验证清除：`memorycommit/docs/purge-recovery.md`。
P0-B 全 Purge 范围盘点与闭合：`memorycommit/docs/purge-scope.md`。

## 质量门禁

```powershell
python tools/lint.py                 # repo lint
cd memorycommit
npm run lint                         # TS lint（unused + noImplicitReturns）
npm run typecheck
npm run check                        # TS lint + typecheck + test:coverage
cd ..
python tools/check.py                # 全量：repo lint → TS lint/typecheck → TS+Python tests → coverage → git diff check
```

- 依赖：`requirements-dev.txt`（pytest/coverage）；`cd memorycommit; npm ci`。
- Git hooks：`sh tools/setup-hooks.sh` 或 `powershell -ExecutionPolicy Bypass -File tools/setup-hooks.ps1` 启用
  `core.hooksPath=.githooks`。`pre-commit` 在原有私人数据拦截后跑 `tools/lint.py --staged` + `npm run lint`；`pre-push` 跑完整 `python tools/check.py`。
- GitHub Actions：`.github/workflows/ci.yml` 在 push/PR 跑 `python tools/check.py`；`.github/workflows/release.yml` 在 `v*` tag 复验后生成 zip、SHA256SUMS 并创建 GitHub Release。

## 命令（owner）

`/记忆` 子命令：

```
/记忆                         状态（来源/条目/待确认/拒绝计数）
/记忆 搜索 <关键词>
/记忆 唤起 <关键词>            只读唤起预览（当前未注入）
/记忆 待确认                   [C] 队列
/记忆 看 <queueId>             diff + 逐字证据
/记忆 确认 <queueId> | 批量确认 <id1,id2>
/记忆 误报 [passageKey] [说明]  泄漏阻断列表 / 提交误报复审
/记忆 旧档 <关键词>            只读查询旧 ledger（不注入）
/记忆 扮演 进入|退出|状态      持久化 roleplay frame
/记忆 做梦 [small|large]      手动跑一轮 Dreaming（需已配本地模型）
/记忆 拒绝 <queueId> [原因]
/记忆 压制 <topicSlot>
/记忆 删除 <原文>             旧命令：只创建清除请求，不直接删
/记忆 待清除                  列出 pending 清除请求
/记忆 确认清除 <request_id>   owner 私聊确认：执行真实 Purge 并核验残差 0 后才成功
/记忆 远程D1 [开|关]           remote 模型是否可接收 owner 私聊 D1（默认开）
/记忆 远程提取 [开|关]         raw archive extraction 的 remote opt-in（默认关）
/记忆 计划 [加 <dueISO> <expiresISO> <内容>|取消 <id>|开|关]  owner 显式 time-bound 计划（仅 owner 私聊，Core 规则）
/记忆 监督                     owner 只读监督快照（JSON，无原文）
/记忆 原话 [关键词]             当前原文 + 旧 message 原话（200→2000 扩窗，旧链校验）
/记忆 人格 ...                 list / 加|key|content[|priority] / 改|id|content / 删|id / 排|id1,id2
/记忆 链 [N]                   最近提交回执 / 拒绝日志
/记忆 访问 [N]                 按 accessCount 的访问排行
/记忆 容量 [N|确认]            工作记忆名额 / 换班
/记忆 冲刷 [确认]             信息冲刷（一次降一级，到零级再 archive）
/记忆 沉淀                    手动触发自动沉淀摘要索引
/记忆 备份 [文件名]            JSONL 备份（DATA_DIR/backup）
/记忆 导入 <文件名>            从 backup 目录导入 JSONL
/记忆 导出 [文件名]           导出 Markdown 到 DATA_DIR/exports
/记忆 自检
```

LLM 工具（7 个）：`memory_search`（同时只读旧 ledger / memory_core，结果标注 archive、不参与注入/证据）、`memory_propose` + 旧五件 `memory_write`（同 proposal 闸）、`memory_request_forget`（只创建清除请求，不删除）、`memory_deny`、`memory_profile`、`memory_persona`（只读 list；模型无权改 self）。
模型不能写 status/pinned 等；Core 决定 candidate/active/pending_confirm。注入预算：4 槽 / 420 字 / 每条 80 字，25min 冷却为未实测初值（env 可调）。

## 配置

| 变量 | 默认 | 作用 |
|---|---|---|
| `JJ_MEMORY_OWNERS` | 空（必须） | owner UMO 列表，逗号分隔 |
| `JJ_MEMORY_DIR` | `D:\jingjingMemory` | 数据目录覆盖（`owners.json` / `backup` / `exports`）；默认跟随 `JJ_STORAGE_ROOT` |
| `JJ_MEMORY_TS_STATE` | `D:\jingjingMemory\active\state.json` | TS Core 状态文件 |
| `JJ_STORAGE_ROOT` | `D:\jingjingMemory` | 唯一根：active/、legacy-archive/、backup/、exports/、owners.json |
| `JJ_ACTIVE_DIR` | `<root>\active` | active 目录覆盖（仍须通过 active 路径守卫） |
| `JJ_LEGACY_ARCHIVE_ROOT` | `<root>\legacy-archive` | legacy 只读根覆盖 |
| `JJ_LEGACY_JINGJING_DIR` | `<root>\legacy-archive\jingjing-memory` | 旧 jingjing-memory 只读路径覆盖 |
| `JJ_BILI_DATA_DIR` | `<legacy-root>\bilibili_ai_bot` | bilibili 旧档只读路径覆盖 |
| `JJ_MEMORY_TS_NODE` | `node` | Node 可执行文件 |
| `JJ_MEMORY_TS_SCRIPT` | `memorycommit/dist/bridge/cli.js` | bridge CLI |
| `JJ_MEMORY_TS_TIMEOUT` | `20` | 单次 bridge 请求超时（秒） |
| `JJ_MEMORY_TS_RETRY_BACKOFF_SECONDS` | `0.25` | bridge timeout/exit 连续失败退避基数（指数增长，封顶 5s） |
| `JJ_MEMORY_TS_LOCAL_ENDPOINT` | 空（当前未部署） | 本地 Qwen endpoint（OpenAI compatible） |
| `JJ_MEMORY_TS_LOCAL_MODEL` | `qwen2.5-3b-instruct` | 本地模型名 |
| `JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS` | 空 | 服务端 endpoint allowlist（逗号分隔）；仅字面 127.0.0.1 + allowlist + 实际 destination 一致 + 无 redirect 才可 trusted_local（D0）；默认为空时 fail-closed |
| `JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS` | `24`（需有 golden cases 才自动跑，0 关） | 后台检索质量评测间隔；按 state 目录写 `evaluation/retrieval-eval.jsonl` |
| `JJ_MEMORY_RETRIEVAL_EVAL_SAMPLE` | `30` | 每次诊断抽多少条 selfEcho（不是质量 Recall） |
| `JJ_MEMORY_RECORD_GROUP` | `0` | 默认不记录 group 非 owner 消息/回复；=1 显式 opt-in |
| `JJ_MEMORY_CONTEXT_TOKEN_BUDGET` | `4096` | 会话窗口 token 预算 |
| `JJ_MEMORY_INJECT_LOG` | 空（默认 `<state>\..\logs\inject-log.jsonl`） | 注入观测 JSONL 路径；5000 行轮转 `.1.jsonl`，只记计数不记正文 |
| `JJ_MEMORY_TS_LOCAL_TIMEOUT_MS` | `6000` | 单次本地模型 HTTP 超时；3×6s<20s Python bridge timeout |
| `JJ_MEMORY_DREAM_INTERVAL_MINUTES` | `360`（有本地模型才生效） | 自动 Dreaming 间隔；0 关闭；由 5 分钟 housekeeping 节流触发（无请求不跑） |
| `JJ_MEMORY_DREAM_CYCLE` | `small` | 自动 Dreaming 周期 small/large |
| `JJ_MEMORY_AUTO_SINK_EVERY` | `0`（关） | 每 N 条 assistant 回复后自动截一段 session 原文做摘要索引 |
| `JJ_MEMORY_INJECT_SLOTS` | `4`（实测） | 每轮最多注入条数（200 条真实 query 扫描） |
| `JJ_MEMORY_INJECT_MAX_CHARS` | `420`（实测） | promptBlock 最大字数 |
| `JJ_MEMORY_INJECT_COOLDOWN_MINUTES` | `25`（未实测初值） | 同一记忆再次浮现的冷却 |

全部默认路径：新库 `D:\jingjingMemory\active\state.json`，备份 `D:\jingjingMemory\backup`，导出 `D:\jingjingMemory\exports`，owner 文件 `D:\jingjingMemory\owners.json`。

owner 名单也可写在 `DATA_DIR/owners.json`（字符串列表或 `{"owners": [...]}`），与 `JJ_MEMORY_OWNERS` 取并集。
**任何包含 `GroupMessage` 的 UMO 即使写进 owner 名单也永远不会被当作 owner；owner 命令和 LLM 工具只在 owner 私聊可用。**

## 当前状态 / 约束

- **千问小模型未部署** → `health.leakCheckerHealthy=false`：request-side 注入仍按 audience 生效（owner_dm 注入自己的记忆；candidate 标 `[unconfirmed]`，非 owner_dm 不注入 candidate）。
  本地模型缺失只让候选回复检查 degraded（deterministic 规则照跑，不因此关闭注入）；fail-closed 只用于受限 audience 且有 withheld items 的候选检查。
  部署接口：`memorycommit/docs/local-model-deploy.md`、`config/local-model.env.example`、`npm run local-model:check`；`health.leakCheckerConfigured` 区分“未配置”和“已配置但不健康”。
- 所有记忆逻辑都在 TS Core；Python 只做 AstrBot 必需 I/O。没有旧引擎代码。
- 两阶段遗忘与真实 Purge：`memory_request_forget` → `/记忆 待清除` → owner `/记忆 确认清除`。仅当所有已注册存储层、conversation archive，以及新系统管理的 backup/exports/evaluation/logs/state 临时与侧车文件的残差为 0，并在确认前生成并经 checksum 校验的 post-purge backup 后，才写最小 tombstone 并确认成功；否则 `PURGE_INCOMPLETE`、请求仍 pending、目标继续 suppressed。receipt 含 `excludedLocations`（legacy、AstrBot history、manual external、other external）与 `postPurgeBackup`，不会声称删除 legacy。旧 `/记忆 删除 <原文>` 只创建清除请求，不能直接写墓碑。D0 只允许经服务端 allowlist + endpoint 元数据验证的 trusted_local；AstrBot 当前为 remote，默认 D0 不注入。详见 `memorycommit/docs/v1-core-release-summary.md` 与 `memorycommit/docs/verification.md`。
- 旧档案 `D:\jingjingMemory\legacy-archive` 只读。2026-12-18 架构轮把 Legacy History 与 Active Memory 隔离：
  bridge 的旧档查询改走只读 `LegacyHistoryReader`（不分类、不写回）；默认 Active 检索、Dreaming、
  新 evidence 与关系目标都排除 migrationRunId/legacy_import；MemoryCore.search 不再使用 legacyClueGraph。
  既有 state 里已迁入的 legacy 条目与线索图仍在原文件中，未删除，处置方式见 architecture-v2.md 的 C1/C3 待决项。
- 旧 Python 的 BM25 / 工作记忆 / 信息冲刷 / 自动沉淀 / JSONL 备份已用 TS 重新实现（非旧 Python）：
  BM25 k1=1.5,b=0.75 + 30 天半衰期；workingTier 0/1；flush 压力；autoSink 摘要索引（不进注入）；
  `memorycommit/src/core/backup.ts` JSONL 备份（header/state/eof + sha256）。
- 升级前快照：`backups/pre_ts_convergence_20261217_1930.zip`（源文件备份，供回滚）。
- 完整工程方案：`memorycommit/docs/harness-engineering-spec.md`；
  验证记录：`memorycommit/docs/verification.md`；阶段汇总：`memorycommit/docs/v1-core-release-summary.md`。

## 迁移/回滚

- 回滚：解压 `backups/pre_ts_convergence_20261217_1930.zip` 或 `git checkout <baseline> -- <files>`。
  旧版本在 git 历史中，工作树不保留。
- 旧数据（DB / 原文链 / 备份）**没有删**（都在外部数据目录），只是新引擎不 import 旧 SQLite。
- 数据安全：`*.db` / `*.jsonl` / `backups/` / `.temp/` 仍在 `.gitignore`。


- 自主旧库查询：LLM `memory_search` 和 `/记忆 搜索` 现同时只读 legacy ledger + legacy memory_core；旧档以 `archive`/`legacyTable` 标注，不是 Active Memory、不参与注入或证据。详见 `memorycommit/docs/autonomous-legacy-search.md`。


- 旧导入毕业（2026-12-20）：895 条 ledger 迁移 + 107 条 memory_core 补充已导入并转正为 active；67 条 auto_sink 保留 `autoSink:true`。详见 `memorycommit/docs/legacy-import-graduation.md`。
