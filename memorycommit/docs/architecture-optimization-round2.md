# MemoryCommit 第二轮架构优化记录

日期：2026-12-18（第二轮）· 范围：在现有实现上的定向优化，不是重画架构。

## 0. 结论

本轮把会话原文从 state.json 中拆出为独立的 append-oriented ConversationArchive，并将检索分成 internal(high recall) 与 injection(high precision) 两条明确路径；contested 现在在 egress 层也被确定性拒绝。离线 retrieval_eval 不再直接读取 state.json，而是经 TS Bridge 只读查询。Python 移除了一份残留的 audience 判定死代码；Bridge 返回加 protocolVersion。

未实现的两项最大缺口仍是：(1) Dreaming 还没有消费 archive cursor 的循环接线；(2) Proposal 仍只有 create，尚无 update/supersede/withdraw 的审批语义。详见 §2/§7。

## 1. 目标架构 vs 当前实现（第二轮前后）

| 领域 | 已确认目标 | 第二轮前 | 第二轮后 | 状态 |
|---|---|---|---|---|
| TS Core 唯一权威 | TS 拥有记忆规则与持久状态 | 已成立；ConversationRuntime 已接管对话编排 | 保持；仅新增 Core/TS 模块 | 达标 |
| 原始会话归档 | 独立 append-only 存储，不进 state.json | state.sources 含每条原始消息，state 整体重写 | ConversationArchive → conversation-archive.jsonl，每条消息独立 append；state.sources 只保留被证据采用的 source | 已落地主路径；归档保留策略/备份待做 |
| Active 证据来源 | 证据 quotation/source references | source 放在 state | ConversationRuntime 在 propose 时才 core.recordSource(archive record) | 达标 |
| 增量归档读取 | Dreaming 可通过持久 cursor 读 archive | 无 | ConversationArchive.readAfter + CoreState.archiveCursors + MemoryCore.get/setArchiveCursor + archive_read_after bridge op；尚未接 Dreaming cycle | 接口已实现，Dreaming 未消费 |
| 检索策略 | internal 重 recall；injection 重 precision | 同一 search；Python 在 runtime 里 filter status!='contested' | MemoryCore.searchForInjection + runtime 改用；contested egress reason=CONTESTED | 达标（阈值仍是后续工作） |
| 离线评测 | 不直接读写 state.json，走 TS Bridge | 读 state.json、复制 state 临时文件 | bridge 提供 state_fingerprint + retrieval_eval_cases；retrieval_eval 只调 bridge，schema v3 | 达标 |
| 写入操作 | create/revision/supersession/withdrawal | 仅 create | 仍仅 create；新增字段/关系只部分准备 | 未达标，列为 P1 |
| Dreaming | snapshot 隔离 + 审计 + archive 增量；只能 Proposal | snapshot/budget/guard 已有 | 未被本轮破坏；archive cursor 未接 | 部分 |
| 可观察协议 | 有协议版本/清晰失败 | BridgeResponse 无版本 | BRIDGE_PROTOCOL_VERSION=1 随每次响应返回 | 达标 |
| Python 边界 | 只做平台/调度/离线；不拥有记忆规则 | 大部分已回 TS；仍有 tag parse 等 | 删除 _is_restricted_context 死代码；删除 retrieval_eval 的 select_self_cases；仍有残留 | 部分 |
| Adapter 一致性 | 单一授权映射 | Python build_astrbot_source + TS AstrBotAdapter 两套 | 未改；TS adapter 仍基本 unused | 未达标，列为 P2 |
| Legacy 隔离 | 旧档不进默认检索/证据/关系 | 默认 filters 已加 | 保持；旧 migrate 模块仍保留 | 隔离达标、退役未做 |

## 2. 仍存在的架构问题（按优先级）

### P1 — 必须下一轮处理

1. **Dreaming 没接 archive。** ConversationRuntime 不再把普通消息写进 state.sources，可是 Dreaming 只会 captureSnapshot(state.sources/items)。因此当前 Dreaming 看到的 source 只是被证据采用的 source，不是全部原始对话；ConversationArchive.readAfter / archiveCursors 还没有被 runDreamingCycle 使用。必须先接上“读窗口 → 冻结快照 hash → 成功后提交 cursor → 失败不推进”，并重新验证证据来源完整性，再考虑扩大主动认知。
2. **Proposal 操作仍只有 create。** 没有 update / supersede / withdraw 的第一等 proposal 语义和审批流程，修订只能在有效证据生成新 item 后手动关系/确认。认知修正不得在审批前作为确认知识呈现；这条尚未用代码保证。
3. **归档 retention / backup 不完整。** ConversationArchive 已有 purgeByIds（用户授权 purge 时从 Core 级联），但还没有为 group/non-owner 设更短保留期，也没有定期 prune；state exportBackup 不包含 archive；archive 文件本身未进入现有 JSONL backup。Purge 之后旧历史备份不会被追溯修改（按实情说明即可，不能宣称可删）。

### P2 — 下一轮或随机会处理

4. **Python 残留策略。** memory_write_text 仍做 tag/level 解析、importance 默认值；memory_propose_text 把 LLM args 直接送 TS；ts_core_integration 仍有 in-memory 的 owner 判断与 fail-closed guard 标记（平台认证允许，guard 只是安全降级标志）。这些不是权威裁决，但属于可移的规则/规范化。
5. **Adapter 重复。** TS AstrBotAdapter/platformMessageToMemorySource 仍在 src/adapters/platform-adapter.ts 中基本无生产调用，Python build_astrbot_source 才是生产映射。需要选唯一权威实现（建议 Python 薄映射 + 把 TS adapter 移除或改成跨语言 fixture），不能让两份漂移。当前主要差异：Python 默认 validTimeUtc=now/timeQuality=exact，TS adapter 缺 timestamp 时为 null/unknown。
6. **检索 precision/排序。** searchForInjection 只是去 contested，没有最小相关分/歧义过滤；时间衰减仍是 createdAt 统一半衰期，未按记忆类型区分（state 时间敏感、fact 稳定等）；eval 的 selfEcho 不是质量证据。
7. **大文件与代码组织。** memory-core.ts 约 1600 行，仍承担门/查询/生命周期/存档接口；下一轮拆模块前必须先有边界测试，否则风险大于收益。

### P3 — 记录，不急着动

8. **Legacy 退役。** src/migrate/*、legacyClueGraph、legacySummaryViews、promote:legacy script、旧 promotion/migration 测试仍在。默认路径已过滤 legacy_import/迁移条目和 clue graph；没有明确证据前不得删旧档数据；旧 migrate 代码可先标 deprecated/移离线目录，保留审计。
9. **Proactive follow-up** 还未实现（设计确认：仅 owner 私聊、显式意义时间/意图、可以关闭）。不应急着加。
10. **Multimodal**：只有 text，内容里的 [Image]/[Audio] placeholder 要原样保留；目前没有单独测试保证，_astrbot_history 只接受 string content。输入 array/multimodal content 会被忽略而不是丢 placeholder。

## 3. 最终模块边界与责任

- application/conversation/conversation-runtime.ts：对话编排（prepareRequest / completeResponse / proposeFromUserMessage / session summary），依赖 MemoryCore 与 ConversationArchive。
- application/conversation/sliding-window.ts、context-builder.ts：预算窗口与有序上下文块。
- core/archive/conversation-archive.ts：原始对话归档，append-only；JSONL 文件位于 state.json 同目录 conversation-archive.jsonl（CLI 用 path.dirname(statePath)）；内存实例用于测试。无 state.json 写入。
- core/memory-core.ts：唯一 MemoryCore（Proposal→Validation→Commit、确认队列、tombstone、关系、生命周期、archive cursor 存取、purge cascade）。
- core/gate-write/*、gate-egress/*：schema/evidence/admission/tombstone/audience/leak/budget。evaluateAudienceForItem 现在对 contested 直接返回 CONTESTED 拒绝。
- core/gate-egress/audience-policy.ts：确定性 audience / privacy / usage eligibility。
- core/search.ts：recall 评分基础（BM25 中文 tokenizer + 时间衰减）；MemoryCore.search 内部召回；MemoryCore.searchForInjection 精确注入子集。
- core/retrieval/evaluation.ts：TS 侧的 self-recall 候选选择（排除 status/autoSink/migration/expired/validTo/空内容，id SHA 稳定排序）；不支付质量结论，只是回归信号。
- core/dual-time.ts、quality.ts、relationship-graph.ts、types/*：领域契约。
- core/legacy-history/legacy-history-reader.ts：唯一 runtime Legacy 读接口（只读 SQLite）。
- core/repositories/active-memory-repositories.ts：Active 读视图（items/sources/relationships/sessions/proposals）。
- core/store/*：CoreState/JsonFileStore、schema v2 迁移（现在包括 archiveCursors）。
- model/model-adapter.ts：vendor-neutral ModelAdapter + timeout + Mock（不拥有存储）。
- bridge/bridge.ts、cli.ts：JSON-lines 协议；protocolVersion=1；conversation_*、list_archive、archive_read_after、state_fingerprint、retrieval_eval_cases 等 op；CLI 把同一 ConversationArchive 注入 MemoryCore、ConversationRuntime。
- adapters/platform-adapter.ts：目前存在但未接线（列入 P2 清理）。
- migrate/*：离线 legacy audit，不属于 runtime 路径（P3 退役候选）。
- Python：main.py 注册；ts_core_integration.py owner 门/呈现/平台事件映射/调度触发；ts_core_bridge.py JSON-lines 客户端；retrieval_eval.py 只通过 Bridge 只读评测；retrieval_eval 的 self case 生成已移 TS。

## 4. 主要数据流、调用路径、存储边界

1. 用户消息：AstrBot -> main.py -> ts_core_integration.handle_request -> build_astrbot_source (仅平台映射) -> bridge.conversation_request -> ConversationRuntime.prepareRequest: archive.append(source) → buildSlidingWindow → MemoryCore.searchForInjection → runEgress → applyInjectionBudget → session state(lastUserSourceId, pendingEgressGuard) → 返回 promptBlock/window；Python 把 window 写回 req.contexts。此时 state.sources 不新增原始消息（只有 Archive）。
2. 回复：AstrBot -> handle_response -> bridge.conversation_response -> ConversationRuntime.completeResponse: pendingEgressGuard 时 runEgress(candidateOutput) → 得到 blocked/safe text → archive.append(assistant source with gated text) → 清 guard → 返回最终 text。
3. 提案：memory_propose -> bridge.conversation_propose -> ConversationRuntime.proposeFromUserMessage: 取 archive record(lastUserSourceId) → 校验 messageId/text/quote(UTF-16) → 若 core.sources 中没有该 source，core.recordSource(archived source) 正式采用 → captureSnapshot → commitProposal（schema/CAS/evidence/admission/tombstone/relations）→ receipt。证据被采用后 source 才进入 state.sources 和 snapshot。
4. 内部召回（Dreaming 老路径 / owner 查询 / eval）：MemoryCore.search → searchMemoryItems（BM25+decay，包含 contested 低分）。对话注入：searchForInjection 去掉 contested；egress audience policy 还对 contested 再拒绝，防直接 egress 绕过。
5. 离线评测：retrieval_eval.run_retrieval_eval → TsCoreBridge -> state_fingerprint（读 bytes 计算 hash）-> retrieval_eval_cases（TS 选 self cases）-> search touch:false -> state_fingerprint。没有 Python open(state.json)。
6. 存储边界：Active = state.json (CoreState:sources/items/relationships/conversationSessions/archiveCursors/...) + conversation-archive.jsonl；Legacy = 外部只读 SQLite，仅 LegacyHistoryReader 访问；没有数据库/队列/图/向量库。
7. Purge：MemoryCore.purgeByIds 先扩展 item.supportingSourceIds/evidenceSpans 到 expandedIds，再 registry.purgeByIds (state/derived/audit) → archive.purgeByIds(expandedIds,saltedHashes,salt) 原子重写 JSONL（唯一允许的改写）。这修复了之前 forgetItem 只按内容 hash 清理、source 副本可能残留的问题；Archive 的旧备份不在级联范围。
8. 可观察协议：BridgeResponse.protocolVersion=1（成功/错误都带），health 增加 archiveRecordCount；list_archive(query,limit) 返回 archive record；archive_read_after(cursor,limit) 返回 records/nextCursor/hasMore。

## 5. Legacy 模块：迁移 / 隔离 / 退役清单

- 默认隔离（已有）：migrationRunId items 不进 search / Dreaming snapshot；legacy_import source 不进 snapshot 且 evidence-guard 返回 LEGACY_HISTORY_NOT_EVIDENCE；legacyClueGraph 不被 MemoryCore.search 使用；legacy 关系目标被拒。
- 待退役（P3）：memorycommit/src/migrate/*（importer、legacy-ledger、legacy-ledger-runner、legacy-promotion、classifier、time-normalizer、audit-report）；src/core/clue-graph.ts；legacySummaryViews；scripts/promote_legacy_candidates.mjs；package script promote:legacy；旧 migration tests（保留作为历史行为合约或移走）。
- 待清理（P2）：src/adapters/platform-adapter.ts 的未用 TS adapter；ts_core_integration 的 _utf16_len 目前仅测试用。
- 不再使用：retrieval_eval 的 select_self_cases（已移 TS），_is_restricted_context（本轮已删）。
- 处置原则：旧档数据不删除/不改写（D:\jingjingMemory\legacy-archive 只读）；不猜测 ambiguous 记录；先 deprecate，下轮获授权才物理移除。

## 6. 模块化实施顺序与验收标准

### 本轮已完成

A. **归档主路径**
- 验收：ConversationRuntime.prepareRequest/completeResponse 不再写 state.sources；ConversationArchive JSONL 重载后可读、append idempotent、cursor readAfter 边界正确、corrupt/dup 显式失败；propose 时才 recordSource，证据 span 可提交；forget 级联 archive/source；测试：conversation-archive.test、conversation-runtime.test、Python review。
B. **检索策略与 contested**
- 验收：internal 包含 contested；injection/evaluateAudience 拒绝 contested；runtime 使用 searchForInjection；retrieval-strategy.test。
C. **只读评测**
- 验收：retrieval_eval 不直接打开 state.json，只调 state_fingerprint/retrieval_eval_cases/search(touch=false)；tests/test_retrieval_eval.py 全绿且 state sha256 不变；static boundary 检查。
D. **协议/清理**
- 验收：每个 BridgeResponse 带 protocolVersion=1；dead _is_restricted_context 删除；tests 不下降。

### 下一轮顺序

1. **Archive → Dreaming feed**：在 runDreamingCycle 读 archive.readAfter(core.getArchiveCursor('dreaming-archive')), 固定 archive window hash 与读到的 source/admission 方案；成功完成后 setArchiveCursor，model_failed/budget 不推进；验收：同 cursor 反复读同窗口；新记录只读一次；无 archive 时行为不变；模型不能凭 archive 外 evidence 落库。
2. **Proposal revision/supersession/withdrawal**：扩展 operation + targetItemId，pending_confirm 流程中旧理解保持，审批通过后才变更；覆盖 CAS、approval/reject、tombstone、关系/hypothesis 约束。验收：变更前不可作为确认知识注入；reject 后原 item 不变；审核通过保留 revision 链和 rollback。
3. **Archive retention + backup/purge 完整策略**：group/non-owner 短 TTL、owner 可配置、prune cursor 安全；决定 archive 是否纳入 backup（或明确不能恢复）；验收：时间旅行测 retention；purge 后所有层 residual=0 且有审计；不夸大保证。
4. **Python 边界 + Adapter 唯一化**：把 memory_write_text 的 tag/level 规则移 TS；删除未用的 TS AstrBotAdapter 或用跨语言 fixture 固定 Python mapper 输出；验收：无 Python 检索/证据/生命周期决策；fixture 双向一致。
5. **检索质量**：类型感知的时间衰减、precision 阈值/歧义处理、真正 golden recall；验收：golden cases + recall/precision/MRR/latency/incorrect-injection 报告；selfEcho 不再冒充质量。
6. **Legacy 退役**：deprecated 标记/离线目录/导出清理；验收：无 runtime 引用、测试调整、没有旧数据移动。

## 7. 测试结果、限制与未决风险

### 本轮最终验证

- TS：193 passed，0 failed（包含新增 archive/retrieval/协议/boundary 测试）
- Python：56 passed，0 failed
- TS source line coverage 91.78%（branch 79.09%，function 87.60%）；Python line 95.56%（branch 93.24%）；main.py 46 stmts 100%
- 全量 .venv\\Scripts\\python.exe tools\\check.py：8 steps ALL PASSED（repo lint、TS lint/typecheck、TS test、Python test、coverage gate、git diff check）
- 没有新增依赖。未提交 commit。

### 已知限制 / 未决风险

- Dreaming 不读 archive，archiveCursors 目前只由 Core API/bridge 提供，未被 Dreaming cycle 消费。
- Archive 无 retention pruner；group 短保留期未实现；archive 不包含在 exportBackup 中；archive purge 仅由 core purge 级联，不会追溯旧备份。
- Proposal 只有 create；update/supersede/withdraw 未实现。
- Python 仍有 memory_write_text 的 tag/level/importance 规范化等规则；TS adapter 与 Python source mapper 仍有两份。
- 检索没有 minimum relevance 阈值/type-aware decay；contested 的 filter 已覆盖，但 accuracy 评测仍未建 golden。
- Legacy 迁移模块与 clue graph 状态还在；已默认隔离但未退役。
- 全量 state 仍是一个 JSON 文档，memory-core.ts 仍大；大文件拆分未做。
- AstrBot 真机 ProviderRequest.contexts 未实测；Python 只接受 string content，multimodal content array 将被忽略。
- 测试/工具临时目录在本机有 ACL 怪癖（conftest 已做 os.mkdir mode workaround）；不是产品问题，但需留意 CI 环境。
