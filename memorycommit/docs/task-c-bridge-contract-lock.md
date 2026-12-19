# Task C — Bridge Stability, Contract Lock & Gate Baseline

Date: 2026-12-19. Base: 27a84be5f645a2e8bad4e461a2929a9d14afe482. Scope: audit and lock the Python bridge ↔ TS Core contract after Task A2 and Task B; no new storage features, no frontend console work.

## 1. Audit verdict

- Error mapping: TS BridgeDispatcher emits protocolVersion=1 with ok/error{code,message}; TsCoreBridgeError carries the same code. Timeout → BRIDGE_TIMEOUT and the child process is dropped; process exit → BRIDGE_EXITED; missing build → BRIDGE_NOT_BUILT; write failure → BRIDGE_IO; BAD_REQUEST from a real bridge → TsCoreBridgeError(code='BAD_REQUEST'). New hardening: non-object JSON frames are skipped, protocolVersion mismatch is rejected as BRIDGE_PROTOCOL_MISMATCH, malformed error payload maps to BRIDGE_ERROR instead of AttributeError.
- Timeout/fallback: after a timeout the bridge drops the child (no stale response can cross requests); the next request must restart. New test covers this. In on_llm_response, a bridge failure with an active egress guard rewrites resp.completion_text to the fixed safe reply, clears the UMO guard, and retries only with a source whose rawText is the safe reply (the original candidate text is absent from the retry payload). If the retry also fails the safe text remains. Without a guard the exception is logged by the safe host wrapper and is not silently turned into a reply rewrite.
- Owner identity: is_owner requires the exact UMO in the owner list and now rejects any GroupMessage marker case-insensitively (shared _is_group_umo used by is_owner, is_group and memory_command). Existing tests confirm group-UMO configured owners and non-owner private chats get OWNER_DENY_TEXT and make zero bridge calls for all six owner tools and commands. OWNER_DELETION_ACTOR still requires channelType=owner_dm.
- Purge/tombstone read/sync isolation: after owner confirmation succeeds, bridge list_items/search/list_sources/list_archive are empty, archive_read_after returns no records, capture_snapshot returns empty itemIds/sourceIds, and the TS tests prove zero residuals in all registered state layers and the archive. Re-observing the same AstrBot event after the purge follows the existing tombstone resurrection-review contract: it creates a pending_confirm item with BLOCKED_RESURRECTION and search stays empty; it is not active/injected and needs explicit owner confirmation. The TS backup-import test confirms an old backup cannot revive the deleted item. No bridge read path can expose a confirmed-purged item.
- Runtime/path hygiene: diff review found no new debug prints (console.log/debugger/print) and no new hardcoded local paths in TS/Python source additions. max evidence path remains the existing CLI statePath handling in D:\jingjingMemory\active\state.json; Python bridge remains a thin JSON-lines client.

## 2. Changes

- ts_core_bridge.py: added BRIDGE_PROTOCOL_VERSION=1; request() ignores non-object JSON frames, rejects a mismatched protocolVersion with BRIDGE_PROTOCOL_MISMATCH, and tolerates a malformed non-dict error payload (maps to BRIDGE_ERROR).
- ts_core_integration.py: shared _is_group_umo() helper used by is_owner/is_group and memory_command so the group-marker guard is case-insensitive.
- tests/test_ts_core_bridge_surface.py: tests for non-object JSON, protocol mismatch, malformed error payload, and timeout → process drop → next request restart on a new sequence id.
- tests/test_ts_core_bridge_plugin.py: removed an 'or True' weak assertion for failed memory_propose; added guarded-response timeout fallback test (2 calls, safe source only, guard cleared); added mixed-case group UMO owner-isolation test.
- tests/test_review_regressions.py: after confirmed purge assert list_sources/list_archive/archive_read_after/capture_snapshot are empty; added re-observation test for the tombstone resurrection-review contract.
- .gitignore: strict UTF-8 decode OK, no U+FFFD/mojibake; comments readable; required ignore rules verified in Git for .coverage, .temp/, .test-tmp-*/, backups/ and uv.lock. No change was needed. backups/, .temp and historical snapshots were not modified. (The gate writes only ignored coverage output under .temp.)

## 3. Verification

- Full gate after Task C: TS 214 passed, Python 62 passed, TS line 91.96% (branch 79.78%, function 88.53%), Python line 95.00% (branch 92.50%, combined 94.35%), main.py 100%. tools/check.py ALL PASSED (8 steps).
- Targeted bridge/review tests: 59 passed before the final full gate; full gate runs the complete Python suite (62 passed).
- Diff scope: 7 tracked files (3 Python test files, ts_core_bridge.py, ts_core_integration.py, this report, README.md); AGENTS.md baseline numbers were reconciled locally but it is git-ignored.
- Mutation checks: disabling the protocolVersion guard made the new surface test fail (1 failed, exit 1); reverting _is_group_umo to case-sensitive made the mixed-case owner-isolation test fail (1 failed, exit 1). Both source files were restored byte-identically (ts_core_bridge.py SHA-256 0dceb0ddff8c7f0591969330f46382a6520e8cb46082fba508d7df5a3cc2c192; ts_core_integration.py SHA-256 0281861b22d1b8d8151c9904a4daec327810e9a9c114aafa4b14c2e8f53e76e5).

## 4. Remaining risks and Task D candidate

- Task B purge spans state transactions and an archive rewrite; it is not one cross-file ACID transaction. A crash mid-purge leaves the request pending (no success receipt, suppression active) but can leave partially removed data. This is the next reliability gap.
- Verified purge only covers Core-managed state layers plus the CLI-configured conversation archive. Owner exports, manual backups, retrieval-eval logs and legacy-archive are outside the automatic purge boundary; legacy-archive is untouched.
- Re-observation after purge intentionally enters pending_confirm resurrection review; this is not silent resurfacing, but it does expose the restatement to the owner queue by design.
- Task D candidate (recommended): crash-safe, idempotent purge recovery — explicit request state/journal, resume after interruption, and a testable atomic finalize boundary. Secondary candidate: Dreaming archive-feed integration using archive cursors and Task A model-access policy. Frontend console work stays deferred until re-scoped.
- Rollback: base 27a84be; before commit use git diff; after commit use git show/revert. Do not push.

## 5. Files changed

- ts_core_bridge.py
- ts_core_integration.py
- tests/test_ts_core_bridge_surface.py
- tests/test_ts_core_bridge_plugin.py
- tests/test_review_regressions.py
- memorycommit/docs/task-c-bridge-contract-lock.md
- README.md, AGENTS.md (baseline numbers only)
