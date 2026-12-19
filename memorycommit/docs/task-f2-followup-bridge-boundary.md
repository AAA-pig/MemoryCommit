# Task F2 — Owner Follow-Up Facet & Host/Bridge Boundary Review

Base: 56271d86681d632d3d14da41e9994dd9919c58c5. Scope: explicit owner-authored time-bound follow-ups + bridge reliability boundary; no frontend/archive/backup changes and no Python business authority.

## 1. Follow-up design (Core authority)

- Added a CoreState facet (not a new memory engine): `followUpPlans: Record<string, FollowUpPlan>` and `followUpState: {enabled, lastDeliveredAtUtc?, deliveredByUtcDay}`; additive migration defaults were added to old v1/v2 documents.
- Only explicit owner command `/记忆 计划 加 <dueISO> <expiresISO> <content>` can create a plan. No LLM tool, normal MemoryItem, Dreaming path or inference creates a plan. The Core command path also requires the session UMI to match; bridge/host only forward arguments.
- Plan fields: id (fu_...), sessionId, content, dueAtUtc, expiresAtUtc, createdAtUtc, status pending/delivered/expired/cancelled; optional deliveredAtUtc/expiredAtUtc/cancelledAtUtc. Max content 300 chars; max 20 pending plans per session; expires must be after now and after due.
- `claimDueFollowUps(sessionId)` runs in Core and is the only delivery transition. It deterministically expires overdue pending plans, picks the earliest due/ID, sets status delivered, lastDeliveredAtUtc and daily count. Cooldown = 60 minutes globally; rate cap = 3 delivered per UTC day; owner switch (`setFollowUpEnabled(false)`) stops claims without deleting plans. Returns explicit reasons: claimed / disabled / no_due_plans / cooldown_active / rate_cap_reached.
- Host `/记忆 计划 [加|取消 <id>|开|关]` is owner-only via the existing owner gate and formats Core results. On a successful owner private-chat conversation_request the host asks Core `claim_due_follow_ups(umo)` and only renders returned claims into the prompt block; group/non-owner/other-session paths never claim. No eligibility, expiry, cooldown or switch decision is in Python.

## 2. Host/bridge boundary review + hardening

- Existing hardening verified: timeout/IO/exit drops the child process; next request respawns; sequence ids stay monotonic; response-guard timeout falls back to safe text.
- Added bounded exponential retry backoff in TsCoreBridge: BRIDGE_IO/BRIDGE_TIMEOUT/BRIDGE_EXITED/BRIDGE_NOT_BUILT count as consecutive failures, delay = min(5s, JJ_MEMORY_TS_RETRY_BACKOFF_SECONDS * 2^(n-1)) with default 0.25s, success and close reset; waiting occurs inside the existing RLock. This avoids retry storms while keeping reconnect working.
- Added a real child-kill reconnect test (Node bridge): kills the live process then health succeeds on a new pid; timeout/drop/respawn and bounded backoff growth/reset tests added.
- Added cross-restart JsonFileStore test: archive cursor, superseded old view, revision 2 lineage, revision history, follow-up state and disable switch survive reopen. TypeScript still owns all transitions.

## 3. Changed files

memorycommit/src/core/types/follow-up.ts (new); memorycommit/src/core/memory-core.ts; memorycommit/src/core/store/db.ts; memorycommit/src/core/store/schema-migrations.ts; memorycommit/src/index.ts; memorycommit/src/bridge/bridge.ts; ts_core_bridge.py; ts_core_integration.py; memorycommit/src/tests/unit/task-f2-followup.test.ts (new); tests/test_ts_core_bridge_surface.py; tests/test_ts_core_bridge_plugin.py; memorycommit/docs/task-f2-followup-bridge-boundary.md; README.md; AGENTS.md (git-ignored).

## 4. Verification

- TS 228 passed; Python 68 passed.
- TS line 92.08%, branch 80.18%, function 88.68%.
- Python line 94.83%, branch 92.09%, combined 94.12%; main.py 100%.
- tools/check.py: ALL PASSED (8 steps).

## 5. Remaining for Task F3

- Proposal withdraw/retraction, archive retention/backup policy, real remote Dreaming client, and running archive extraction + memory-item analysis in one cycle remain deferred.
- Follow-up plans are scoped to the owner private-chat session and one-shot; recurrence and calendar/timezone UX beyond explicit UTC ISO timestamps were intentionally not added.
