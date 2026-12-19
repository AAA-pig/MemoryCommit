# Task B — Verified Physical Purge for Owner-Confirmed Deletion Requests

Date: 2026-12-19. Base/rollback point: 2d9295df36880080ea70b256922a8db19844ea83 (`feat: harden memory trust and two-stage forgetting`).

Scope: close the blocker left by Task A — make the owner-confirmed `/记忆 确认清除 <request_id>` path perform and verify a real storage-level Purge before reporting success. This is the single-engine TS Core path; Python remains a thin I/O host. SQLite consolidation and broader archive-retention/migration work were not part of this change set.

## 1. Result

- `confirmForgetRequest(requestId, actor)` no longer depends on any caller- or test-supplied `purgeCoverageVerifier` option. The temporary Task-A/A2 injection seam was removed from `MemoryCoreOptions`, `MemoryCore` and the test helpers.
- Confirmation now runs the real `purgeByIds` path across every registered TS storage layer and the configured ConversationArchive, verifies residual matches, and only then writes the minimal tombstone, marks the request `confirmed`, records `confirmedAtUtc` and stores the `purgeReports` audit on the request.
- If purge or coverage verification fails, confirmation returns `ok:false, reasonCode:'PURGE_INCOMPLETE'`; request stays pending, no tombstone is written, and the suppression records remain active. It never returns a success receipt on incomplete coverage.
- The success result includes `purgeReports` (layerName, purgedCount, residualMatches); every report is checked for `residualMatches === 0` before finalization.

## 2. Purge mechanism

1. Validate owner private-chat actor, pending request and target item (unchanged Task-A checks).
2. Expand item id to supporting source ids and evidence span source ids.
3. Run the existing StorageRegistry purge for all registered layers: primary-state, rejection-log, leak-block-log, dreaming-snapshots, confirmation-queue, schema-alerts. Each layer reports residual hashes; any non-zero residual raises `PurgeResidualError`.
4. If a ConversationArchive is configured, purge by expanded ids + salted content hash and require zero residual. `ConversationArchive.countResiduals(ids, saltedHashes, salt)` checks both id and hash residuals (not only exact-content hash, which would miss source records whose raw text differs from the item text). The archive is included in reports as layer `conversation-archive` with purgedCount and residualMatches.
5. After purge, re-count state-layer residuals and archive id/hash residuals. Non-zero → `PURGE_INCOMPLETE` (fail closed).
6. Only after zero residual: one `store.transact` adds the minimal tombstone (`makeMinimalDeletionTombstone`: tombstoneId, scope, saltedContentHash, topicSlot, createdAtUtc, retainUntilUtc), cleans `:<itemId>` metadata keys, sets deletion request to confirmed, and stores the reports.
- A purge throwing at any point (including `PurgeResidualError`) is caught and returned as `PURGE_INCOMPLETE`. The request remains pending and suppressions stay active, so the target remains non-retrievable/non-injectable/non-resurrectable.

## 3. Coverage boundary and remaining risk

The verified boundary is the Core-managed active storage: `state.json` and its registered layers plus the configured `conversation-archive.jsonl`. The CLI opens the archive from the state directory and passes it to MemoryCore, so the production bridge path covers both files.

Not automatically included in this purge contract: owner-created exports, `/记忆 备份` JSONL/backup files, retrieval-eval logs/reports, migration reports from old logs, `.temp` files, and the read-only legacy SQLite archive. They are not touched by this change; old backups/exports may still contain pre-deletion content and should be handled separately (owner-authorized). In particular `D:\jingjingMemory\legacy-archive` was not opened or modified.

## 4. Code changes

- `memorycommit/src/core/memory-core.ts`: real purge-driven confirmation, post-purge residual verification, tombstone finalization after success, purgeReports in result/persisted request; archive residual report; throw on archive residual; removed purgeCoverageVerifier dependency.
- `memorycommit/src/core/archive/conversation-archive.ts`: `countResidualHashes` and `countResiduals` (id + salted-hash).
- `memorycommit/src/core/types/forget-request.ts`: removed `PurgeCoverageVerifier`; added optional `purgeReports` to `ConfirmDeletionRequestResult` and `DeletionRequestRecord`; fixed EOF whitespace.
- `memorycommit/src/tests/helpers.ts`: removed `makePurgeVerifiedCore` / `TEST_PURGE_COVERAGE_VERIFIER`; `forgetAfterVerifiedPurge` now relies on the real confirmation path; `seedTombstone` remains for resurrection tests.
- `memorycommit/src/tests/unit/task-b-verified-purge.test.ts`: new success-path test (state layers + archive zero residual; tombstone; no content in state/archive; report includes conversation-archive) and fail-closed archive-residual test (request pending, no tombstone, suppression active).
- Updated tests to use real purge: conversation-archive, forget-security, injection-budget, legacy-promotion, relationship-domain, security-regressions; Python review/plugin tests.
- `ts_core_integration.py`: success message reports verified layer count; incomplete message is now `未确认清除：PURGE_INCOMPLETE，Purge 覆盖验证失败…`.
- Docs: README, this report, Task A status note; AGENTS.md updated locally (git-ignored).

## 5. Verification (final gate on the Task B working tree)

- TS: **214 passed**, 0 failed.
- Python: **57 passed**, 0 failed.
- TS line coverage **91.96%** (branch 79.78%, function 88.53%).
- Python source line coverage **94.96%** (branch 92.39%, combined 94.29%); main.py 46 stmts 100% line/branch.
- `.venv\Scripts\python.exe tools\check.py`: ALL PASSED (8 steps: repo lint, TS lint, TS typecheck, TS tests, TS coverage gate, Python tests, coverage gate, git diff checks).

Acceptance criteria: confirm succeeds with zero residual reports over state + archive; no success on any residual (archive leaky test); minimal tombstone only after verification; request pending/no tombstone/suppression active on failure; no injected verifier or boolean seam; full gate green; working tree status checked after implementation.

## 6. Commit / rollback

Task B is a standalone local commit whose parent is 2d9295d (not pushed). Review with `git show --stat HEAD` or `git diff 2d9295d`; revert individual files with `git checkout 2d9295d -- <path>`; revert the commit with `git revert HEAD`; or reset to `git reset --hard 2d9295d`. The same commit adds the pre-existing stale local `uv.lock` to `.gitignore` (valid TOML but missing the current `coverage>=7` dev dependency; CI does not use uv). The file stays on disk, ignored and untracked.

Mutation check (new tests can fail): temporarily making ConversationArchive.countResiduals return 0 made the fail-closed archive-residual test fail (2 tests, mutant exit 1, expected false vs true on confirmed.ok). Restored the original file with identical SHA-256 985814da1bcdba58c0cf146906fd6c2f7a63fe788e20ff968012ee905b5d42fe; both Task B tests pass again (2/2).
