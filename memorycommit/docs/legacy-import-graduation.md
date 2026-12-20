# Legacy-import graduation — 2026-12-20

Owner-confirmed operation: bring the 895 old `ledger.db` migration items and the 107 old `memory_core.db` extras into normal active memory (single TS state). Python remains only the AstrBot host; data is one `D:\jingjingMemory\active\state.json`.

## Code

- `MemoryCore.promoteCandidatesToActive` now removes `migrationRunId` on an explicit owner promotion, in the same transaction and audit (`promotionAudits`). The test confirms un-promoted migration items stay hidden while promoted items become `search`/`searchForInjection` eligible.
- `importLegacyMemoryCoreExtras` (src/migrate/legacy-memory-core-import.ts) reads old memory_core read-only, imports only content not already in active: `experience`/`opinion`, subject `user`, disclosure `D1`, evidence spans empty (no fabricated quotes), time/legacyTags migrated, `migrationRunId=legacy-memory-core-20261220-v1`, `autoSink=true` when old tags have `type:auto_sink` / `自动沉淀`. Writes a MigrationAuditReport; idempotent by content hash.

## Actual run

- Pre-run backup: `D:\jingjingMemory\active\logs\state-before-legacy-graduation-20261220_123449.json`, SHA-256 `663C6B2395CBA2633C8EF04C57579861B5715D878E1C965ECCBF21B68F0480AB` (identical to pre-run state).
- Before: 899 candidate, 895 migrationRunId, 0 autoSink.
- Import: totalRead 1002, imported 107, skippedExisting 895, importedAutoSink 67.
- Graduation: 1002 candidate -> active (895 ledger + 107 memory_core), 0 skipped, 0 additionally pinned; auditId `promotion_000001`.
- After: 1006 items = active 1002 + candidate 4 (deployment-era new candidates untouched), migrationRunId 0, autoSink 67. `selfCheck.ok=true`, orphanSourceRefs 0, invalidEvidenceSpans 0, auditUnaccounted 0.
- 67 auto_sink items keep `autoSink:true` and stay excluded from default search/egress/Dreaming; 834 D1 old items can be retrieved/injected in owner DM; 61 D0 remain blocked for remote models (egress unchanged).
- Code/tests: TS 300 passed; Python 84 passed; full `tools/check.py` ALL PASSED; TS coverage 92.30% line / 79.99% branch / 89.80% function; Python line 94.22% / branch 90.56% / combined 93.27%.
