# v1.7 gap restoration — Round 1 (2026-12-20)

Restored the retrieval/lifecycle family that disappeared in the TS Core port. This round is only A1–A4 from the owner-decided desktop TODO; A5–A7 remain active work.

## A1 No-query activation
- `search.ts` now shares one eligibility filter with search (migrationRunId / autoSink / valid time / expiry / suppression) and exports `activationMemoryItems()`.
- Score = timeDecay × (0.4 + importanceHint) × (1 + 0.2 × workingTier), with old zero-tier factor 0.45. No lexical query required.
- `MemoryCore.searchForActivation(limit)` filters contested; `ConversationRuntime.prepareRequest` uses it when `text.trim()` is empty. Route is `activate` only if the budget actually selected something, else `none`.

## A2 Zero-hit fallback
- If a non-empty query yields no `searchForInjection` hit, the same activation candidates become route `fallback` (match=fallback).
- Candidate pool is at least 20; selected cap is `max(1, floor(slots/2))`, so default slots=4 → at most 2 items, distinct from normal search.
- If candidates exist but post-egress/budget selection is 0, retrieval.route is `fallback_blocked` (route field distinguishes it from no candidates).

## A3 Touch / access
- After egress/budget, selected items on route `search` call `MemoryCore.recordAccess(..., "search", now)`: accessCount/lastAccessSeq/lastAccessedAtUtc increase and an accessLog entry is written.
- `activate` / `fallback` are observation-only, matching v1.7: append accessLog entries with kind activate/fallback but do **not** increment accessCount or feed recentHitsFor / revive. This prevents auto-surfaced tier-0 memories from manufacturing activity.
- `AccessLogEntry.kind` adds activate/fallback; `isHitAccessKind` gates count changes in recordAccess.

## A4 Automatic working-memory rebalance
- `_housekeeping` now calls `_maybe_rebalance_working(bridge)` after existing expiry/dream/eval jobs.
- It calls bridge.working_rebalance(True) with a 6-hour in-memory cooldown per bridge; exceptions are warning-only; missing bridge method (old test fakes) is a no-op.

## Routing / contract
- ConversationRequestResult.retrieval gains required `route`: `search | activate | fallback | fallback_blocked | none` (queryUsed stays lexical-query-only).
- Existing search/deny/tombstone/validity/egress/budget gates are all untouched and still apply to activation/fallback candidates.

## Verification
- Full `tools/check.py`: ALL PASSED; TS 308 passed, Python 91 passed; TS 92.36% line / 80.02% branch / 89.89% function; Python 93.85% / 90.28% / 92.91%.
- New TS tests: empty-query activate (route, prompt, accessLog kind activate, no accessCount increment); zero-hit fallback cap slots//2; direct injected hit access + accessCount; searchForActivation match.
- New Python test: auto rebalance called once then blocked by 6h cooldown, called again after cooldown.

## Remaining (not this round)
- A5 original message chain hash verify + 200→2000 expansion + old 4,679 message 原话 access; A6 inject-log; A7 daily export + access_log pruning.
- B1–B6 desktop TODO discussion items remain planning-only.
