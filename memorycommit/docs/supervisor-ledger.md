# Increment 1 — Supervisor Ledger

> Increment 2 update: Supervisor Ledger also records content-free `evolution_request` events and evolution counters; see `evolution-request.md`.

Base: d20ef200c6869748138290d484c287a8170ba94f. Scope: bounded content-free observability and advisory-only recommendations; no gate, threshold or policy change.

## Contract

- `CoreState.supervisorLedger` is an additive facet (old documents migrate to an empty ledger). It is a content-free, ID-bearing event log: `eventId`, `atUtc`, `kind`, machine `code`, optional `refIds` (proposal/item/run IDs), `cursor`, `latencyMs`.
- Not stored: raw memory text, source rawText, candidate output, query text, free-form reasons or notes. Codes are normalized to a short machine token; counters use fixed numeric fields.
- Bounded retention: `SUPERVISOR_LEDGER_MAX_EVENTS = 200`. Only the newest 200 events are retained; `totalRecorded` continues across drops and `droppedByRetention` records the number dropped. Counters survive retention.
- Event kinds recorded at real boundaries: `gate_rejection`, `cas_block`, `tombstone_block` (commit gate), `egress_block`, `degraded` (egress checker block/fail-closed or degraded flag), `archive_cursor_advance`, `archive_cursor_stall` (Dreaming archive cursor), `latency` (Dreaming model call; blocked/degraded egress check also samples).
- Commit mapping: CAS_SNAPSHOT_MISMATCH -> cas_block; TOMBSTONE_HIT/BLOCKED_RESURRECTION -> tombstone_block (including accepted pending-confirm resurrection review); other rejected receipts -> gate_rejection. Rejection code counts remain queryable in `rejectionCodes`.
- Archive stall machine codes include no_new_records, model decision reasons, snapshot_error, model_failed, budget_exceeded; successful cursor commit records code dreaming-archive with the numeric cursor.
- `summarizeSupervisorLedger()` returns counts, rejectionCodes, egressBlockActions, archiveStallReasons, latency {samples,totalMs,averageMs,maxMs}, retention metadata, and `recommendations` with `appliesAutomatically:false` / `advisoryOnly:true`.
- `generateSupervisorRecommendations` is a pure offline helper. It never mutates thresholds, gates, admission, egress policy, memory items or the ledger.

## Bridge ops (read-only, strict validation)

- `list_supervisor_events` accepts only `limit` (integer 1..100), `kind` (one of the eight event kinds), and `code` (machine code matching letters/digits/underscore/dot/colon/hyphen, max 80). Unknown fields are rejected. It returns newest-first events plus matched/retained/maxEvents.
- `summarize_supervisor_ledger` accepts no arguments; any argument is rejected.
- Neither op calls a mutating Core method; they read the state only. Python wrappers `list_supervisor_events` / `summarize_supervisor_ledger` are thin pass-throughs.

## Tests and gate

- New `supervisor-ledger.test.ts`: bounded retention (200 retained / 213 recorded / 13 dropped), advisory-only recommendations, gate/CAS/tombstone event counts and machine codes, egress block + degraded + latency recording, archive cursor advance/stall, zero raw sentinel leakage, read ops do not mutate state or policy, strict bridge arg validation.
- Python wrapper argument test added.
- Current gate: TS 235 passed, Python 69 passed; TS line 92.22%, branch 80.61%, function 88.92%; Python line 94.87%, branch 92.17%, combined 94.16%, main.py 100%; tools/check.py ALL PASSED (8 steps).

## Non-goals / next increment

- No automatic tuning, no automated gate/threshold edits, no self-deploy, no scheduler, no EvolutionRequest implementation, no frontend or historical archive changes.
- This ledger is an input for the next increment's Scoped EvolutionRequest design; recommendations are advisory text/codes for offline review only.
