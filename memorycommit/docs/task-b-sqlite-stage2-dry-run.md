# Task B Stage 2 — SQLite Schema and Read-Only Migration Dry-Run Prototype

Status: Stage 2 only. **Not wired into runtime.** `JsonFileStore` + JSONL `ConversationArchive` remain the active default.

## Scope

- Adds a schema module, a pure group-retention/excerpt planner, and an in-memory migration dry-run.
- No production call site imports these modules; only Stage 2 unit tests call them.
- No persistent SQLite file is created by the dry-run; no legacy archive path is opened.
- No cutover, no runtime migration, no live purge wiring, no new dependencies.

## `sqlite-schema.ts`

- `SQLITE_SCHEMA_VERSION = 1`, `SQLITE_APPLICATION_ID = 0x4d434d42` (`MCDB`), schema name `memorycommit-sqlite-v1` and a SHA-256 checksum of the DDL.
- Tables: `schema_migrations`, `app_meta`, `active_state_document`, `archive_records`, `archive_excerpts`, `archive_sequence_hwm`, `archive_cursor_hwm`, `group_optouts`, `archive_retention_runs`, `purge_receipts`.
- `bootstrapSqliteSchema()` sets and verifies `foreign_keys=ON`, `secure_delete=ON` and `busy_timeout=5000`; new schemas are created in one transaction with `user_version`, `application_id`, migration row and `archive_sequence_hwm=0`.
- Re-bootstrap only revalidates the same schema/checksum. Newer versions, versioned-but-incomplete schemas, unversioned user tables, missing tables and checksum mismatches fail closed with `SqliteSchemaError` / `UnsupportedSqliteSchemaVersionError`.
- `archive_records` carries channel/retention class and expiry, state (`full` or `excerpt_only`), content-free metadata JSON and nullable `raw_text`. `archive_excerpts` has FK cascade to records and positive, non-empty `[start_offset,end_offset)` checks.

## `sqlite-group-retention-plan.ts` (pure)

- Channel classification mirrors `AstrBotAdapter.isGroup`: a group session id contains `GroupMessage`.
- Group expiry is `recordedAtUtc + 7*24*60*60*1000 ms` in UTC (`groupRawExpiresAtUtc`). `nowUtc >= expiresAtUtc` is expired.
- Decisions: keep full raw (recent group / non-group), `excerpt_only` with exact referenced spans, or delete with `expired_unreferenced` / `opted_out`.
- `group_optouts` union is monotonic; opt-out wins over excerpt downgrade and future ingestion. `groupRawExpiresAtUtc` and all audit values are content-free integers.
- `validateArchiveExcerptSpan` mirrors the evidence-span rules: integer JS UTF-16 code-unit offsets, `startOffset >= 0`, `endOffset > startOffset`, `endOffset <= rawText.length`, non-empty `quotedText`, and exact `rawText.slice(startOffset,endOffset) === quotedText`. No trimming, normalization, context extension, coalescing or summarization is allowed; invalid spans throw `GroupRetentionPlanError`.
- `planGroupConversationSessions` drops every group `conversationSessions.summary` before migration and returns only audit counts (`groupSessionsSeen`, `groupSummariesDropped`); owner-DM summaries remain unchanged.

## `sqlite-migration-dry-run.ts`

Call `runSqliteMigrationDryRun({ statePath, layout, nowUtc, groupOptouts? })`.

- Reads only the exact allowlisted inputs: `state.json`, the `legacyClueGraphRef` sidecar `<state.json>.clue-<digest>.json` when referenced, and the exact sibling `conversation-archive.jsonl`.
- Fails closed with `SqliteMigrationDryRunError` when an input is missing/unreadable/not a regular file, resolves through a symlink/Junction alias, classifies as legacy archive, the clue digest/checksum/JSON is invalid, archive sequence is invalid/duplicate, archive cursor is invalid, or input bytes changed before the check ends.
- Validates the clue sidecar SHA-256 against `legacyClueGraphRef`; hydrates `legacyClueGraph`; migrates state schema through the existing validator.
- Opens `new DatabaseSync(':memory:')`, bootstraps the schema, inserts sanitized active state (group summaries removed, cursors moved to `archive_cursor_hwm`), cursor HWMs, sequence HWM (`max(max seq, all cursor HWMs)`), opt-outs, retention plan, records, excerpts and retention audit into the in-memory DB inside one transaction, then checks `PRAGMA integrity_check`, `PRAGMA foreign_key_check` and row counts.
- Returns only aggregates: source SHA-256/lengths, counts, sequence/cursor HWM candidates, retention/summary-drop audits and SQLite validation results. No raw text, record or session ids are included.
- Re-reads the allowlisted files and compares size/SHA-256 after migration; drift throws `SOURCE_CHANGED`. The dry-run performs no write/mkdir to stateDir, backupDir or any path and always closes the in-memory DB.

## Stage 2 tests

- `task-b-stage2-sqlite-schema.test.ts`: fresh/bootstrap/idempotence, newer/inconsistent version failures, checksum/table failures, pragmas and constraints.
- `task-b-stage2-group-retention-plan.test.ts`: channel/cutoff, expired referenced/unreferenced split, recent/non-group keep, duplicate/invalid spans, opt-out win + union, summary-drop audit.
- `task-b-stage2-sqlite-migration-dry-run.test.ts`: happy allowlisted state+clue+archive report, minimal state, no-side-effect tree snapshot, invalid span, missing inputs, invalid cursor, clue failures, Junction/legacy resolution and checksum drift.

## Verification (this Stage 2 run)

- `npm run typecheck`: exit 0.
- `npm test`: 282 passed (265 existing + 17 Stage 2).
- Python `pytest -q`: 79 passed; `tools/check.py`: ALL PASSED (8 steps).
- TS coverage: line 91.93%, branch 80.33%, function 89.32%. Python coverage line 94.58%, branch 90.93%, combined 93.62%; main.py 100%.
- No commit, no push, no runtime cutover; legacy archive untouched.
