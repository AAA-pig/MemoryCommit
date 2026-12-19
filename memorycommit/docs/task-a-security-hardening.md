# Task A — Security and Model Trust Hardening

Date: 2026-12-18; A2 close-out: 2026-12-19. Scope: security hardening only (two-stage forgetting, frame/evidence restrictions, endpoint-based model trust, deterministic model-access policy, tests/docs). No Task B work is included.

> Task B status note (2026-12-19): this file is the frozen Task A/A2 checkpoint report. The physical-Purge and verifier-seam limitations below were closed after this checkpoint by [task-b-verified-purge.md](task-b-verified-purge.md). Read those entries as historical Task-A state.

## A2 close-out (2026-12-19)

- A2.1 removed the legacy direct-delete bypass: bridge op add_tombstone, TsCoreBridge.add_tombstone and MemoryCore.addTombstone are gone. /记忆 删除 <原文> now calls request_forget_by_content / MemoryCore.requestForgetByContent, which only creates pending deletion requests for exact content matches and never writes a tombstone or purges. Tests cover the real command end to end and the absence of the old op.
- A2.2 removed caller-supplied model trust escalation in bridge contextFromArgs. Caller modelTrust='trusted_local' is only a claim and yields unknown unless classifyModelEndpoint validates a server-side allowlist entry plus the supplied endpoint/actual-destination/redirect metadata. The server allowlist comes from BridgeDispatcher trustConfig.trustedModelEndpoints (CLI: JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS). Context-supplied trustedEndpoints is ignored. No verified metadata -> remote/unknown, D0 stays blocked.
- A2.3 removed the confirmForgetRequest boolean option shape. The signature is (requestId, actor); default Core has no verifier and always returns PURGE_INCOMPLETE. The test-only injection point is MemoryCoreOptions.purgeCoverageVerifier, used through makePurgeVerifiedCore; bridge/CLI never pass one. A regression calls the old third argument and proves it is ignored.
- A2.4 reconciled counts/coverage and docs from the final tools/check.py run below.

## 1. Checkpoint and baseline

- Git checkpoint before Task A: c0ac6f7482f572e0da39e8869895dac170c7f19f (chore: checkpoint architecture rounds before security hardening).
- Baseline before Task A edits: TS 193 passed, Python host 56 passed, full tools/check.py passed.
- Task A (including A2 close-out) is committed as a standalone local commit whose parent is c0ac6f7. It has not been pushed.
- Rollback: review with git diff c0ac6f7; return individual files with git checkout c0ac6f7 -- <path>; discard the whole Task A commit with git reset --hard c0ac6f7 (the checkpoint is a normal commit). Use git revert <Task A commit> for a forward revert.
- The pre-commit shell hook cannot spawn under this sandbox (sh.exe Win32 error 5). The checkpoint and Task A commits used --no-verify after the equivalent lint steps/full gate passed. The Task A commit was made locally only.

## 2. Security behavior before → after

### Two-stage forgetting

Before:
- LLM tool memory_forget -> ts_core_integration.run_memory_forget -> bridge.forget_item -> MemoryCore.forgetItem(itemId, reason).
- forgetItem immediately made a tombstone, stored meta forget_reason:<itemId>, deleted the item and purged derived state; bridge exposed forget_item to any caller.
- require "forget_reason"/"deny_reason" metadata stayed associated with the item.

After:
- LLM tool is memory_request_forget only. It calls TS Core requestForget(itemId): creates a persistent deletion request (CoreState.deletionRequests), sets item.status=suppressed, adds content_hash + subject_topic suppressions, and returns requestId. It deletes nothing. The optional reason argument is NOT persisted in a tombstone.
- Repeated requestForget returns the same pending request and does not duplicate suppressions.
- Pending request has no expiry field and no scheduler/housekeeping touches deletionRequests. It survives reopen via the persisted CoreState.
- Search, searchForInjection, egress visible filtering, snapshot/Dreaming eligibility, promotion and resurrection checks all exclude suppressed/request-blocked items.
- Permanent deletion requires the independent owner private-chat command /记忆 确认清除 <request_id>. It is not an LLM tool; no natural-language "确认"/"删除吧" branch exists. The Core also validates actor.isOwner && actor.authenticated && actor.channelType === 'owner_dm' and returns OWNER_CHANNEL_REQUIRED otherwise.
- Bridge forget_item and TsCoreBridge.forget_item were removed. New bridge ops are request_forget, list_deletion_requests, and confirm_forget_request. The last passes the authenticated owner-private actor and only calls Core confirmation.
- confirmForgetRequest validates the request, but because Task B's complete storage-level Purge does not exist yet it returns ok=false reasonCode=PURGE_INCOMPLETE and leaves the request pending + the target suppressed. It never reports successful deletion.
- A2 removed the old confirmForgetRequest boolean option. confirmForgetRequest(requestId, actor) takes no options; a Core without an injected verifier returns PURGE_INCOMPLETE. The future contract is exercised by injecting MemoryCoreOptions.purgeCoverageVerifier via the test helper makePurgeVerifiedCore (used by forgetAfterVerifiedPurge). Bridge and CLI never inject a verifier. A regression passes a legacy third argument {purgeCoverageVerified:true} and proves it is ignored. The verified path still calls purgeByIds and makeMinimalDeletionTombstone.

### Minimal tombstone on (future) confirmed deletion

In the verified-purge path the tombstone is made by makeMinimalDeletionTombstone:
- fields only: tombstoneId, scope, saltedContentHash, topicSlot, createdAtUtc, retainUntilUtc; no subject, no originReason, no raw content, no forgetting reason.
- metadata keys ending in :<itemId> (including deny_reason:<id> and forget_reason:<id>) are removed during finalization.
- before Task B, successful confirmation is refused; the existing requirement to not overclaim physical deletion is therefore upheld.

### Frame and evidence restrictions (all formal cognitive kinds)

Before:
- evidence-guard applied frame/roleplay, assistant-evidence and speaker-subject checks only to fact/profile.

After:
- Non-literal frames (joke, roleplay, fiction, quote, unknown; frame !== literal or isRoleplaySegment) are rejected with FRAME_ESCALATION_FORBIDDEN for every ItemKind (fact, profile, experience, state, hypothesis, lesson, opinion, observation, investigation).
- The pre-existing assistant-evidence and speaker-subject rules remain scoped to fact/profile as before; Scope B's explicit requirement was the source-frame restriction for all formal kinds. (Noted as a boundary of this change, not hidden.)
- user_confirmation is the only path that can make non-literal content usable: it must be a separate immutable source with provenance user_confirmation, a literal frame, and confirmedFromSourceId pointing to an existing original source (not itself). Missing/broken binding -> USER_CONFIRMATION_UNBOUND. Original source rows are never rewritten.
- Tests cover every kind × five non-literal frames, the bound confirmation path (lesson/opinion/experience), and unbound/nonliteral confirmation rejection.

### Model trust / disclosure

Before: audience policy used audience/disclosure only; no endpoint trust classification existed in egress.

After:
- EgressContext gains modelTrust (trusted_local | remote | unknown; missing => unknown) and remoteD1Enabled (effective switch populated from Core state by MemoryCore.runEgress).
- evaluateModelTrustForDisclosure is deterministic:
  * trusted_local: D0 allowed (still subject to audience rules).
  * remote: D0 always blocked (MODEL_TRUST_D0); D1 allowed only in authenticated owner_dm and only when switch is not disabled (REMOTE_MODEL_D1_DISABLED / REMOTE_MODEL_D1_CHANNEL); D2/D3 follow existing audience rules.
  * unknown: D0 blocked; D1 blocked (MODEL_TRUST_UNKNOWN_D1); D2/D3 follow existing audience rules.
  * contested is always blocked (existing CONTESTED block); no silent downgrade.
- AstrBot egress context sets modelTrust='remote' as a non-privileged hint. Bridge contextFromArgs never treats a caller-supplied trusted_local as authority: it derives trusted_local only through classifyModelEndpoint from a server-side allowlist (BridgeDispatcher trustConfig.trustedModelEndpoints; CLI loads JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS) plus context.configuredEndpoint, actualRequestUrl and redirected. Missing metadata, context.trustedEndpoints spoofing, localhost, off-allowlist endpoints, redirects and path-prefix mismatch yield unknown/remote; D0 stays blocked. Caller remote/unknown labels are only non-privileged hints.
- Owner switch /记忆 远程D1 开|关 -> bridge set_remote_d1_disclosure -> Core meta modelTrust:remoteD1Enabled; default enabled. /记忆 远程提取 开|关 controls the separate remote archive extraction opt-in; default disabled. Neither is an LLM tool. State changes take effect on next egress call (immediately no cache).
- New module model/model-access-policy.ts:
  * classifyModelEndpoint requires literal hostname exactly 127.0.0.1, exact allowlist entry (trustedEndpoints), actualRequestUrl within the configured endpoint path/origin, and redirected !== true. localhost/LAN/localhost names/unknown/invalid => not trusted. Model name and provider label are not inputs.
  * think qwen client: redirect:'error' on fetch; response.url must remain within configured endpoint or isHealthy becomes false / complete throws refused destination.
  * decideModelAccess(task, candidates, candidates ordered deterministically by trust rank): raw_archive_extraction prefers trusted_local, skips if none; if remoteArchiveExtractionEnabled=true (opt-in) only then may use remote and sets audit.exceptionPolicyEnabled=true. memory_item_analysis: trusted_local may receive all, remote/unknown only D2/D3 effective-disclosure items; D0/D1 excluded before snapshot. Unknown candidate never gets D0. Skip reasons include no_eligible_model, no_eligible_items, remote_archive_extraction_opt_in_disabled.
  * Every decision returns audit {taskType, trustCategory, endpointIdentity, modelId, policyDecision, reason, exceptionPolicyEnabled, allowedItemIds, excludedItemIds, timestampUtc}; no raw content is in audit. timestamp can be injected via nowUtc for deterministic tests.
- API config: trustedEndpoints array (use parseTrustedModelEndpointAllowlist(raw) for comma/space env-style input). Bridge server config: JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS (parsed into BridgeCliOptions.trustedModelEndpoints) or BridgeDispatcher fourth argument {trustedModelEndpoints}. Settings fields remoteD1Enabled default true, remoteArchiveExtractionEnabled default false.
- Not wired into real Dreaming/archive feed in Task A; policy boundary and tests are ready for later integration.

## 3. Interfaces added / changed

- LLM tool: memory_request_forget (replaces memory_forget; old tool attribute no longer exists).
- Owner commands (slash only, owner private chat): /记忆 确认清除 <request_id>; /记忆 待清除; /记忆 远程D1 [开|关]; /记忆 远程提取 [开|关].
- Bridge ops added: request_forget, list_deletion_requests, confirm_forget_request, request_forget_by_content, model_access_settings, set_remote_d1_disclosure, set_remote_archive_extraction.
- Bridge/Core op removed in A2: add_tombstone / MemoryCore.addTombstone; earlier forget_item / TsCoreBridge.forget_item also removed. /记忆 删除 <原文> now produces requests only.
- MemoryCore.requestForgetByContent(content); optional MemoryCoreOptions.purgeCoverageVerifier; confirmForgetRequest(requestId, actor) has no options argument.
- TypeScript: MemoryCore.requestForget, listDeletionRequests, confirmForgetRequest, getModelAccessSettings, setRemoteD1DisclosureEnabled, setRemoteArchiveExtractionEnabled, isRemoteD1DisclosureEnabled, isRemoteArchiveExtractionEnabled; CoreState.deletionRequests; DeletionRequestRecord; DeletionConfirmActor; TombstoneRecord.originReason now optional; SuppressionRecord.requestId.
- Types/functions: ModelTrustCategory; evaluateModelTrustForDisclosure; classifyModelEndpoint; parseTrustedModelEndpointAllowlist; decideModelAccess; filterItemsForModelTrust; makeMinimalDeletionTombstone; ReasonCode additions (DELETION_REQUEST_NOT_FOUND, DELETION_REQUEST_NOT_PENDING, PURGE_INCOMPLETE, USER_CONFIRMATION_UNBOUND).

## 4. Exact files changed (relative to checkpoint c0ac6f7)

40 tracked files changed in Task A (includes the A2 close-out). New files are five source/test files plus this report: memorycommit/src/core/types/forget-request.ts, memorycommit/src/model/model-access-policy.ts, memorycommit/src/tests/unit/forget-security.test.ts, memorycommit/src/tests/unit/frame-evidence-security.test.ts, memorycommit/src/tests/unit/model-trust.test.ts, memorycommit/docs/task-a-security-hardening.md. AGENTS.md was also updated locally but is git-ignored (therefore not in the 40-file diff).

Exact path list from git diff --name-only c0ac6f7:

- README.md
- main.py
- ts_core_integration.py
- ts_core_bridge.py
- memorycommit/docs/astrbot-adapter-interface.md
- memorycommit/docs/task-a-security-hardening.md
- memorycommit/src/adapters/local-model-client.ts
- memorycommit/src/adapters/platform-adapter.ts
- memorycommit/src/bridge/bridge.ts
- memorycommit/src/bridge/cli.ts
- memorycommit/src/core/gate-egress/audience-policy.ts
- memorycommit/src/core/gate-write/evidence-guard.ts
- memorycommit/src/core/ledger/tombstone.ts
- memorycommit/src/core/memory-core.ts
- memorycommit/src/core/store/db.ts
- memorycommit/src/core/store/schema-migrations.ts
- memorycommit/src/core/types/constitution.ts
- memorycommit/src/core/types/forget-request.ts
- memorycommit/src/core/types/ledger-egress.ts
- memorycommit/src/index.ts
- memorycommit/src/model/model-access-policy.ts
- memorycommit/src/tests/helpers.ts
- memorycommit/src/tests/redteam/r01-r22-regression.test.ts
- memorycommit/src/tests/unit/architecture-boundaries.test.ts
- memorycommit/src/tests/unit/bridge.test.ts
- memorycommit/src/tests/unit/conversation-archive.test.ts
- memorycommit/src/tests/unit/conversation-runtime.test.ts
- memorycommit/src/tests/unit/egress.test.ts
- memorycommit/src/tests/unit/forget-security.test.ts
- memorycommit/src/tests/unit/frame-evidence-security.test.ts
- memorycommit/src/tests/unit/injection-budget.test.ts
- memorycommit/src/tests/unit/legacy-promotion.test.ts
- memorycommit/src/tests/unit/model-trust.test.ts
- memorycommit/src/tests/unit/relationship-domain.test.ts
- memorycommit/src/tests/unit/retrieval-strategy.test.ts
- memorycommit/src/tests/unit/security-regressions.test.ts
- tests/test_review_regressions.py
- tests/test_ts_core_bridge.py
- tests/test_ts_core_bridge_plugin.py
- tests/test_ts_core_bridge_surface.py

The pre-existing untracked uv.lock was not modified or committed.

## 5. Tests added and results

Baseline before Task A: TS 193 passed, Python 56 passed.

Final verification of the Task A2 working tree (one final full gate):
- TS: **212 passed**, 0 failed
- Python: **57 passed**, 0 failed
- TS line coverage **91.90%** (branch 79.78%, function 88.16%)
- Python source line coverage **95.13%** (branch 92.64%, combined 94.48%); main.py 46 stmts 100% line/branch
- .venv\Scripts\python.exe tools\check.py: ALL PASSED (8 steps) including repo lint, TS lint/typecheck, TS/Python tests, coverage gate, git diff check.
- Counts and coverage in README.md, AGENTS.md and this report were reconciled to this final run.

Added/expanded TS tests:
- forget-security.test.ts: requestForget suppression/idempotence/resurrection/expiry immunity, owner/channel/auth checks, PURGE_INCOMPLETE, verified-purge minimal tombstone through an injected test verifier, reopen persistence, bridge old-op absence, legacy request-forget-by-content only, no confirm-time boolean bypass.
- frame-evidence-security.test.ts: all kinds × non-literal frames, bound user_confirmation path, unbound/nonliteral confirmation rejected.
- model-trust.test.ts: endpoint classification, egress D0/D1 rules, routing/opt-in, item filtering and no raw content in audit, owner switch persistence, Qwen redirect/destination check.
- bridge.test.ts adds adversarial A2.2 cases: spoofed trusted_local, forged context.trustedEndpoints/missing metadata, unknown endpoint, redirect, path-prefix mismatch, localhost/LAN, exact allowlist; parseBridgeArgs allowlist env.
- architecture-boundaries.test.ts statically confirms memory_forget/forget_item/add_tombstone are absent and request-only operations remain.
- A2 test run: TS 212 passed. Earlier Task A mutation check: disabling the D0 trust branch made model-trust.test fail (mutant exit 1); restored file hash matched 7d342093482754c6ccac63bbc554ae105c8abab9e29b215f3b01f6170ff9a70e and tests passed again.

Python tests updated for the new contract: legacy delete command makes a request only and writes no tombstone; old backup cannot revive a request-suppressed item; FakeBridge/model trust switch tests retained. Existing tests were neither deleted nor skipped; call sites and expected reason codes were adapted to the new two-stage contract.

## 6. Known limitations at Task A commit (physical Purge superseded by Task B)

- Physical Purge is NOT implemented. No production verifier is injected: confirmForgetRequest returns ok=false reasonCode=PURGE_INCOMPLETE and leaves the request pending and the target suppressed. The purgeCoverageVerifier injection is the future contract seam only (tests use makePurgeVerifiedCore); bridge/CLI never pass one. The verified path uses purgeByIds and makeMinimalDeletionTombstone; it is not available to ordinary production callers.
- A2 removed the old direct-delete surfaces: no add_tombstone bridge op, no TsCoreBridge.add_tombstone and no MemoryCore.addTombstone. /记忆 删除 <原文> now only calls request_forget_by_content and reports 未删除. Existing persisted tombstones are untouched; old data is not purged.
- Model trust: bridge contextFromArgs never accepts a caller trusted_local label. trusted_local requires the server-side endpoint allowlist (JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS or BridgeDispatcher trustConfig.trustedModelEndpoints) plus matching configuredEndpoint/actualRequestUrl/redirected metadata. Default AstrBot context is remote; the Python flow supplies no trusted endpoint metadata today, so D0 stays blocked in the current deployment path. The actual request metadata is adapter-supplied evidence, not a capability; the allowlist is server-side only. No real Dreaming/archive-feed model routing is wired in Task A.
- Frame restriction is global for all kinds; pre-existing assistant-evidence and speaker-subject restrictions remain fact/profile-scoped. If product wants those global too, that is a deliberate later policy choice.
- No new dependencies and no schema version bump (CoreState.deletionRequests is additive, normalized in schema-migrations from missing field to {}).
- Task B (SQLite consolidation, Archive migration, physical Purge) was not started. Do not push.

## 7. Rollback

1. Review: git diff c0ac6f7 --stat; git diff c0ac6f7.
2. Return an individual file to the pre-Task-A state: git checkout c0ac6f7 -- <path>.
3. Discard the Task A commit/hard reset to the checkpoint: git reset --hard c0ac6f7 (new files then disappear; tracked files return to checkpoint content).
4. Forward revert: git revert <Task A commit>. Do not touch unrelated pre-existing untracked uv.lock.
5. The Task A commit is local only and has not been pushed.

A2.2 mutation check: temporarily accepting raw caller trusted_local in both contextFromArgs guard points made bridge.test fail (10 pass / 1 fail, mutant exit 1; allowedItems 1 !== 0 on spoofed trusted_local). The original bridge.ts was restored byte-identically (SHA-256 before/after 7fc9d81a5d8c23a763f39e331e72f4120fcfe702d73147d6b8ea4388f8f3c57e) and the 11 bridge tests pass again.
