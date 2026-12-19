# Retrieval/Injection Config Externalization v1

Separate commit from audit/cutover logic. No hyperparameter sweep was performed.

## File and schema

`memorycommit/config/retrieval-injection.v1.json` is the frozen default config:

```json
{
  "schema": "memorycommit-retrieval-injection/v1",
  "version": 1,
  "status": "frozen",
  "retrieval": {
    "min_score_threshold": 0,
    "half_life_days": 30,
    "half_life_access_boost": 0.5,
    "max_half_life_factor": 5
  },
  "injection": {"slots": 4, "max_chars": 420, "max_item_chars": 80, "cooldown_minutes": 25}
}
```

`memorycommit/src/core/retrieval-config.ts` validates the schema/version/status, exact keys and numeric bounds. Unknown/newer version/missing keys/non-finite or out-of-range values fail closed (`RetrievalConfigError`). `status` must be `frozen` before tuning; attempts to mark a draft `tunable` are rejected. Defaults equal the v1 config file.

## Precedence and integration

1. frozen config file (default path or `JJ_MEMORY_RETRIEVAL_CONFIG`)
2. environment overrides: `JJ_MEMORY_MIN_SCORE_THRESHOLD`, `JJ_MEMORY_HALF_LIFE_DAYS`, `JJ_MEMORY_HALF_LIFE_ACCESS_BOOST`, `JJ_MEMORY_MAX_HALF_LIFE_FACTOR`, `JJ_MEMORY_INJECT_SLOTS`, `JJ_MEMORY_INJECT_MAX_CHARS`, `JJ_MEMORY_INJECT_MAX_ITEM_CHARS`, `JJ_MEMORY_INJECT_COOLDOWN_MINUTES`
3. explicit code `overrides` passed to `resolveRetrievalConfig`

TS: `MemoryCore` stores the resolved config once; `search` passes its retrieval fields to `searchMemoryItems`, and `applyInjectionBudget` supplies missing options from `injection`. Python: `ts_core_integration.py` reads the same v1 config for `INJECT_SLOTS/INJECT_MAX_CHARS/INJECT_COOLDOWN_MINUTES`, then keeps its existing env override behavior and invalid-env fallback.

`min_score_threshold` defaults to **0**, matching previous TS filtering. A hit is kept only when score > 0 and >= threshold. Legacy Python `0.15` is explicitly a tuning candidate, not a default and not written anywhere. `BM25_K1`/`BM25_B` stay untouched 1.5/0.75 and are deliberately absent from the config.

Never externalized/tunable here: admission thresholds, D0–D3, confirmation quotas, tombstone TTL, purge scope, leak rules, model trust allowlist, golden set.

## Old value → new value (behavior-preserving)

| Parameter | Old source value | v1 config value |
|---|---:|---:|
| retrieval.min_score_threshold | implicit TS score > 0 (no numeric threshold) | 0 |
| retrieval.half_life_days | HALF_LIFE_DAYS = 30 | 30 |
| retrieval.half_life_access_boost | HALF_LIFE_ACCESS_BOOST = 0.5 | 0.5 |
| retrieval.max_half_life_factor | MAX_HALF_LIFE_FACTOR = 5 | 5 |
| injection.slots | DEFAULT_INJECT_SLOTS = 4 | 4 |
| injection.max_chars | DEFAULT_INJECT_MAX_CHARS = 420 | 420 |
| injection.max_item_chars | DEFAULT_INJECT_ITEM_CHARS = 80 | 80 |
| injection.cooldown_minutes | DEFAULT_INJECT_COOLDOWN_MINUTES = 25 | 25 |

Metrics: no retrieval-quality claim; parameter values are unchanged so default behavior is identical. Tests assert default search/score equality, threshold filtering at >0, config injection through `MemoryCore`, and existing TS/Python suites green.

## Rollback point

- Code rollback point: config commit parent `4468a51e06985aca42ad2db706c5919d3967d124` (audit/cutover commit); full phase baseline is `4a33c2c10befde3f2535278087e6409a4ee1c212`. Revert the config commit; no persisted state/schema/data migration exists in this commit.
- Config file can be replaced/removed only in a separately reviewed change; the runtime validates schema/version and fails closed. Env override can be unset to return to file defaults.

## Tuning gates (not started)

- **Dreaming budget tuning: BLOCKED/FROZEN** — no local model deployed; 0 real cycles (<20 required).
- **P2 injection tuning: DEFERRED** — injection pipeline not live (need local model deployed or rules-only owner-DM fallback).
- **Soft negatives**: need ≥30 before tuning; not established. Hard negatives (leakage, privilege escalation, tombstone resurrection, ≥1 per red-team case) are a separate zero-failure gate, not counted toward 30.
- **Baseline**: production cutover has not occurred; pre-cutover engineering numbers are not a tuning baseline.
- Golden cases remain human-governed; confirmed-purged-ID cases are auto-invalidated only as described in the audit report.
