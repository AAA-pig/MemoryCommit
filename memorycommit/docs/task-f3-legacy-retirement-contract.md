# Task F3 — Controlled Legacy Archive Retirement, Owner-Confirmed Purge Entrypoints & Doc Reconciliation

Base: 07c16334a3014b7f5ea7aa91e163b9037f9f3f99. Scope: boundary verification/hardening + documentation reconciliation; no historical archive data was moved, rewritten, or deleted.

## 1. Phase 0 audit findings

- Owner-confirm Core path already enforces `actor.isOwner && actor.authenticated && actor.channelType === 'owner_dm'`; unauthorized attempts return `OWNER_CHANNEL_REQUIRED` before any purge. Missing/malformed actor is rejected at the Bridge input boundary.
- Confirmation requires a pending request and runs `purgeByIds` over registered state layers and the configured ConversationArchive. Any non-zero residual or thrown residual error returns `PURGE_INCOMPLETE`; request stays pending, no tombstone is written.
- Success stores minimal tombstone plus `confirmedAtUtc`, `tombstoneId`, and `purgeReports` on the request; the result carries all `purgeReports`, each with residualMatches 0; `conversation-archive` is included when configured.
- Host `/记忆 确认清除 <request_id>` is owner-only through the command gate and calls the bridge with the fixed owner actor; `/记忆 删除 <原文>` only creates pending deletion requests. There is no boolean purge override.
- `LegacyHistoryReader` opens with `new DatabaseSync(path, { readOnly: true })` + `PRAGMA query_only = ON`; `assertWritableStoragePath`/`assertActiveStoragePath` enforce the active-only write boundary and `assertLegacyArchivePath` guards reader construction.
- Gap found: `ConversationArchive` itself did not call the layout guard. A direct caller could construct/append/purge a file under legacy-archive. Fixed in `conversation-archive.ts`.
- Documentation drift found: README said main.py had 62 lines (actual 61), omitted `/记忆 计划`, and pointed to old baselines in verification.md (TS 152 / Python 55).

## 2. Behavior delta

- `ConversationArchive` now resolves the storage layout, rejects a legacy-archive file path in its constructor with `LegacyArchiveReadOnlyError` before loading or writing, and re-checks the guard before `append` and `purgeByIds`.
- The optional constructor layout argument exists only for deterministic tests/guards; default is `resolveStorageLayout()` (same env-driven layout as the rest of Core). No silent fallback: legacy paths fail closed rather than falling back to another active path.
- Runtime legacy handling remains read-only explicit recall via `LegacyHistoryReader` only; legacy migration modules and old tests remain untouched (not physically retired). Existing migrated state rows are not deleted. Read-only legacy data requires explicit separate owner approval before any future removal.
- Owner-confirm behavior is unchanged and now covered at the BridgeDispatcher boundary: spoofed/missing actors fail closed, stale replay returns `DELETION_REQUEST_NOT_PENDING`, success returns zero-residual reports and persisted audit fields.
- Docs: README line count/command list/F3 pointer; verification.md carries this current baseline and marks older numbers as historical; this report is linked from README.

## 3. Changed files

memorycommit/src/core/archive/conversation-archive.ts; memorycommit/src/tests/unit/task-f3-retirement-contract.test.ts (new); memorycommit/docs/task-f3-legacy-retirement-contract.md (new); memorycommit/docs/verification.md; README.md; AGENTS.md (git-ignored).

## 4. Verification

- TS 231 passed; Python 68 passed.
- TS line 92.09%, branch 80.22%, function 88.70% (final gate; see verification.md for exact run).
- Python line 94.83%, branch 92.09%, combined 94.12%; main.py 100%.
- tools/check.py: ALL PASSED (8 steps), all exit 0.

## 5. Next increment readiness

Guardrail baseline ready for the supervisor-led increment: Supervisor Ledger -> Scoped EvolutionRequest -> Local Deploy Interface. None is implemented here. Keep: ledger entries content-free/id-bearing, EvolutionRequest explicit and scope-limited, deploy owner-gated with rollback receipts; no autonomous edits or self-deploy.
