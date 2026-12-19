# P0-A — Resumable Verified Purge

Status: implemented for the existing two-stage forget flow. This note documents the durability boundary; it does not widen purge coverage (P0-B) or change authorization.

## Defect closed

Before this change, `confirmForgetRequest` derived the salted hash and source-id expansion from the live `MemoryItem` *after* running the purge. The first registry layer (`primary-state`) removes the item and its sources. If a later layer (including `conversation-archive`) failed, the request stayed `pending` but the next confirm read the missing item and returned `DELETION_TARGET_MISSING`. The authoritative target data was gone before the request could finish.

## Durable state (content-free)

`DeletionRequestRecord` now has two optional fields:

- `purgePlan: {saltedContentHash, topicSlot, purgeIds}` — captured in `requestForget` before any destructive step. `purgeIds` is the sorted union of the item id, `supportingSourceIds`, and evidence-span source ids. It never stores item content, source text, or raw reasons.
- `purgeProgress: {startedAtUtc, attempts, lastAttemptAtUtc, completedLayers, lastAttemptReports}` — written in a state transaction *before* the first purge layer runs. The `StorageRegistry`/`MemoryCore.purgeByIds` optional per-layer reporter appends each `PurgeLayerReport` after that layer returns; a layer is added to `completedLayers` only when its `residualMatches` is zero. `lastAttemptReports` is reset per attempt while `completedLayers` is retained.

## Resume sequence

1. Owner private-chat authentication remains first; group/unauth/non-owner actors and non-pending requests are rejected as before.
2. If there is no started progress and the item is missing, the legacy fail-closed `DELETION_TARGET_MISSING` result is preserved. Once an owner confirmation has durably set `purgeProgress`, missing item/source/snapshot state is expected partial progress.
3. A transaction persists or reuses the plan, increments `attempts`, records timestamps, and resets only the attempt's report list.
4. Every registry layer and then the archive runs from the durable plan. Already-cleaned layers are invoked again because their purge operations are idempotent; each zero-residual report is persisted as it returns.
5. The post-purge residual checks use only the plan hash/ids. Only after they pass does a final transaction create the minimal tombstone from the plan's `saltedContentHash` and `topicSlot`, set `status: 'confirmed'`, and attach the final `purgeReports`.
6. Any thrown layer error or positive residual leaves the request pending with suppression active, no tombstone, and a resumable plan/progress. A retry — including after reopening `JsonFileStore` — continues with that plan, not the original item.

## Archive replacement atomicity (close-out)

- `ConversationArchive.purgeByIds` now calculates the replacement records locally, writes the complete replacement JSONL to a sibling temp file, and completes the atomic rename before updating `this.records` or `this.byId`. It returns the removal count only after both memory and persistent state were updated. If temp write or rename fails, the original cache and index remain intact, the original error propagates, and temp cleanup is best-effort.
- File-backed `countResidualHashes` and `countResiduals` reread the archive JSONL (not only the cached collection) for verification. Memory-only archives keep their in-memory behavior.
- Errors from the post-purge residual checks are returned as structured `PURGE_INCOMPLETE` while the request remains pending. Errors after the final tombstone transaction are resolved from durable request state: a confirmed request with its tombstone is reported as success; an uncommitted/pending or unverifiable request is not reported as successful.
- No fsync is done for archive replacement; this closes write/rename failure and process-reopen consistency, not a claim of power-loss durability.

## Compatibility / limits

- A pending request created before this change with its item still present derives and persists a plan before its first destructive layer. If both plan and progress are absent and the item is already missing, it still returns `DELETION_TARGET_MISSING`; the lost metadata cannot be reconstructed.
- Existing backup-restore behavior is unchanged: a pending request is preserved and its target does not become readable. A request that never started confirmation still requires a present item; a started request resumes from its durable plan.
- Tombstones remain the same six-key minimal shape. No raw content or raw reason is stored in the plan, progress, or tombstone; progress contains only layer names, counts, timestamps, and report counters.
- This work does not add coverage for backups, exports, logs, evaluation artifacts, or external copies (P0-B), and does not change SQLite migration, archive retention, or memory-type semantics.

## Regression coverage

`memorycommit/src/tests/unit/p0a-purge-recovery.test.ts` covers: failure before any layer (retry completes), failure after the primary-state layer commits followed by `JsonFileStore` reopen and retry without the item, archive failure after every registry layer (all completed layers persisted, no tombstone), and repeating layer purge after confirmation is idempotent. `p0a-archive-atomicity.test.ts` adds real file-backed failure injection during temp replacement (memory + disk unchanged), same-instance retry, reopen, multi-layer + restart retry, post-verification exception recovery, and ambiguous post-commit reporting. Existing forget-security/verified-purge tests remain unchanged.
