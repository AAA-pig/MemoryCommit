# Task F1 — Dual-Time Semantics, Proposal Update/Supersede Lifecycle & Negative Retrieval Eval Baseline

Base: 927e4d42a47aa810a9f52cedf681a2409ab18a5d. Scope: TypeScript Core dual-time/lifecycle + read-only retrieval eval; no frontend/archive/backup changes.

## Dual-time

- Numerical instant comparison (Date.parse) for validTo expiry and validFrom future gate; offset-qualified ISO timestamps no longer compare lexically.
- `isValidityInForce` = not expired AND not-yet-started; used by search and Dreaming snapshot eligibility. Evaluation selector keeps expiry-only filtering so supplied-now baselines remain compatible.
- `dualTimeKindClass`: durable (fact/profile), event (experience/observation/investigation), current (state), reflective (hypothesis/opinion/lesson) — a non-fabricating classification, not a synthetic TTL.
- `resolveDualTime`: proposal-bound/source-derived window + source aggregation. Unknown sources do not produce a validFrom; an explicit date without source quality is at most approximate; exact without any date resolves unknown. Schema rejects timeQuality=unknown carrying a boundary. validTo/validFrom range is compared as instants.
- recordedAtUtc/revisedAtUtc remain distinct from validFromUtc/validToUtc. Historical sources are never rewritten. Superseding updates only the old item's revision metadata/history link, never its source records or recordedAtUtc.

## Proposal update/supersede

- ProposalOperation: create | update | supersede; optional targetItemId and expectedRevision are whitelisted fields.
- Schema requires target for non-create, positive integer expectedRevision, rejects create targets and unknown operations.
- Same commitProposal pipeline: snapshot CAS, evidence guard, tombstone, admission still apply. Added lifecycle checks: target must be in input snapshot itemIds; target must exist and be active/candidate/contested; not already superseded; expectedRevision must match target revision (CAS_SNAPSHOT_MISMATCH); same subject; update keeps topicSlot (UPDATE_TARGET_MISMATCH). New reason codes: UPDATE_TARGET_NOT_FOUND / UPDATE_TARGET_NOT_ACTIVE / UPDATE_TARGET_MISMATCH.
- persistItemInDraft creates a fresh item revision (old revision + 1, first version revision 1), sets supersedes, and marks the prior item status='superseded', supersededBy=new id, supersededAtUtc=now, revisedAtUtc=now (recordedAtUtc stays first-write time). Prior view remains in state.items as revised history; superseded is excluded from search/Dreaming.
- Accepted transitions add a persistent relationship (updates for update; supersedes for supersede) and expose getRevisionHistory(itemId) (oldest→newest).

## Retrieval eval baseline (read-only)

- schema retrieval-eval/v4. Golden cases accept expectedEmpty=true negatives, forbiddenItemIds, caseType/category for positive, ambiguous, conflicting_stale, subject_scene_separated, disclosure_gated, negative (aliases normalized).
- Rows carry querySha256, expectedIds (IDs only), expectedEmpty, forbiddenItemIds, rank, topKIds, topKCount, passed, latencyMs. Raw query and raw note fields are gone from latest.json and jsonl.
- Top-level negative summary and byCaseType summaries added; self rows remain kind=self and caseType=self. state fingerprint before/after remains identical (no mutation).
- Existing .temp/retrieval_eval_smoke files with raw queries were intentionally not touched (hard constraint); regenerate/remove them outside this task before release.

## Verification

- TS 225 passed; Python 63 passed.
- TS line 92.25%, branch 80.38%, function 88.99%.
- Python line 95.00%, branch 92.50%, combined 94.35%; main.py 100%.
- tools/check.py: ALL PASSED (8 steps), all exit 0.

## Remaining for Task F2–F3

- F2: make backup-restore tombstone replay cleanup atomic with the restore transaction; crash-safe idempotent purge recovery journal; handle pre-existing raw retrieval eval artifacts without violating no-touch constraints.
- F3: proposal withdraw/retraction and archive retention/backup policy; real remote Dreaming client + running both archive extraction and memory-item analysis in one cycle remains deferred.
