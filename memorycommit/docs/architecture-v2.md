# MemoryCommit 目标架构 — 第一轮实施记录

> 后续更新（2026-12-18 第二轮）：见 architecture-optimization-round2.md。原始会话已移出 state.json 文本存储、检索策略分离、retrieval_eval 改走 TS Bridge。本文件保留第一轮记录。

状态：2026-12-18 · 架构搭建轮（TypeScript-first 模块化单体）
范围：现有 astrbot_plugin_memory_commit 仓库。本文记录已落地的架构、能力保留决策、验证结果，以及需要负责人裁决的冲突。

## 0. 结论

本轮把对话编排从 Python 宿主收回到 TypeScript ConversationRuntime，并补齐了领域层的持久关系、双时间、质量维度、Sliding Window、Session Summary、只读 Legacy History、ModelAdapter 与 repository 读取契约。正式记忆的写入仍只有 MemoryCore 的 Proposal → Validation → Commit 一条路径；Python 只保留 AstrBot 事件 I/O、owner 认证和回复文案。

没有引入新数据库、向量库、图数据库、消息队列或新服务。Active Memory 仍是一个原子写入的 JSON 文档；Legacy History 仍是单独的只读 SQLite 档案库。

## 1. 仓库审计摘要（改造前）

- 唯一引擎是 memorycommit/src/core 的 TypeScript MemoryCore；已有 152 个 TS 测试。
- Python main.py 是注册器，但 ts_core_integration.py 仍负责 on_llm_request 的 search→egress→prompt 注入、响应侧泄漏检查的临时 guard（_last_egress）、提案拼装 quote→UTF-16 span→snapshot→commit、_last_sources 反查。这是本轮最主要的边界违规。
- 已有成熟能力：schema whitelist、snapshot CAS、逐字证据 span、tombstone/suppression、confirmation queue、high-impact 路由、audience/leak gate、injection budget、working memory、flush、auto-sink、Dreaming 预算与 cycle guard、hypothesis expiry、legacy 只读打开、备份/恢复、自检。
- 旧 Legacy History 曾被桥接层 legacy_search 经 readLegacyLedger 分类后读出；同一 legacyClueGraph 还参与 MemoryCore.search。两条都把历史档案放回了 Active 认知路径。
- 旧 MemoryItem 没有持久关系，没有显式的 validFrom/validTo/recordedAt/revisedAt，质量判断没有拆成独立维度；proposedRelations 只被 schema 接受，却从未持久化。
- 基线：TS 152 tests、Python 55 tests；main.py 行/分支 100%。

## 2. 最终架构与依赖方向

~~~mermaid
graph TD
  main[main.py AstrBot 注册] --> integration[ts_core_integration.py owner门 / 事件映射 / 文案]
  integration --> bridge[ts_core_bridge.py JSON-lines 客户端]
  bridge --> cli[bridge/cli.ts stdio loop]
  cli --> dispatcher[BridgeDispatcher]
  dispatcher --> runtime[ConversationRuntime]
  dispatcher --> core[MemoryCore 唯一写入裁决]
  dispatcher --> legacy[LegacyHistoryReader 只读]
  runtime --> window[sliding-window]
  runtime --> context[context-builder]
  runtime --> core
  core --> gates[gate-write / gate-egress]
  core --> store[TransactionalStore JsonFileStore InMemoryStore]
  core --> rel[relationship-graph]
  core --> dreaming[dreaming bounds]
  core --> repos[ActiveMemoryRepositories read views]
  store --> active[active/state.json schema v2]
  legacy --> history[legacy-archive ledger.db read-only]
  model[ModelAdapter port + MockModelAdapter] -. 无存储依赖 .-> runtime
  oldmigrate[旧 migrate/* 仅离线保留 未接线] -. 不进入 Active .-> legacy
~~~

依赖规则：

- main.py → ts_core_integration.py → ts_core_bridge.py → bridge/cli.ts → BridgeDispatcher → ConversationRuntime / MemoryCore → store。没有反向的 Core → Python 依赖。
- Core 不依赖 model vendor；ModelAdapter 不 import MemoryCore、store 或数据库。
- LegacyHistoryReader 只依赖只读 SQLite 与 layout 校验，不 import MemoryCore 的写入路径。反过来 Active Memory 不依赖它。
- 旧 migrate/* 工具只保留给离线测试，不再有 runtime 调用点。

### Architecture Decision Records（ADR）

- ADR-001 对话策略归 TypeScript。Context：Python 曾负责检索→出口→注入与提案拼装。Decision：ConversationRuntime 拥有 prepareRequest/completeResponse/proposeFromUserMessage；Python 只做事件/上下文映射与结果应用。Consequence：策略可被 TS 测试、版本一致，代价是 bridge 协议新增三个 operations。
- ADR-002 一个 Active 文档、一份 Legacy SQLite。Decision：Active Memory 仍用 JsonFileStore 原子事务；Legacy 只能 LegacyHistoryReader 只读。Consequence：不增运维组件，跨库无写连接；旧 migration 工具不进入 runtime。
- ADR-003 关系是持久数据且仍由 Core 裁。Decision：MemoryRelationship 写入 proposedRelations，与 item 同事务；所有读经 Core/list 接口，图算法只做有界 BFS。Consequence：未来回忆/修订有稳定图，但无独立图库。
- ADR-004 加法 schema 迁移而非破坏性改写。Decision：schemaVersion 1→2 在 hydrate 归一化，首次写事务落盘；backup 两者都读。Consequence：可回退，旧数据不丢；迁移函数是唯一版本门。
- ADR-005 Session context 不等于 Memory。Decision：sliding window 是临时上下文；summary 留在 conversationSessions，不进入 items/检索。Consequence：连贯性靠 window，长期知识仍须走 Proposal。
- ADR-006 Model adapter 是端口，不拥有存储。Decision：ModelAdapter 仅完成/健康/能力，timeout helper 统一；Mock 用于测试。Consequence：不部署本地模型也保持 conversation/active 读可用；真实 provider 接线是后续。
- ADR-007 Legacy 不进入默认认知。Decision：默认 active search/dreaming/evidence/关系目标都排除 migrationRunId/legacy_import；legacy clue graph 不进 MemoryCore.search。Consequence：保全历史不等于继续供养 Active；既有数据处置待负责人决定（C1/C3）。

## 3. 最终目录结构（新增/关键）

~~~text
memorycommit/src/
  application/conversation/
    conversation-runtime.ts     # prepareRequest / completeResponse / proposeFromUserMessage / session summary
    sliding-window.ts           # estimateConversationTokens / buildSlidingWindow
    context-builder.ts          # 有序、来源分离的 context sections
  core/
    dual-time.ts                # aggregateTimeQuality / earliestValidFrom / isValidityExpired
    quality.ts                  # reliability / sourceQuality / maturity 等独立维度
    relationship-graph.ts       # 有界 BFS、方向、去环
    types/conversation.ts       # ConversationMessage / SessionSummary / ConversationSessionState
    types/relationship.ts       # RELATIONSHIP_TYPES / MemoryRelationship
    legacy-history/legacy-history-reader.ts   # 唯一 runtime Legacy History 入口
    repositories/active-memory-repositories.ts # items/sources/relationships/sessions/proposals 只读视图
    store/schema-migrations.ts  # v1 → v2 加法迁移
  model/model-adapter.ts        # ModelAdapter / completeWithTimeout / MockModelAdapter
  tests/unit/                   # 新增架构测试（见 §13）
~~~

主要修改的既有文件：bridge/bridge.ts、core/memory-core.ts、core/search.ts、core/dreaming/snapshot-builder.ts、core/gate-write/evidence-guard.ts、core/gate-write/schema-guard.ts、core/store/db.ts、core/store/storage-layers.ts、core/types/*、index.ts、ts_core_integration.py、ts_core_bridge.py、main.py。

## 4. Existing Capability Preservation Matrix

分类：A=Preserve，B=Refactor，C=Replace，D=Retire。

| 能力 | 原实现/证据 | 决策 | 新归属与验证 |
|---|---|---|---|
| Proposal → validation → commit | MemoryCore.commitProposal + commit-pipeline；admission/schema 测试 | A，关系扩展 | MemoryCore.commitProposal 仍是唯一内容写入入口；新增 proposedRelations 同事务持久化与目标校验 |
| Source provenance / evidence span | recordSource 不可变 + evidence-guard 精确 slice；红队回归 | A | 保留；另禁止 legacy_import source 作为新证据 |
| 去重 / conflict | proposal digest 幂等、tombstone、resurrection queue、conflict 关系枚举 | B | 幂等保留；conflicts 现为持久关系类型，关系随 proposal 原子写 |
| Candidate / confirmation | admission-engine + confirmation queue + high-impact 全量确认 | A | 保留原门；runtime 提案仍经 commitProposal 返回 queueId |
| Tombstones / suppression | tombstone.ts、replay gate、purge 层 | A | 保留；purge 同步清理关系与 session 残留 |
| Lifecycle / retention | working memory、flush、expiry、archive | A | 保留；双时间 validTo 过期不再进入默认检索 |
| Disclosure / audience / privacy | audience-policy、leak-checker、egress-pipeline、injection budget | A | 保留并移入 TS runtime 编排；测试 locked audience 注入 |
| Subject / context / roleplay 分离 | subject 字段、frame、isRoleplaySegment、persona partition | A | 保留；Persona 与 MemoryItem 仍是不同模型 |
| BM25 + 中文 tokenizer | tokenizeMemoryText、bm25Scores | A | 保留；MemoryCore.search 不再带 legacy clueGraph |
| Time decay / ranking | timeDecay + working tier + importanceHint | B，部分 | 保留为排序提示；本轮新增 valid-time expiry 过滤；按类型的时间语义是后续项（未伪造完成） |
| Clue-based / graph-assisted retrieval | clue-graph.ts + legacyClueGraph + 2-hop expansion | D（默认路径） | MemoryCore.search 默认排除 legacy clue graph；纯 searchMemoryItems clueGraph 仅留单元测试/离线能力 |
| Context injection / token budget | injection-budget.ts、renderPromptMemoryBlock、冷却 | A | 由 ConversationRuntime.prepareRequest 调用；返回 promptBlock/retrieval/guardActive |
| Dreaming budgets / cycle isolation | dreaming-guard、snapshot-builder、DreamingCycleGuard | A | 保留；snapshot 输入排除 legacy_import 来源与 migrationRunId 条目 |
| Hypothesis expiry / anti-self-reinforcement | hypothesis TTL、HYPOTHESIS_CANNOT_SUPPORT | A | 保留；relations 目标校验不放松 |
| Model adapter / degraded operation | QwenLocalModelClient、LeakChecker、DreamingModelPort | B | 新增通用 ModelAdapter + Mock + timeout；旧 Qwen 客户端仅作 leak/dreaming 可选依赖，未部署 |
| Retrieval evaluation / golden | retrieval_eval.py（离线统计+golden） | A（离线工具） | 作为 Python 计算/评测工具保留，不拥有活跃状态，不写 Active |
| Existing tests / migration utilities | 152 TS + 55 Python 测试、legacy importer/promotion | B；migration 的 runtime 接线 D | 原测试保留并调整到新边界；旧 migrate/* 保留离线测试，不再被 bridge 调用 |
| Working memory / flush / auto-sink / backup | TS 重写模块及测试 | A | 保留；备份接受 schema v1/v2 并由统一迁移归一化 |
| Python 对话编排（旧） | handle_request 搜索/出口/注入；memory_propose 拼装；_last_egress | B → 移入 TS | ConversationRuntime 接手；Python 只转发 source/context/history/text 并应用 TS 返回的 window/promptBlock |
| Legacy 显式检索（旧） | bridge.legacy_search → readLegacyLedger 分类 | C | LegacyHistoryReader 直接读只读原表、标记 archive/timeQuality；不再分类 |

## 5. 领域模型（本轮落地）

### 5.1 MemoryKind 与 MemoryItem

ItemKind 现为：fact、profile、experience、state、hypothesis、lesson、opinion、observation、investigation。仍然共享同一个 MemoryItem 结构，不为每种类型建独立引擎。

MemoryItem 新增/明确的字段：validFromUtc、validToUtc、recordedAtUtc、revisedAtUtc、timeQuality；保留 evidenceSpans、supportingSourceIds、distinctDayCount、disclosure、highImpactDomain、expiresAtUtc、corePinned 等。MemorySource 的 validTimeUtc 与 recordedAtUtc 保持来源级真相。

### 5.2 双时间语义

- Valid Time：validFromUtc/validToUtc 表示信息何时成立；null 表示未知/开放；来自来源 validTimeUtc 的最早已知值或提案显式提供。
- Record Time：recordedAtUtc=首次写入，revisedAtUtc=最近修订；createdAtUtc/updatedAtUtc 保留兼容。
- timeQuality 为 exact/approximate/unknown，来源聚合规则：全 exact→exact，全 unknown→unknown，混合→approximate。unknown 不被伪装为 exact。
- 默认检索会过滤 validToUtc <= now 的条目；已归档过期假设仍按原规则。
- 未做“事件时间→记录时间”的自动推测；新提案可显式传 validFromUtc/validToUtc/timeQuality，现有模型提案从来源取其最早有效时间。

### 5.3 独立质量维度

core/quality.ts 的 assessMemoryQuality(item, sources) 返回五个互不混合的字段：reliability（low/medium/high，基于跨日证据量）、sourceQuality（weak/moderate/strong，基于来源类型）、maturity（initial/developing/established，基于生命周期与证据天数）、timeQuality、lifecycleStatus。没有单一 confidence 分数。Usage Eligibility 继续由 audience/egress 的 deterministic AudienceDecision 决定；模型只能附加 discretionary leak check，不能作为唯一授权。

### 5.4 持久关系

core/types/relationship.ts 定义 RELATIONSHIP_TYPES：supports、conflicts、related、derivedFrom、updates、supersedes、concerns、belongsTo、before、after、causes、cluster_of。MemoryRelationship 含 id、fromItemId、toItemId、type、createdAtUtc、可选 validFrom/validTo/timeQuality、sourceIds、evidenceSpans、createdBy、proposalId。

关系只由 commitProposal 的 proposedRelations 在同一 store.transact 中写入；目标必须存在于 Active Memory 且不能是 legacy-import 条目；重复的三元组去重；supports/cluster_of 仍拒绝 hypothesis。读 API：MemoryCore.listRelationships、traverseRelationships（最多 5 跳，默认 1）；purge 清除悬空关系。未实现图算法平台。

### 5.5 Proposal 契约

MemoryProposal 增加可选 operation（当前只允许 create）、validFromUtc、validToUtc、timeQuality。schema-guard 校验这些字段和关系词汇；ALLOWED_PROPOSAL_KEYS 仍严格白名单。更新/取代的 ProposalOperation 与自动旧版本迁移留待后续，不伪造已支持。

## 6. Sliding Window 与 Session Summary

- application/conversation/sliding-window.ts 的 buildSlidingWindow 以 token 预算（非条数）为策略：system 消息作为固定前缀始终保留；其余按 user 起始的轮次分组，从最新组向前装入完整组；下一整组放不下就停，不拆 user/assistant 组；最新组即使超预算也整组保留并标记 overBudget。
- 估算函数 estimateConversationTokens 对 CJK 逐字、其他字符约 /4；可通过 JJ_MEMORY_CONTEXT_TOKEN_BUDGET 配置（Python 默认 4096）。system instructions 不占 window 预算。
- ConversationRuntime.prepareRequest 接收平台传入的 history（来自 AstrBot req.contexts 的 OpenAI-format 消息，Python 只做 shape 过滤），把 TS 计算出的 window 仅作为返回值（Python 不写回 req.contexts；2026-12-21 修复：写回会被 AstrBot 持久化，永久截断历史）；当前用户 message 始终由 req.prompt 单独保留。
- context-builder 按固定顺序产出相互独立的 sections：system_instructions → persona → session_summary → recent_window → active_memory → current_user_message；空项省略。memory block 仍通过 AstrBot 现有 system_prompt 追加约定返回。
- session summary 只存在 conversationSessions[sessionId].summary，经 ConversationRuntime.setSessionSummary/getSessionSummary（bridge: session_summary_set/get）读写。它是 session-scoped，不是 MemoryItem，不进入 item 表/检索；本轮不自动调用 LLM 生成摘要。
- ConversationSessionState 另存 lastUserSourceId/lastUserMessageId/lastUserText（用于提案证据绑定）与 pendingEgressGuard（响应侧泄漏检查上下文），不复制完整 conversation transcript。

## 7. Active Memory / Legacy History 隔离

- Active Memory：一份 JSON state（active/state.json），schemaVersion 2，新增 relationships 与 conversationSessions，继续使用原 TransactionalStore（JsonFileStore 的锁、临时文件+fsync+rename）。v1→v2 是纯加法迁移，读入时归一化，首次写事务落盘为 v2；backup 仍接受 v1 metadata。
- Legacy History：core/legacy-history/legacy-history-reader.ts 唯一 runtime 入口。使用 DatabaseSync({readOnly:true}) + PRAGMA query_only 并经过 layout 路径断言；读 memory/profile 原表，输出 legacyId、legacyTable、content、createdAtUtc、validTimeUtc、timeQuality、archive:true、notice。没有写接口，search 前后文件 SHA-256 不变（测试）。
- 默认 Active 检索排除 migrationRunId 条目；Dreaming snapshot 排除 migrationRunId item 与 legacy_import source；新 proposal 的 evidence 如果引用 legacy_import source 被 evidence-guard 拒绝（LEGACY_HISTORY_NOT_EVIDENCE）；关系目标为 legacy 条目按不存在处理；MemoryCore.search 不再读取 legacyClueGraph。
- bridge 的 legacy_search 已改为 LegacyHistoryReader，不再调用会重新分类的 readLegacyLedger。Legacy 不可用时 isAvailable=false，搜索返回空结果，Active Memory 正常读写（无需 Legacy）。
- 旧 migrate/*（legacy-ledger-runner、importer、promotion）只被测试离线引用；本轮没有运行迁移/晋升，没有写 legacy 库。

## 8. Core 写入管线

所有模型/Dreaming/新内容的 formal write 走：构造 Proposal → validateProposalSchema（白名单/类型）→ snapshot CAS（runId/hash 匹配）→ evidence guard（逐字 span、speaker/frame、legacy 来源、关系目标）→ checkTombstones/suppression → evaluateAdmission（阈值/高影响→pending_confirm/hypothesis TTL）→ persistItem → persistProposalRelationships（同事务）→ CommitReceipt + rejection/alert 日志。proposal digest 幂等。

ConversationRuntime.proposeFromUserMessage 是 AstrBot memory_propose 的 TS 组装点：校验 session.lastUserSourceId、messageId、文本一致、quote 逐字子串，使用 JS UTF-16 偏移，captureSnapshot，commitProposal；不再由 Python 拼 proposal。

未完成的边界（必须裁决，见 §15）：owner lifecycle 动作（approve/reject/forget/deny/promote/flush/autoSink/persona）仍是 MemoryCore 的受控方法，不是通过 Proposal；operation 仅 create，尚未实现 update/supersede 的语义校验与旧版本状态转换。

## 9. 存储与 Repository 契约

- CoreState schemaVersion: 2；新增 relationships: Record<string, MemoryRelationship>、conversationSessions: Record<string, ConversationSessionState>。
- 新增 core/repositories/active-memory-repositories.ts：MemoryItemRepository、SourceRepository、RelationshipRepository、ConversationSessionRepository、ProposalRepository 与 createActiveMemoryRepositories(store)，都读取同一份 Active snapshot，不引入第二 DB。TransactionalStore 仍是写事务单位（core 控制），避免从 repository 绕过 core 写。
- 删除安全：PrimaryStateLayer 现在按悬空 item/source 与 hash 清关系，也清 session summary 残留；residualCount 也包含关系证据与 summary 文本。
- 迁移：migrateCoreState v1→v2，对非对象/未知版本显式报错；JsonFileStore hydrate 与 backup parse 都过同一函数。

## 10. TypeScript / Python 职责边界

- Python 仅剩：AstrBot hook/command 注册与参数解析；owner 认证；事件→平台字段/source/context 的 transport 映射（build_astrbot_source、build_astrbot_egress_context）；把 req.contexts 以结构化 text 过滤为 history 传给 TS（不写回 window；上下文归 AstrBot 管理）；调用 bridge 的新三类操作 conversation_request / conversation_response / conversation_propose；命令与文本呈现；后台 housekeeping/评测的触发。
- Python 的 _last_sources 已移除；_last_egress 变为只含 bool 的 pending guard（用于桥失败时 fail-closed 的设置），不再持有 context/itemIds 策略。memory_propose 不再调用 capture_snapshot/commit_proposal，也不再自己拼 evidence span。
- 新 bridge ops：conversation_request、conversation_response、conversation_propose、session_summary_set/get、list_relationships、traverse_relationships；旧 record_source/commit_proposal 等 Core 表面保留给 admin/兼容。
- Python 保留 retrieval_eval.py 离线评测工具（无 Active 写权限）和 TS bridge 客户端，未成为第二内存引擎。

## 11. Model Adapter 契约

core/model/model-adapter.ts：ModelAdapter { id; capabilities(); health(); complete(request, {signal?,timeoutMs?}) }；ModelRequest 有 messages/responseFormat/responseSchema/taskLabel；ModelResponse 有 text/parsed/usage；ModelAdapterError 的 code 为 MODEL_UNAVAILABLE / MODEL_TIMEOUT / MODEL_PROVIDER_ERROR / MODEL_INVALID_RESPONSE。completeWithTimeout 提供 typed timeout 并 abort；MockModelAdapter 支持 scripted replies、delay、error、json 解析与 health。该 port 无存储 import。本轮没有把通用 ModelAdapter 接到真实 LLM（AstrBot 仍自己调用其 LLM；旧 QwenLocalModelClient 仍是 leak/dreaming 的可选依赖，本地 Qwen 未部署）。

## 12. 本轮完成代码（概要）

- 新领域/契约：core/types/relationship.ts、core/types/conversation.ts、core/quality.ts、core/dual-time.ts、core/relationship-graph.ts、model/model-adapter.ts、core/repositories/active-memory-repositories.ts、core/legacy-history/legacy-history-reader.ts、core/store/schema-migrations.ts、application/conversation/{sliding-window,context-builder,conversation-runtime}.ts。
- 改造：MemoryCore（关系持久化、关系读 API、双时间字段、legacy 过滤）、schema-guard、evidence-guard、search、snapshot-builder、db.ts、backup.ts、storage-layers.ts、bridge.ts、Python hooks/bridge、index exports。
- 测试：新增 conversation-runtime、relationship-domain、schema-migration、legacy-history-reader、model-adapter、active-memory-repositories、architecture-boundaries；更新 4 个 Python hook 测试的接口断言并新增 history/window 集成测试；schema-guard 对 observation/investigation 的旧拒绝断言更新为新 ontology。

## 13. 实际验证

最终门禁（本轮最后一次执行）：

- npm run typecheck：通过
- npm run lint：通过
- npm test：184 passed（TS）
- npm run test:coverage：TS source line 覆盖率 ≥90（最终 91.55% 左右）；分支 78.77%、函数 87.71% 为参考值
- Python：56 passed；Python source line 93.85%、branch 89.63%、combined 92.76%；main.py line+branch 100%
- .venv/Scripts/python.exe tools/check.py：通过（含 repo lint、TS lint/typecheck、TS/Python tests、coverage、git diff check）

README 与 AGENTS 的基线数字已同步。

变异验证（测试可失败）：临时把 sliding-window 的 available 改为 1_000_000 后，conversation-runtime.test 的预算用例失败（0 !== 2）；恢复后同一用例 10/10 通过。sliding-window.ts 的 SHA-256 前后一致：07acc193716c6d96bec7cba52d1fe180991e5bf4cdf6ea6eb756e3f9cbff6386。

## 14. 已知限制与未完成（明确区分已实现）

1. ProposalOperation 只实现 create；update/supersede 与旧版本状态转换未实现，仅关系词汇/字段做好准备。
2. owner lifecycle 动作（confirmation approve/reject、forget、deny、promote、flush、autoSink、persona、purge）还不是 Proposal 形式；它们仍是 Core 的受控方法。这与指令“所有 formal changes 走 Proposal”存在张力，需裁决是否下一轮统一。
3. 现有 active state 里可能已有历史迁移产生的 migrationRunId items 与 legacyClueGraph/summary views。本轮从默认检索、Dreaming、evidence、关系目标过滤了它们，但没有删除/移动既有数据，也没有迁移 persona/summaries；需负责人决定历史数据的最终处置。
4. 旧 migrate/*、legacy-promotion.test、migration.test 仍在；它们不在 runtime 调用路径，但尚未物理删除/标记 deprecated 导出。是否正式退役需决定。
5. 通用 ModelAdapter 未接入真实调用链；AstrBot 的 LLM 调用仍由宿主流程发起。对话摘要不会自动生成（只提供 boundary，由 owner/调用方 setSessionSummary）。
6. 类型感知时间衰减：我们添加了 validTo 过期过滤与双时间字段，但仍保留旧的 createdAt 半衰期作为排序提示（未按 fact/opinion/experience 等完全差异化），需后续 ranking 轮处理。
7. AstrBot 的真实 ProviderRequest.contexts 形状未在真实 AstrBot 实例上端到端验证；目前由 Python _astrbot_history 按 role/content 字符串做宽松过滤，fake/Node bridge 测试覆盖。若真实环境 contexts 是多模态 content array，会被忽略而非误解码。
8. 旧全量 state 仍在一个 JSON 文档中；规模/性能沿用原事务模式，未上 multi-DB。
9. ModelAdapter 的 responseSchema 目前在 Mock 中只做 JSON parse、未做 JSON Schema validation。
10. 尚未提交 commit，未推送远端。

## 15. 冲突与待负责人裁决

| # | 冲突/问题 | 本轮处理 | 可选路径 |
|---|---|---|---|
| C1 | 既有 active state 已含 legacy_import 数据（旧指令迁入），新指令要求 Legacy History 仅独立读档 | 默认检索/Dreaming/evidence/关系目标全部排除 migrationRunId；数据未删 | A. 确认旧导入数据归档冻结，后续按 archive 输出或一次性迁出（不可逆需备份）；B. 保留为受限只读历史视图；C. 允许用户显式唤醒后按新提案路径再入 |
| C2 | 现有写入仍有 owner lifecycle 直接 Core 方法，不是 Proposal | 未强改；保留原行为并测试 | A. 下一轮把 lifecycle 动作改造成 proposal 子类型并统一 audit；B. 确认 lifecycle 操作不受该条款约束，只约束 content writes |
| C3 | 当前 active state 仍有 legacyClueGraph（旧线索图），新指令禁止进 Active relationship | 搜索已不使用，数据保留 | A. 冻结为 legacy-only sidecar 并命名隔离；B. 后续删除需备份和审批；C. 将该图重建成新 relationships 不推荐 |
| C4 | 旧 migrate/import/promotion 代码仍在仓库并可被测试导入 | bridge 已不再调用（legacy_search 已换 LegacyHistoryReader）；保留离线测试 | A. 标记 deprecated 并在下一轮删除；B. 留为离线迁移审计工具；C. 立即删除 |
| C5 | 指令希望 TS 负责 model invocation；AstrBot 仍在自己发起 LLM 调用 | ConversationRuntime 负责上下文/检索/提案，LLM 仍由 AstrBot 流程调用；通用 ModelAdapter 已建但未接线 | A. 后续把 model adapter 接到 AstrBot provider 边界（需宿主 API 研究）；B. 接受 AstrBot provider 为 model adapter，TS 管策略 |
| C6 | 指令要求 Python 仅 computational utility / platform adapter | Python 还保留 command/presentation/owner auth/retrieval eval/housekeeping 触发 | A. 视为平台适配允许范围；B. 继续迁移 command 文案到 TS/独立呈现层（下一轮） |

## 16. 后续实施建议（建议顺序）

1. 负责人裁决 C1–C6，先处理数据处置(C1/C3) 与 lifecycle 写路径(C2)。
2. 给 ConversationRuntime 接入真正的 AstrBot history 测试与真实 provider 边界验证；补 session summary 自动触发（仍 session-only）与摘要输入边界。
3. 统一 Proposal 操作子类型：update/supersede、修订链、撤销/否认/历史关系，逐一兼容旧确认队列。
4. 实施类型感知检索/时间衰减与 retrieval evaluation 金标准；补统计注入误差与评估。
5. 清理旧 migrate/* 与 legacy 图存储；把 legacy 只读查询加入 UI 的明确“历史档案”呈现。
6. 分拆过大的 memory-core（后续重构，不在本轮）；扩充 boundary lint 到 CI。
