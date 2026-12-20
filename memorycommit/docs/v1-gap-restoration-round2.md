# v1.7 gap restoration — Round 2 (2026-12-20)

Restored A5 (original message chain), A6 (injection observation log) and A7 (daily export + access-log prune). All are read/observation feature restorations; no legacy DB is written.

## A5 Original message chain
- New `LegacyMessageHistoryReader` reads old `ledger.db.message` (DatabaseSync readOnly + PRAGMA query_only + legacy path guard) and verifies the old chain: meta.message_no / message_head, contiguous seq, prev_id, and `sha256(prevDigest|role|at|content).hex[:32]` exactly.
- Actual old ledger: 4,679 messages, seq 1..4679, head 811d583727aa27a231eb26d68fcbe46c, verify ok=true.
- `search()` implements old search_messages: BM25 from the newest 200 candidates; if a query has no hit and there are older messages, expands to 2000; reports total/scanned/expanded/truncated. Single-char/stopword queries fall back to substring.
- Bridge adds `message_history_search`: merges current ConversationArchive hits + legacy message records; adds `legacy` flag, `at` (original local time), digest/prevId/legacySeq and chain verification. `list_archive` remains current-archive-only for compatibility.
- `/记忆 原话 [关键词]` now uses message_history_search and shows `旧原文`/`当前原文`, coverage hint (200→2000 or scanned/total) and `旧原文链校验 ok=... count=...`. `/记忆 自检` also reports old chain verification.
- Old message rows are not in Active Memory and not evidence; this only restores 原话 access (目标变更：旧 message 原话也算原话). No old ledger mutation.

## A6 inject-log
- Every owner/group handle_request after conversation_request calls `_log_injection`: `ts,outcome,query_len,budget,inject_slots,route,query_used,hit_count,rendered,withheld,dropped,chars,guard_active` plus any injection-budget stats (`eligible,selected,skippedCooldown,skippedSlots,skippedBudget,chars`). No content or raw prompt text is written.
- Default path `<state_path parent>/logs/inject-log.jsonl`; override `JJ_MEMORY_INJECT_LOG`. Existing file line count initialises the counter; >5000 lines rotates current file to `inject-log.1.jsonl` then writes new file. Failures only warn.
- Old `access_log` 7,992-row backfill is data-layer and stays deferred (B6).

## A7 daily export + access-log prune
- `_housekeeping` now calls `_maybe_daily_maintenance` after auto rebalance: once per local date per state path it atomically writes `EXPORT_DIR/记忆账本.md` (via .tmp + os.replace), then calls `prune_access_log(180, 200)`. Failures only warn and retry next housekeeping.
- New `pruneAccessLogEntries(entries, nowUtc, 180, 200)` keeps entries in the last 180 days AND the newest 200 per memory (union, so recently active logs survive while per-memory history is capped). Counters/accessCount are untouched; only accessLog entries are removed. MemoryCore.pruneAccessLog + bridge op + Python wrapper added.
- Old `access_log` 7,992 rows have not been migrated; the new state accessLog is pruned in place each day.

## Verification
- Full gate ALL PASSED: TS 311 passed, Python 94 passed; TS 92.14% line / 79.67% branch / 89.59% function; Python 93.59% / 90.11% / 92.68%.
- New tests: legacy message digest verification ok; 250-message oldest keyword expands 200→250; truncation reported; tampered content caught at t00002. Real old chain 4,679 verification ok via bundle. Bridge Python e2e returns total 4793/scanned314/truncated true/verification ok count4679.
- New tests: inject-log includes counts but not prompt content and rotates at 5000; daily export atomic file, prune call (180,200), once-per-day guard; prune union threshold test.

## Remaining
- A1–A7 from the owner-confirmed desktop TODO are now implemented; B1–B6 remain independent discussion/planning items.
