# Increment 2 — Scoped EvolutionRequest Protocol

Base: 341685fa8dc05922f6995a14b67030b6a79f99c5. Scope: Core-only request protocol, owner authorisation and Supervisor Ledger audit; the Local Deploy Interface is intentionally not implemented yet.

## State and scope

- `CoreState.evolutionRequests` stores records keyed by `evo_...`. Additive migration defaults old state to `{}`.
- Statuses: `proposed`, `declined`, `approved`, `executed`, `expired`, `rejected`.
- Scope kinds: `supervisor_review`, `local_model_check`, `retrieval_eval`, `documentation`. A scope is `{kind, targets}` where targets are 1..20 unique machine IDs/codes (letters/digits/underscore/dot/colon/hyphen, max 80), sorted before digesting. Wildcards/free-form instructions (for example `*` or 'handle subsequent ones yourself') are invalid or a digest mismatch.
- `scopeDigest = sha256(canonicalJson({kind, targets}))` is stored with the request. Approve and execute must present that exact digest; no prior chat context is consulted. A mismatch turns the request into terminal `rejected` (`EVOLUTION_SCOPE_MISMATCH`) and cannot execute later.
- A request is bounded to at most 30 days and must have a future `expiresAtUtc`. Lazy expiry runs on approve/execute/decline/list; expired is terminal `expired`.
- No inheritance: a requestId only authorises its own record/scope. A new request starts at `proposed` and needs its own approval. Approval/execution args have no parent, wildcard or 'subsequent' field.
- Single use: only `approved` -> `executed`; execution sets `executionCount=1` and `executedAtUtc`. Replays return `EVOLUTION_ALREADY_EXECUTED`. This increment does not perform file/config changes; `execute` only records the protocol transition. Future Local Deploy must consume that exact record.

## Authorisation and model objection

- Owner actions require an `EvolutionActor` with a non-empty id, `isOwner:true`, `authenticated:true`, `channelType:'owner_dm'`. Submit/list/approve/execute otherwise return `OWNER_CHANNEL_REQUIRED`; the bridge rejects missing/malformed actor input before dispatch.
- `submit_evolution_request` accepts optional `modelObjection:true`: an explicit model refusal makes the new request `declined` with decisionCode `MODEL_OBJECTION` and it cannot be approved.
- `decline_evolution_request` accepts an owner actor (owner decline) or an explicit model actor (`actorType:'model'`, `authenticated:true`, `isOwner:false`) saying no; status becomes `declined`, decisionCode `OWNER_DECLINED` or `MODEL_OBJECTION`. Decline never approves or executes.
- Human language such as an admin reply — even 'handle subsequent ones yourself' — is never parsed as authority. The protocol only accepts the bounded scope digest and explicit owner-auth actor on each operation.

## Bridge ops (arguments are allowlisted; unknown fields rejected)

- `submit_evolution_request`: `{actor, title, rationaleCode, scope, expiresAtUtc, requestedBy?, modelObjection?}` -> `{ok, requestId, status, request}`.
- `approve_evolution_request`: `{actor, requestId, scopeDigest}`.
- `execute_evolution_request`: `{actor, requestId, scopeDigest}`.
- `decline_evolution_request`: `{actor, requestId}` (owner or explicit model objection).
- `list_evolution_requests`: `{actor, status?, limit?}` (limit 1..100). Returns records sorted oldest→newest, last slice.
- Python `ts_core_bridge.py` adds thin pass-through wrappers only; no authority logic in Python.

## Supervisor Ledger audit hooks

- Every transition emits content-free `kind:'evolution_request'` events with only machine `code`, timestamp, and `requestId` in `refIds`. Codes: `submitted`, `model_objection_submitted`, `approved`, `executed`, `declined_owner`, `declined_model_objection`, `expired`, `scope_mismatch`, `invalid_transition`, `already_executed`, `owner_required`.
- Title/rationale text, scope targets and natural-language admin replies never enter the Supervisor Ledger. New summary fields: counts.evolutionEvents and evolutionDecisionCodes. Bounded 200-event retention still applies; no gate/threshold/policy variable is changed.

## Tests and gate

- New `evolution-request.test.ts`: happy path request -> approve -> execute; validation of single-use replay, non-inheritable/unapproved execution; scope mismatch rejection at approve and execute; wildcard scope invalid; explicit model refusal (decline op and submit flag); deterministic expiry; owner auth denial; bridge allowlist validation and complete bridge lifecycle; no item/policy mutation; ledger code audit and no secret title leakage.
- Python thin wrapper argument test added.
- Gate snapshot: TS 239 passed; Python 70 passed; TS line 91.77%, branch 80.06%, function 88.90%; Python line 94.86%, branch 91.59%, combined 94.01%; tools/check.py ALL PASSED (8 steps).

## Non-goals / next increment

- Local Deploy Interface (actual file/config writes, deployment receipt, rollback) remains Increment 3. This module is protocol and guard only.
- No autonomous approvals, no prior-chat inference, no wildcard/multi-request grant, no auto-tuning and no gate/threshold changes.
