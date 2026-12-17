# MemoryCommit Core — Lean TypeScript Edition（唯一记忆引擎）

这是从 sandbox 旧 Python 系统收敛出来的 **唯一记忆引擎**（Node.js / strict TS）。
AstrBot 侧只剩薄宿主：注册命令/hooks/工具，转发给 stdio JSON-lines bridge；
所有写入闸、确认队列、出口闸、搜索、persona、Dreaming、迁移都在本包的 `MemoryCore` 里。

- 运行环境：Node.js ≥ 22（本机验证 Node 24.22.2；devDependencies: typescript + @types/node）
- 当前状态：**152 passed / 0 failed**（`npm test`），`npm run typecheck` 通过
- Python 旧 Ledger / Python `memory_core` 已删除；不存在第二引擎，也没有双写

## Quick start

```powershell
cd C:\Users\20708\Desktop\_sandbox_clean\memorycommit
npm install           # devDependencies only
npm run build         # → dist/ ，含 dist/bridge/cli.js
npm run typecheck
npm run lint          # TS lint（unused + noImplicitReturns）
npm run check         # lint + typecheck + test:coverage
npm test
```

`npm test` 使用 `scripts/run-tests.mjs` 进程内导入所有 `dist/tests/**/*.test.js`（标准 node:test 断言，
失败退出码非 0）。

## 运行闭环

```
AstrBot
  └─ main.py（65 行薄宿主；只注册/转发）
       └─ ts_core_integration.py（owner 门、命令/工具文案、异常吞咽）
            └─ ts_core_bridge.py（持久 Node 子进程，JSON lines over stdio）
                 └─ node memorycommit/dist/bridge/cli.js
                      └─ MemoryCore（唯一裁决者，state.json）
```

- 状态路径：`JJ_MEMORY_TS_STATE`，默认 `D:\jingjingMemory\active\state.json`。
- owner 名单仍读 `JJ_MEMORY_DIR\owners.json` / `JJ_MEMORY_OWNERS`，与旧口径一致。
- 群聊仍由 `unified_msg_origin` 含 `GroupMessage` 判定；非 owner 私聊被拒绝。
- 环境变量：`JJ_MEMORY_TS_NODE` / `JJ_MEMORY_TS_SCRIPT` / `JJ_MEMORY_TS_TIMEOUT`
  可覆盖 Node、bridge CLI 路径、超时；`JJ_MEMORY_TS_LOCAL_ENDPOINT` / `JJ_MEMORY_TS_LOCAL_MODEL`
  给本地 Qwen 客户端。

## 宿主接口

`/记忆` 命令（owner）：

| 子命令 | 作用 |
|---|---|
| 状态（或无参数） | 来源/条目/待确认/拒绝计数，leakCheckerHealthy |
| 搜索 关键词 / 唤起 关键词 | BM25（k1=1.5,b=0.75）+ 30 天半衰期 + clue/2-hop graph；CJK 双字滑窗，命中的 search 会 touch 访问数 |
| 待确认 / 看 queueId | 列出 [C] 队列；diff + 逐字 evidence spans |
| 确认 queueId / 拒绝 queueId [原因] | 仅 owner；高影响不可批量确认；配额/过期默认拒绝 |
| 压制 topicSlot / 删除 原文 | 写 Suppression / Tombstone |
| 原话 关键词 | TS sources 列表（不读旧档） |
| 人格 ... | `list / 加|key|content[|priority] / 改|id|content / 删|id / 排|id1,id2` |
| 容量 [N\|确认] | 工作记忆名额 / 换班（tier1 ↔ 最近≥2次命中的 tier0） |
| 冲刷 [确认] | 信息冲刷计划 / 一次降一级（tier1→0，tier0→archived） |
| 沉淀 | 手动触发自动沉淀摘要索引（自动版由 JJ_MEMORY_AUTO_SINK_EVERY 触发） |
| 备份 [文件名] / 导入 <文件名> | JSONL 备份到 DATA_DIR/backup 并校验 sha256 |
| 导出 [文件名] | 导出 Markdown 到 DATA_DIR/exports，同名不覆盖 |
| 链 [N] | 最近提交回执 + 拒绝日志（只读） |
| 访问 [N] | 按 accessCount 的访问排行（迁移带旧 access_count） |
| 自检 | bridge health + Core 结构自检（orphan refs/spans/audit/eventSeq） |
| 帮助 | 用法 |

LLM 工具（owner，7）：`memory_search` / `memory_propose` + 旧 `memory_write`、`memory_forget`、`memory_deny`、`memory_profile`、`memory_persona`（list 只读）。
注入预算：slots 4 / max_chars 420 / 每项 80 字（Python 200 query 实测，见 docs/injection-budget-tuning.md），cooldown25min 未实测；env 可调 JJ_MEMORY_INJECT_*。

Hooks：`on_llm_request` → observe user Source → 搜索 → 出口闸 → `req.system_prompt` 追加
`promptBlock`；`on_llm_response` → 记 assistant Source。

## 工程方案功能（全部在 `src/core`）

| 能力 | 文件 |
|---|---|
| 类型/枚举/reason codes | `src/core/types/constitution.ts` 等 |
| D 盘 active/legacy 写守卫 | `src/core/storage/layout-resolver.ts` |
| 事务 / JSON 库 / CAS | `src/core/store/db.ts`、`ledger/cas.ts` |
| StorageRegistry + purge 各层 | `src/core/store/storage-registry.ts`、`storage-layers.ts` |
| 指纹 / 墓碑 / replay gate | `src/core/ledger/fingerprint.ts`、`tombstone.ts` |
| schema 白名单 / 证据 / 准入 / 原子提交 | `src/core/gate-write/*` |
| [C] 确认队列 / 配额 / 超时 | `src/core/confirm-queue/confirmation-queue.ts` |
| audience / D0–D3 / 第三方 / diary floor | `src/core/gate-egress/audience-policy.ts` |
| leak 规则 + 可选本地模型 / scoped fail-closed | `src/core/gate-egress/leak-checker.ts`、`egress-pipeline.ts` |
| persona core 只读 / self owner-only | `src/core/persona/persona-manager.ts` |
| Dreaming 只读快照 + 预算/三锁/过期 | `src/core/dreaming/*` |
| BM25 检索 / 30天半衰期 / 线索加权+两跳联想 | `src/core/search.ts`、`src/core/clue-graph.ts` |
| 工作记忆 0/1 层 / activation | `src/core/working-memory.ts` |
| 信息冲刷 / 保留指数 | `src/core/flush.ts` |
| 自动沉淀摘要索引 | `src/core/auto-sink.ts` |
| JSONL 备份 / 校验 | `src/core/backup.ts` |
| 链 / 访问 / 自检 只读视图 | `MemoryCore.getCommitLog / getAccessSummary / selfCheck` |
| L-A..L-H 分类 / UTC 时间 / 导入 / 审计 | `src/migrate/*` |
| 平台适配器 / Qwen JSON client | `src/adapters/*` |
| JSON-lines bridge | `src/bridge/bridge.ts`、`cli.ts` |
| 默认策略 | `src/core/policy.ts`（`DEFAULT_POLICY` 唯一来源） |
| 红队 R01–R22 / 存储 CI guard | `src/tests/redteam/`、`src/tests/ci/` |

### 关键不变量（摘要）

- 单一写入口 `MemoryCore.commitProposal`：schema 白名单 → 快照 CAS → 墓碑/压制 →
  逐字 span/说话人/frame/关系 → 准入 → 原子写/入队；任何拒绝都有 `CommitReceipt` +
  `RejectionLogEntry`（+ schemaAlerts）。
- 高影响域永远 `pending_confirm`；单次陈述只是 candidate，`nominateForConfirm` 仅入 [C] 队列。
- 自动 fact/profile 门槛：≥2 独立 Source、跨 ≥2 UTC 日、literal、speaker=subject；
  `importanceHint` 永不进硬规则；hypothesis 有 expiresAtUtc 且不能 supports/cluster。
- 超时默认拒绝；每日配额 8 / 高影响 3；高影响整批批准直接抛错。
- 群聊 / unknown / 含未验证参与者 → 只 D3（banner 说明是出口披露边界，不是失忆）。
- request-side 注入只看 audience（owner_dm 无本地模型也可注入）；candidate 仅 owner_dm 可见并带 `[unconfirmed]`。
- 本地模型缺失只把 candidate-output 检查标为 degraded；fail-closed 仅用于受限 audience 且有 withheld items 的候选检查。
- 迁移：`openLegacyArchiveReadOnly` 只读 legacy 档；`prepareLegacyImport` 先回放墓碑、
  L-A..L-H、审计 unaccountedCount===0；同 migrationRunId 幂等。

## 千问未部署

后期部署接口与步骤见 `docs/local-model-deploy.md`；配置模板 `config/local-model.env.example`；
`npm run local-model:check` 探活，`--smoke` 再跑严格 JSON probe。`health` 的 `leakCheckerConfigured`
区分“未配置”与“已配置但不健康”。


`health.leakCheckerHealthy=false`（没有 `JJ_MEMORY_TS_LOCAL_ENDPOINT` 时）。
本地 Qwen 部署后设 endpoint/model：`QwenLocalModelClient` 走 `/health` 和
`/v1/chat/completions`，围栏 prompt + 严格 JSON schema，失败最多重试 1 次。
没有健康模型时 request-side 仍按 audience 注入（不再被 leak health 闸挡住）；candidate-output 只跑 deterministic 规则并标 degraded。

## 历史与回滚

- 升级前快照：`..\backups\pre_ts_convergence_20261217_1930.zip`
  （旧 Ledger、Python memory_core、旧 tests/docs 的原样源文件）。
- 旧系统已从工作树删除：没有旧引擎 import，没有 dual-write；git 历史可看 diff。
- 旧 legacy archive `D:\jingjingMemory\legacy-archive` 仍原样只读；2026-12-17 已把 jingjing-memory/ledger.db 受控迁入 active
  （L-H 后 895 candidate + 181 summary views、61 source、1 tombstone、5 persona、clue 1514 / memory_clue 4543 / memory_link 17163；audit unaccounted=0）。其他旧档仍未迁。
- 变更证据：`docs/verification.md`（手维护哈希清单已移除，避免随内容漂移）。

## Lean 范围说明

- 无向量索引、无网络服务、无桌面控制台。
- 旧 Python 的 BM25 / 工作记忆容量 / 信息冲刷 / 自动沉淀 / 备份 JSONL **已在 TS 重做**，
  不恢复旧 Python 引擎（见上表）；autoSink 索引不进搜索/egress/Dreaming/working/flush。
- 时间有限场景下 R13 独立蕴含复核、R17 微调 taint 仍未做流水线（见 verification）。
