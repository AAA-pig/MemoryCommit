# Task D — End-to-End Bridge Recovery, Backup/Replay Drill & Release Readiness

Date: 2026-12-19. Starting HEAD: e2e0fc22825bfa824b693550655346a126a2d464. Scope: isolated bridge recovery and backup/replay drill; no frontend console work, no production data root writes.

## 1. Isolated drill

Drill state lived under .temp/task-d-drill-1bae07ce/state.json (new isolated directory, not D:\jingjingMemory). Script: .temp/task_d_drill.py; report: .temp/task-d-drill-1bae07ce/report.json.

- Created a candidate fact with a source, exported a state backup that contains the content.
- request_forget -> pending; search immediately empty. Owner confirm_forget_request -> ok, 7 purge layer reports; items/search/sources/archive/archive_read_after/snapshot ids are all 0.
- Closed and reopened TsCoreBridge -> healthy, no items.
- import_backup(pre-purge backup) -> imported true, blockedByTombstone 1, items 0, search 0, archive read 0.
- Crash/reconnect: killed the real Node child while idle; next health succeeded with a replaced process. A forced zero timeout produced BRIDGE_TIMEOUT; after restoring timeout the retry succeeded with a restarted process.

## 2. Real gap found and fixed

Before the fix the restore drill left `sources=1`: `bridge.list_sources('tea', 5)` returned the purged raw text and `get_source` returned it. Root cause: importBackup replayed tombstones by deleting blocked items, but did not remove their source records or derived references.

Fix in `memorycommit/src/core/memory-core.ts` importBackup: while filtering tombstone-blocked restored items, collect the blocked item ids, their supporting/evidence source ids and salted content hashes; after the restore transaction run the normal `purgeByIds` cascade. After the fix the same drill gives sources 0, snapshot sourceIds 0, no content in export_backup, and reopen still shows 0 sources/0 items/0 search.

Regression coverage: new `memorycommit/src/tests/unit/task-d-backup-replay.test.ts` and extended `tests/test_review_regressions.py` (`test_bridge_forget_deny_methods_exist_and_work_end_to_end`) now assert that a confirmed-purge backup restore cannot leave sources or snapshot source ids visible.

## 3. Bridge recovery observations

- Existing guard: timeout drops the child and raises BRIDGE_TIMEOUT; the next request restarts. Actual kill + health recovery and zero-timeout retry were exercised in the drill (process replaced, health OK).
- Timeout/fallback tests from Task C still pass: guard-active conversation_response failure returns fixed safe reply, clears the guard, retries only safe text; without guard the host safe wrapper logs. Error codes remain unchanged.

## 4. Gate

Final full gate after Task D: TS 215 passed, Python 62 passed; TS line 91.99% (branch 79.80%, function 88.53%), Python line 95.00% (branch 92.50%, combined 94.35%), main.py 100%. tools/check.py ALL PASSED (8 steps).

## 5. Files changed

- memorycommit/src/core/memory-core.ts (importBackup source/derived cleanup)
- memorycommit/src/tests/unit/task-d-backup-replay.test.ts (new)
- tests/test_review_regressions.py
- memorycommit/docs/task-d-bridge-recovery-drill.md
- README.md, AGENTS.md (baseline numbers; AGENTS git-ignored)

## 6. Remaining risks / Task E candidate

- importBackup's cleanup is a second purge transaction after the restore transaction; a crash between them could transiently leave restored sources (the pre-fix gap) until another purge/import. A follow-up should make the tombstone replay cleanup atomic with the restore transaction.
- Existing purge boundary remains Core-managed state layers + configured conversation archive; manual backups/exports, retrieval-eval logs, old logs and read-only legacy archive are outside it.
- Task E candidate: atomic tombstone-replay cleanup (move replay purge inside the restore transaction) and/or crash-safe idempotent purge recovery journal. Frontend console stays deferred.
