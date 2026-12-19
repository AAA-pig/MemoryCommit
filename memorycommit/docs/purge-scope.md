# P0-B — Purge Scope Inventory and Closure

Status: implemented after P0-A close-out (`0cc173a`). Ordinary Purge is limited to the new MemoryCommit system. The sealed legacy archive is read-only and never touched. Receipts disclose that boundary.

Boundary comes from runtime configuration, not a filename guess: the state path, `STATE_DIR`, `JJ_MEMORY_DIR` / `JJ_STORAGE_ROOT` (`resolveManagedArtifactScope` in `managed-artifact-purge.ts`). The CLI passes the resulting scope to MemoryCore; `openMemoryCore` derives the same state-relative scope. Any scope directory inside the legacy archive root is rejected before use.

| Location (new-system owned unless stated) | Stores target content? | Purge / verification |
|---|---|---|
| Active state — `${STATE}` (usually `active/state.json`) | Yes: `items`, `sources`, `legacySummaryViews`, evidence spans, `conversationSessions.summary/lastUserText`, confirmation queue, snapshots, clue graph, access/injection maps, `deny_reason:<id>` meta | `primary-state` plus derived layers remove by ids, salted hash, and source/session linkage. `residualCount` now also reads `lastUserText`; views are removed via `sourceId`; linked sessions and their raw last-user text (or session ids of purged sources) are deleted; remaining guards lose purged withheld ids; target-keyed meta is deleted in the layer. Post-check re-reads `JsonFileStore`. |
| Active-state write temps — `state.json.*.tmp` (also clue tmp / conversation archive `.tmp`) | May include the full state while a write failed | Found by directory prefix scan in `STATE_DIR`; unlinked on Purge as `state-auxiliary-and-temp`; the layer re-lists and reports leftover matches. |
| Clue-graph sidecar — `state.json.clue-<digest>.json` | Yes via `memoryClues.itemId` and clue content | Sidecars matching target ids or salted clue content are unlinked before success; current/unrelated graph stays. (The normal 60s grace cleanup is unchanged.) |
| Conversation archive — `conversation-archive.jsonl` in STATE_DIR | Yes: raw source records with ids and text | `conversation-archive` layer: failure-atomic temp write → rename → cache update, then file-backed `countResidualHashes/countResiduals` re-reads the JSONL through `recordsForVerification`. |
| New-system backups — `${DATA_DIR}/backup/*` | Yes: complete serialized state | Every regular file is parsed with the checksum-validating `parseBackup`; if `stateContainsTargetContent` then the whole backup is unlinked. Unreadable/symlinked entries fail closed (`PURGE_INCOMPLETE`). Unrelated backups stay. After verification but before the final tombstone, a fresh `post_purge_<requestId>.jsonl` is serialized, checksum-verified by round-trip `parseBackup`, checked target-free, then returned as `postPurgeBackup {path,sha256,checksumVerified}`. There is no automatic backup rotation in the current code. |
| Exports — `${DATA_DIR}/exports/*` | Yes: Markdown contains item id and content | Every regular export file whose text includes a purge id is unlinked; unrelated exports remain. |
| Evaluation — `STATE_DIR/evaluation/*` (`golden_cases.jsonl`, `retrieval-eval-latest.json`, `retrieval-eval.jsonl`) | Yes: golden queries may be raw memory; latest includes query hash/expected/topK ids; trend is aggregate | The whole evaluation directory's files are cleared on Purge (`retrieval-evaluation-artifacts`) because free-text golden queries cannot be reliably matched to a target by id alone; safe for regeneration, avoids leaving raw query residue. Custom `--evaluation-dir` outside the managed scope is an external location. |
| State-local logs — `STATE_DIR/logs/*` | Yes: legacy migration snapshots/report `primaryKeyMap` can include item ids or a whole old state | Regular files whose text includes any purge id are unlinked (`managed-logs`); content-free summaries without target ids remain. Other AstrBot logs are outside ownership. |
| Code, `backups/` repo source snapshots, `.temp/`, `.venv/`, test fixtures | Not runtime memory storage | Not Purge targets. |
| Sealed legacy archive — configured `legacy-archive` (DB, `-wal`/`-shm`/`-journal`, historical copies) | Yes, historical copy | **Outside Purge. Read-only, byte-for-byte unchanged; never scanned, opened for write, migrated, compacted, or cleaned. Disclosed in every receipt.** |
| AstrBot-managed conversation history, manually copied files outside managed dirs, other external copies | Possibly | **Outside MemoryCommit control. Never touched; disclosed as external exclusions.** |

## Residual / verification semantics

- Managed-file scans list immediate regular files dynamically from the configured roots (not a hard-coded filename allowlist). Any symlink or unexpected directory entry fails closed instead of following it. Missing directories mean zero files. All results are re-read after deletion; `residualMatches > 0` throws `PurgeResidualError`, keeps the request pending and prevents tombstone creation.
- `postPurgeResidual` (`StorageRegistry.countResidualHashes`) and the archive file re-read are followed by `ManagedArtifactPurge.countResidualTargets`. `managedArtifactScope` adds these layers to `purgeReports`; progress persists through the existing P0-A callback and retries.
- Post-purge backup creation is a managed step before the final tombstone. Failure returns `PURGE_INCOMPLETE` and is retryable. The backup reflects the verified post-purge state before its final tombstone (the state contains no target content; the pending request/absence markers are content-free).
- `ConfirmDeletionRequestResult`/`DeletionRequestRecord` carry `excludedLocations` (fixed 4-code disclosures: sealed legacy archive, AstrBot-managed history, manual external files, other external copies) and `postPurgeBackup` (path, sha256, checksumVerified). `PURGE_INCOMPLETE` responses include the same exclusions. Host `/记忆 确认清除` prints the verified layer names, exclusions and backup status; it never claims legacy deletion.

## Content-free records intentionally retained (not target content)

Salted tombstone hash/topic; pending/confirmed `deletionRequests` (including purgePlan/progress); suppressions; `receiptsByDigest`; promotionAudits; modelRoutingAuditLog; supervisorLedger IDs; migrationReports (hashes/counts/maps); schema/rejection/leak-block audit rows. These do not store raw memory text; audit integrity is retained. `deny_reason`/target-keyed meta is cleared. `tombstones` remain the minimal six-key shape. No SQLite migration or FTS/vector index exists in this branch.

## Non-goals / future SQLite requirements

SQLite migration is not implemented. The later SQLite Purge integration must provide: `secure_delete`, WAL checkpoint/truncation, `VACUUM`/`VACUUM INTO`, checksummed backups, same-scope archive/active tables, and equivalent durable target-free verification. Backups/exports outside the configured new-system roots remain external; legacy database is never touched.

## Physical-path / persistent-scope close-out

- `resolvePhysicalPath` resolves existing paths through `realpath`; for missing paths it walks to the nearest existing ancestor, resolves that ancestor, then appends the remaining components. Empty, inaccessible, dangling-symlink or malformed paths throw `StoragePathResolutionError` rather than continuing.
- `classifyStorageRole` now classifies the physical destination (legacy checked before active, including canonical configured/default legacy roots). This closes parent-level Junction/symlink redirection; a canonical `legacy-archive` segment guard also covers a root-wide alias. Existing lexical helpers remain unchanged for callers that only need normalized string containment; write guards now use physical classification.
- `JsonFileStore` stores the layout resolved for its open path and revalidates the state destination (with `activeDir` enforcement when a layout was explicitly supplied) at open, before acquiring the transaction lockfile, at transaction start, and at graph/state temp write. `stateFilePath` exposes that path for Core scope matching.
- `ConversationArchive` revalidates its physical destination at construction, append, purge start, before replacement write and before failed-temp cleanup.
- `resolveManagedArtifactScope` and each ManagedArtifactPurge destructive/residual/post-backup operation revalidate all managed dirs + state path physically against the legacy root. A persistent `JsonFileStore`-backed `MemoryCore` now requires a `managedArtifactScope` whose statePath exactly matches the store and whose paths pass physical validation, using the same resolved storage layout; in-memory stores remain scope-free. CLI and `openMemoryCore` supply this automatically.

## Final follow-up — single Store-authoritative layout

- `JsonFileStore` now deep-freezes the layout it owns and exposes it through the read-only `storageLayout` getter (and `stateFilePath`). It cannot be replaced after open.
- Persistent `MemoryCore` derives its boundary exclusively from `store.storageLayout`. A supplied `storageLayout` is accepted only when `storageLayoutsEqual`; a conflict throws, and the Store layout is always what validates the managed artifact scope and constructs `ManagedArtifactPurge`.
- `openMemoryCore` resolves `layout` / `storageLayout` to one effective layout before opening; conflicting options throw before any read/create of the state file. If none is supplied, `JsonFileStore.open` resolves exactly once from the environment and the resulting Store layout is passed into managed-scope resolution. Scope/purge validation never gets an independent second layout.
- CLI passes `store.storageLayout` to the ConversationArchive and `resolveManagedArtifactScope`, and does not pass a competing `storageLayout` to Core.
- Regression reproduction before the fix: a persistent Store opened under layout A accepted a Core `storageLayout` B and a `managedArtifactScope.backupDir` inside A's legacy archive; `openMemoryCore` also accepted conflicting `layout` A and `storageLayout` B. After the fix both are rejected; `store.storageLayout === A` (frozen).

- Caller-supplied file-backed ConversationArchive: its layout is now frozen and exposed; persistent MemoryCore rejects archive layouts not equal to store.storageLayout, closing a path where an archive object constructed with Layout B could target Layout A legacy.
