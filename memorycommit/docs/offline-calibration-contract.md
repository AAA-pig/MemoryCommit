# Offline Calibration Contract (injection budget → cooling)

Status: advisory-only specification for Python auxiliary math, never runtime memory authority. Implementation: root `offline_calibration.py`; contract schema `offline-calibration/v1`; result schema `offline-calibration-result/v1`. No state read/write, no model call, no automatic config change.

## Two stages (fixed order)

1. **Stage A — injection budget**: candidates of `{slots,totalChars,perItemChars}`. Select a budget plateau first and freeze `selectedBudgetId`.
2. **Stage B — cooling**: only candidates whose `budgetId` equals the chosen Stage A ID are eligible. Compare `cooldownMinutes`; candidates for any other budget are ignored.

Each candidate has only numeric aggregates for both `train` and `validation` splits. Required: `cases`, `hits`, `leakCount`, `resurrectionCount`; optional numeric monitoring fields: `injections`, `repeatHits`, `degradedCount`, `latencyP95Ms`. Unknown text-shaped keys are rejected.

## Hard constraints and selection

- **Hard zero-leakage / zero-resurrection**: a candidate is feasible only if both train and validation have `leakCount == 0` AND `resurrectionCount == 0`. No trade-off, no averaging, no override.
- Validation hit rate = `hits / cases`; train is reported alongside. `plateauEpsilon` must be in `[0,0.5]`; selection uses the validation plateau only: all feasible candidates with score ≥ best validation score minus epsilon.
- Stage A tie-break: lowest `(slots,totalChars,perItemChars,id)` within the plateau (most conservative budget). Stage B tie-break: largest `cooldownMinutes` within the plateau (most conservative cooling).
- If no candidate is feasible, return `ok:false`, `errorCode:NO_FEASIBLE_BUDGET` or `NO_FEASIBLE_COOLING`; the report is still advisory-only and never applies a fallback.
- Input candidate order is irrelevant: validation sorts candidate IDs before hashing (`inputSha256 = sha256(canonical JSON)`), and plateauIds are returned sorted. Re-running the same file is deterministic.

## Content-free monitoring buckets

All bucket labels are fixed constants; they carry no memory/query text. The report includes the selected bucket labels and counters only:

- slots: `slots_1_2`, `slots_3_4`, `slots_5_8`, `slots_gt_8`
- totalChars: `chars_le_160`, `chars_161_320`, `chars_321_420`, `chars_421_640`, `chars_gt_640`
- perItemChars: `item_le_40`, `item_41_80`, `item_81_120`, `item_gt_120`
- cooldownMinutes: `cool_le_15`, `cool_16_30`, `cool_31_60`, `cool_61_180`, `cool_gt_180`
- optional latencyP95Ms: `lat_lt_100`, `lat_100_300`, `lat_300_1000`, `lat_ge_1000`

Input/test cases use IDs only; `queries`, `rawText`, `content` and unknown keys are contract errors.

## CLI skeleton

```powershell
.\.venv\Scripts\python.exe offline_calibration.py --input calibration-input.json
```

Exit 0 = feasible selection printed as JSON (`advisoryOnly:true`, `applied:false`); 2 = invalid contract; 3 = no feasible candidate. The CLI prints JSON only and writes no file. A selected result is a recommendation, not authorisation: applying any parameter requires a later explicitly approved EvolutionRequest/owner workflow.

## Current defaults (read-only context; not changed)

`DEFAULT_INJECT_SLOTS=4`, `DEFAULT_INJECT_MAX_CHARS=420`, `DEFAULT_INJECT_ITEM_CHARS=80`, `DEFAULT_INJECT_COOLDOWN_MINUTES=25`. No tuning is automatic; no gate, policy, or runtime default is mutated by this contract.
