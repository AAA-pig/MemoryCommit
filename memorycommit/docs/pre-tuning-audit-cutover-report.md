# Pre-tuning Audit, Isolated Single-SQLite Cutover Drill & Rollback Report

Date: 2026-12-20 (Asia/Taipei). Baseline: `main` at `4a33c2c10befde3f2535278087e6409a4ee1c212`.

Status: engineering gate evidence only. Production default remains `JsonFileStore` + JSONL `ConversationArchive`; no cutover, no live SQLite purge wiring, no tuning sweep. CI/coverage numbers are not tuning baselines.

## 1. Security-gap audit (before the drill)

| Required gap | Code/evidence inspected | Targeted result | Finding |
|---|---|---|---|
| Direct model invocation of `memory_forget` | `main.py` exposes `memory_request_forget` only; `run_memory_request_forget` is owner-gated; `run_command` is owner-gated and `memory_command` rejects group sessions; `confirmForgetRequest` requires authenticated `isOwner` in `owner_dm`; old `forget_item` bridge op is absent. | `forget-security.test`: 7/7 pass; `architecture-boundaries.test`: 7/7 pass | No direct model-facing forget; request is non-destructive, confirmation is owner-only command path. Closed. |
| Frame redlines for ALL memory kinds | `evidence-guard.ts` frame check is not restricted to fact/profile; applies to every proposal with a non-literal or roleplay source, and to user_confirmation itself. | `frame-evidence-security.test`: 3/3 pass; first test loops every `ITEM_KINDS` × joke/roleplay/fiction/quote/unknown → `FRAME_ESCALATION_FORBIDDEN`, 0 items created. | Closed. |
| D0 injection to remote/untrusted models | `audience-policy.ts` defaults missing `modelTrust` to `unknown`; D0 is allowed only for `trusted_local`; remote/unknown/undefined all block D0. | `model-trust.test`: 6/6 pass; asserts D0 remote == `MODEL_TRUST_D0`, unknown/undefined denied; remote D1 only owner DM + owner switch. | Closed. |
| Residual meta/backup/export/WAL/free-page cleanup | P0-B guards remove target-keyed meta, old target backups, exports, evaluation files and temp sidecars; cutover drill adds SQLite `secure_delete`, TRUNCATE, VACUUM, freelist/WAL-byte checks. | `p0b-purge-scope.test`: 6/6 pass; cutover drill purge test passes with `secure_delete=1, freelist_count=0, wal_bytes=0, old_backup_removed=true, old_export_removed=true, evaluation_files_removed=3`. | JSON path closed; isolated staging path evidenced. Live SQLite path is not wired yet — see remaining gaps. |

All targeted test commands exited 0: `forget-security` 7 pass, `architecture-boundaries` 7 pass, `frame-evidence-security` 3 pass, `model-trust` 6 pass, `p0b-purge-scope` 6 pass.

### Golden-set invalidation added in this phase

- `retrieval_eval.py`: after loading golden cases, reads `bridge.list_deletion_requests()` read-only and collects IDs from confirmed requests (`itemId` + `purgePlan.purgeIds`). Golden cases expecting any such ID are marked invalidated (`{caseId, reason:'expected_item_purged'}`) and excluded before evaluation.
- The report now includes `goldenInvalidated` and `goldenInvalidatedCases`; invalid rows are excluded from `golden` recall denominator. Missing-but-never-purged IDs (existing test fixture) remain valid so no existing behavior/test is changed.
- `tests/test_retrieval_eval.py::test_retrieval_eval_invalidates_golden_cases_after_confirmed_purge`: passes; valid negative stays in denominator (`golden.cases == 1`), purged positive is excluded.
- Existing `p0b-purge-scope` already verifies `golden_cases.jsonl`, `retrieval-eval.jsonl`, and `retrieval-eval-latest.json` are removed from the managed evaluation directory by Purge.

### Remaining security-gap findings

- Production `MemoryCore` still uses `JsonFileStore`; the SQLite schema/staging path is not a production store and has no live purge wiring. `secure_delete`/WAL/free-page acceptance is therefore evidenced only on disposable staging DBs in the drill, not yet on a live runtime store.
- No real cutover has occurred, so no post-cutover tuning baseline exists. No parameter tuning was started.
- No other exploitable gap was found in the four audited scopes. The previous P0-B/Stage-3 legacy boundary remains unchanged; no legacy SQLite connection is used by the drill.

## 2. Isolated SQLite cutover drill

Test file: `memorycommit/src/tests/unit/task-b-cutover-drill.test.ts` (4 tests, all pass). Fixture only uses `mkdtemp` disposable directories; JSON baseline is opened via `openMemoryCore` then the candidate is written via `runSqliteStagingVerification`.

### Table-by-table reconciliation

Observed raw log:

```json
{"queries":4,"differences":0,"tableCounts":{"schema_migrations":1,"app_meta":1,"active_state_document":1,"archive_records":3,"archive_excerpts":0,"archive_sequence_hwm":1,"archive_cursor_hwm":1,"group_optouts":0,"archive_retention_runs":1,"purge_receipts":0},"cursor":"1","latestKnownId":"item_000001","unknownTimeId":"item_000002"}
```

- Active partition: `active_state_document=1`.
- Archive partition: `archive_records=3`, `archive_excerpts=0`, `archive_sequence_hwm=1` (high_water=3), `archive_cursor_hwm=1` (high_water=1), `archive_retention_runs=1`.
- Metadata/guard partitions: `schema_migrations=1`, `app_meta=1`, `group_optouts=0`, `purge_receipts=0`.
- Stage-3 report also asserts expected counts: archive rows 3, excerpts 0, cursor rows 1, optout rows 0, sequence HWM 3, full records 3, excerpt-only records 0.

### Same golden query set — every difference listed

Baseline = JSON store (`JsonFileStore` via `openMemoryCore`), candidate = state hydrated from the isolated SQLite `active_state_document` after staging. All hit IDs and scores were compared; there were **0 differences**.

| Query | JSON hit IDs | SQLite hit IDs | Difference |
|---|---|---|---|
| `apples` | `item_000001` | `item_000001` | none |
| `sailing compass` | `item_000002` | `item_000002` | none |
| `mysterious cat` | — | — | none |
| `no-hit-golden-zzz` | — | — | none |

### Dual-time, UTC and cursor assertions

- Fixture has an exact-time fact (`item_000001`) and an unknown-time experience (`item_000002`); candidate retains `timeQuality='unknown'` and `validFromUtc = null`.
- Latest-known valid-time ranking (filtering `timeQuality !== 'unknown'`) returns `item_000001` both before and after; unknown `item_000002` never participates.
- Asserted UTC-only timestamps for all source `recordedAtUtc`/non-null `validTimeUtc` and item `createdAtUtc`, `updatedAtUtc`, `validFromUtc`, `validToUtc`: all match `...Z`.
- Cursor `dreaming-archive = '1'` after JSON restart and after SQLite hydration; `archive_sequence_hwm.high_water = 3`; only the 2 records with `seq > 1` are readable after the watermark, identical to `archive.readAfter('1')`. Cursor never regressed and no record was reprocessed on restart.

### Post-purge verification on the staging DB

Raw evidence:

```json
{"secure_delete":1,"freelist_count":0,"wal_bytes":0,"old_backup_removed":true,"old_export_removed":true,"evaluation_files_removed":3}
```

- Confirmed purge through the real JSON `MemoryCore` path removed target item/sources, target-keyed meta and old backups/exports; the post-purge backup parses and contains no sentinel/target item.
- Staging DB was then updated with the post-purge state and target archive rows deleted with `PRAGMA foreign_keys=ON`, `PRAGMA secure_delete=ON` (read back 1), followed by `wal_checkpoint(TRUNCATE)`, `VACUUM`, `wal_checkpoint(TRUNCATE)`.
- After close: `freelist_count=0`, integrity=ok, foreign_key_check empty, WAL bytes 0, raw main/backup bytes contain no target sentinel; the pre-purge staging snapshot was removed and a clean `post-purge.sqlite3` snapshot via `VACUUM INTO` has no sentinel.

### Backup restore replays tombstones before write

Raw evidence:

```json
{"tombstones":1,"suppressions":2,"itemsBefore":2,"itemsAfter":1}
```

After a confirmed purge, an older pre-purge snapshot was passed with `currentGuards` (current tombstones, suppressions, deletion requests) to `runSqliteStagingVerification`. Guard union is applied before staging directory/DB insertion (the module's order); candidate active state and raw DB bytes contain neither target item nor sentinel ID. `itemsBefore=2`→`itemsAfter=1`; no resurrection.

### Rollback drill

Raw sample line (random fixture salt means the state hash differs per run):

```json
{"beforeSha256":"40036d28df8c1a0db3a05979bea3502ed769dbe2b88f6705bc121edc8c69233e","afterSha256":"40036d28df8c1a0db3a05979bea3502ed769dbe2b88f6705bc121edc8c69233e","stateEqual":true,"cutoverMs":60,"rollbackMs":39}
```

- Simulated cutover: JSON baseline → isolated staging SQLite candidate; same golden query summary.
- Rollback: reopen the original JSON store; active state `deepEqual` baseline, state file bytes equal before SHA, search summary equal, archive cursor `1` equal.
- Timing recorded from the same run: cutover step 60 ms; rollback reopen 39 ms. These are engineering drill timings, not tuning metrics.

## 3. Legacy boundary (before/after drill)

- Before (accepted Stage 3 handoff): size `14147584`, mtime `2026-12-08T09:48:50.1909503Z`, SHA-256 `9335a9ae9da3be97cf1fe37fb28c7c6f3981b06485348368a0b327bfcc525cae`.
- After drill: identical size/mtime/SHA-256. No SQLite open/ATTACH/migration/compaction/write on legacy; all tests use disposable fixtures.

## 4. Freeze → Baseline → Tuning gate register

- Order followed: security audit → isolated cutover drill/rollback → versioned config freeze. Hyperparameter tuning has NOT started.
- **Freeze**: v1 retrieval/injection config is `status: frozen`, values equal current TS/Python defaults.
- **Baseline**: not established. A pre-cutover engineering coverage/parity number is not a tuning baseline; production cutover has not occurred.
- **Dreaming budget tuning: BLOCKED/FROZEN** — requires deployed local model and ≥20 real cycles.
- **P2 injection tuning: DEFERRED** — requires live injection pipeline (local model deployed or rules-only owner-DM fallback).
- **Soft negatives**: ≥30 required before tuning; not established, so tuning remains closed. Hard negatives (leakage, privilege escalation, tombstone resurrection, at least one per red-team case) are a separate zero-failure gate and do not count toward 30.
- Human-governed settings remain frozen and are not in config: admission thresholds, D0–D3, confirmation quotas, tombstone TTL, purge scope, leak rules, model trust allowlist, golden set.
- BM25 `k1=1.5`, `b=0.75` remain untouched constants.


## 5. Final engineering gate after config externalization

TS 295 passed (287 pre-config + 4 cutover drill + 4 config tests); Python 81 passed (79 baseline + golden invalidation + config defaults test). `npm run typecheck` exit 0; `npm test` exit 0; `pytest -q` exit 0; `tools/check.py` ALL PASSED (8 steps). TS coverage 92.11% line / 80.17% branch / 89.65% function; Python line 94.19% / branch 90.57% / combined 93.25%; main.py 100%. These remain engineering gate values, not a tuning baseline.
