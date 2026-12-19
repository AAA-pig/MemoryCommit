# Task B Stage 3 — Isolated SQLite Staging Write and Comparison Verification

Status: isolated staging prototype only. The production default remains `JsonFileStore` + JSONL `ConversationArchive`; no runtime module imports this code and no cutover was performed.

## Module

`memorycommit/src/core/store/sqlite-staging-verify.ts` exports `runSqliteStagingVerification(options)`.

Required input: `statePath` and a caller-created **fresh empty `stagingDir`**. Optional: `layout`, `nowUtc`, `currentGuards` (`tombstones`, `suppressions`, `deletionRequests`, `groupOptouts`), `restoredGroupOptouts`, and test-only hooks (`afterImportWritten`, `afterBackupWritten`).

## Isolation and files

- The staging directory is resolved physically and must be a real existing directory, not an alias/symlink, must not be inside the store root or state directory (nor contain the store root), and must not resolve into legacy storage. A non-empty staging directory is rejected before reading/writing.
- Only two staging files are produced on success: `staging.sqlite3` (with transient SQLite WAL/SHM while the connection is open) and `staging-backup.sqlite3` created by `VACUUM INTO`. No production state, backup, evaluation/log path, or legacy path is written.
- On any thrown error the function closes its handles, removes all staging artifacts, recreates the staging directory empty, and rethrows. A failed run returns no report and leaves no staging DB/backup.

## Guard-first flow (before any row is inserted)

1. Load sources only through Stage 2's allowlisted, read-only loader (`state.json`, referenced clue sidecar, exact sibling archive); source hashes are checked again after validation.
2. Union guard sets monotonically: tombstones by id, suppressions by id, deletion requests by request id (overlay wins same-id, never removes a guard), and `group_optouts` via `unionGroupOptOuts(restored, current)`.
3. Apply `checkTombstones` to items, sources and archive records using the merged tombstone/suppression sets; expand ids from deletion-request `itemId` and `purgePlan.purgeIds`. Blocked items expand to their supporting/evidence source ids and matching salted hashes. The existing `MemoryCore.purgeByIds` cascade runs against an `InMemoryStore` copy before candidate rows can reach SQLite (including session/meta/linked derived cleanup).
4. Only after guard filtering: call `planGroupRetention` with merged opt-outs, evidence spans from surviving items and `nowUtc` (7-day expiry; exact UTF-16 excerpt-only downgrade or deletion; invalid span fails closed), then drop group `conversationSessions.summary` via `planGroupConversationSessions` with integer-only audit counts.
5. Build the expected counts/HWM/cursor/optout expectations and write the candidate into the staging SQLite file.

## Staging write and comparison

- Uses `node:sqlite` `DatabaseSync` on the staging path, sets `journal_mode=WAL`, runs Stage 2 `bootstrapSqliteSchema`, inserts active state (without `archiveCursors` duplicate), sequence HWM, cursors, opt-outs, filtered archive records/excerpts, and the retention-run audit row in one transaction.
- Checks main DB: `assertSqliteSchemaReady`, `PRAGMA integrity_check=ok`, `PRAGMA foreign_key_check` empty, and 11 named comparisons: active rows, archive rows, excerpt rows, cursor rows, optout rows, retention-run rows, sequence HWM, full-record count, excerpt-only count, cursor value digest, optout union digest. Counts and digests are also checked on the backup.
- Runs `PRAGMA wal_checkpoint(TRUNCATE)` (busy must be 0, WAL bytes must be 0), `VACUUM`, checkpoint again, then `VACUUM INTO <stagingDir>/staging-backup.sqlite3`.
- Reopens the backup read-only: schema/application checks, `integrity_check`, `foreign_key_check`, and the same count/value comparisons must pass. The report carries its SHA-256 and byte length.
- Finally re-reads all source fingerprints; any drift throws `SOURCE_CHANGED` and triggers staging cleanup. Source state itself is never changed.

## Tests

`memorycommit/src/tests/unit/task-b-stage3-sqlite-staging.test.ts` covers:
- on-disk happy path with WAL truncation, VACUUM INTO backup checksum/integrity, expected row/HWM/cursor/value digests and source-tree byte-identity;
- tombstone + suppression guard filtering before insertion, opt-out union, 7-day retention, excerpt-only output, group-summary drop;
- invalid/non-empty/overlapping/Junction/legacy staging directory rejection before writes;
- corrupted VACUUM INTO backup → `BACKUP_VALIDATION_FAILED` + empty staging directory;
- source hash drift after import → `SOURCE_CHANGED` + empty staging directory.

## Results

- `npm run typecheck` exit 0; `npm test` 287 passed (282 existing + 5 Stage 3).
- Python pytest 79 passed; `tools/check.py` ALL PASSED (8 steps).
- TS coverage: line 91.96%, branch 80.11%, function 89.43%. Python line 94.58%, branch 90.93%, combined 93.62%; main.py 100%.
- No commit or push; no production cutover.
