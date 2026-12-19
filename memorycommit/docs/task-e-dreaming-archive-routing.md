# Task E — Dreaming Incremental Archive Integration & Deterministic Model Routing

Date: 2026-12-19. Base: f82c82682a6144e6d1acebc42559a309daa219af. Scope: TS Core Dreaming input/routing; Python unchanged; frontend console deferred.

## 1. Precondition audit (before edits)

- /记忆 删除 is request-only (request_forget_by_content); no add_tombstone bridge/core path. OK.
- contextFromArgs never accepts caller trusted_local without classifyModelEndpoint + server allowlist. OK.
- confirmForgetRequest has no purge-boolean parameter; default Core performs verified purge and refuses PURGE_INCOMPLETE on residual. OK.
- Active state / archive remain separate JSON/JSONL stores; archive cursor is persistent. Current Dreaming did not consume it before Task E.
- **Gap not fixed here:** retrieval_eval.py v3 still writes raw `query` text into retrieval-eval-latest.json (and `cases` rows). Existing .temp/retrieval_eval_smoke is v1 with raw queries. This is outside Task E scope; flagged for Task F1.

## 2. Wiring

- `runDreamingCycle` now uses the configured ConversationArchive: reads `archive.readAfter(getArchiveCursor('dreaming-archive'), min(1000,maxItems))` and freezes that window. Empty window returns skipped_no_input (reason archive_no_new_records). No archive preserves the legacy state-snapshot path.
- Raw archive extraction is routed first via decideModelAccess(task='raw_archive_extraction', candidates, trustedEndpoints, settings). Default requires trusted_local; skipped_model_policy if not allowed (no remote fallback). Remote raw extraction only with remoteArchiveExtractionEnabled=true; audit records exceptionPolicyEnabled.
- On allowed archive window: archive records are adopted as sources, the normal captureSnapshot -> model -> dreamingProposalFromDraft -> commitProposal gate is used (no direct Active Memory writes). Evidence source ids must be in the archive window; outside-window quotes are rejected. Cursor advances only after a completed cycle; model_failed/budget_exceeded leave it unchanged so the retry reads the same window. maxItems bounds the window.
- memory_item_analysis (state snapshot path) pre-filters via decideModelAccess: trusted local gets the snapshot; remote/unknown receives only D2/D3 effective-disclosure items plus sources referenced by those allowed items — D0/D1 content and unmarked sources are removed from request data before the model call. The full original snapshot hash remains the commit authority.
- `MemoryCoreOptions.dreamingModelRouting` carries `trustedEndpoints` + candidates; CLI builds the candidate from JJ_MEMORY_TS_LOCAL_ENDPOINT/model and the existing trusted allowlist, so the real bridge CLI path is wired (not test-only).
- CoreState.modelRoutingAuditLog persists every routing decision (migration defaults []). Each record carries timestampUtc, taskType, trustCategory, endpointIdentity, modelId, policyDecision, reason, exceptionPolicyEnabled, switchState{remoteD1Enabled,remoteArchiveExtractionEnabled}, allowedItemIds/excludedItemIds; archive rows also allowedSourceIds/excludedSourceIds; runId. No raw text.
- Budgets/cycle guard, hypothesis/expiry rules, quote validation, evidence guard and persistent dreamingTick throttling are unchanged and still used.

## 3. Tests added

`memorycommit/src/tests/unit/dreaming-archive-routing.test.ts`:
- archive cursor: window read once, success moves cursor, new records only, repeat skipped; model failure leaves cursor and retry sees same window
- missing local model: skipped_model_unavailable, no cursor move, no audit/model call even after remote opt-in
- remote raw extraction: default-off skipped_model_policy without model call; opt-in allowed with exception audit; switchState records both settings
- remote memory-item analysis: D0/D1 and unmarked source excluded before request; D2/D3 included; audit has allowed/excluded item ids and no raw content
- archive evidence scope: proposal citing an earlier-window source rejected after cursor advance

Existing dreaming-cycle tests were adapted to supply explicit trusted-local candidate metadata (no behavior weakening).

## 4. Final gate

- TS 221 passed; Python 62 passed.
- TS line 92.14%, branch 80.05%, function 88.87%.
- Python line 95.00%, branch 92.50%, combined 94.35%; main.py 100%.
- tools/check.py: ALL PASSED (8 steps).

## 5. Files changed

memorycommit/src/core/memory-core.ts; memorycommit/src/model/model-access-policy.ts; memorycommit/src/core/store/db.ts; memorycommit/src/core/store/schema-migrations.ts; memorycommit/src/bridge/cli.ts; memorycommit/src/tests/unit/dreaming-cycle.test.ts; memorycommit/src/tests/unit/dreaming-archive-routing.test.ts (new); memorycommit/docs/task-e-dreaming-archive-routing.md; README.md; AGENTS.md (git-ignored).

## 6. Remaining risks / Task F candidates

- **F1 (privacy precondition gap):** retrieval-eval-latest.json/jsonl still contain raw query text; sanitize output schema and existing local artifacts before release.
- **F2:** make backup-restore tombstone replay cleanup atomic with restore transaction (Task D residual), and crash-safe idempotent purge journal.
- **F3:** proposal update/supersede/withdrawal semantics plus archive retention/backup policy (still unstarted).
- Dreaming archive path currently uses archive-only raw extraction when archive is configured (one task per cycle); memory-item analysis is the no-archive scripted snapshot path. Both are routed deterministically but not run twice in one cycle.
- Model candidate configured via CLI currently derives only from the local Qwen endpoint; a real remote Dreaming client is not added by Task E — remote routing is enforced in policy and tested through configured candidate metadata.
