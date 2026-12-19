# EvolutionRequest — Protocol Invariant Card

Normative contract for `core/evolution/*` and `core/types/evolution-request.ts`. It records authorisation only; it does not deploy code or change configuration.

## State machine

- Statuses: `proposed`, `declined`, `approved`, `executed`, `expired`, `rejected`.
- Only transitions: `proposed -> approved -> executed`; `proposed|approved -> declined|expired|rejected`. `executed`, `declined`, `expired`, `rejected` are terminal.
- `executed` is single-use: replays return `EVOLUTION_ALREADY_EXECUTED`; execution records `executedAtUtc`, `executedBy`, `executionCount=1`.
- `expiresAtUtc` must be future and at most 30 days away. Expiry is deterministic and lazy (approve/execute/decline/list).

## Scope binding

- Scope is `{kind, targets}`: kind in `supervisor_review|local_model_check|retrieval_eval|documentation`; targets are 1..20 unique machine IDs/codes (no wildcard/free text), sorted before hashing.
- `scopeDigest = sha256(canonicalJson({kind,targets}))` is stored on the request. Both approve and execute must present that exact digest; mismatch -> terminal `rejected` (`EVOLUTION_SCOPE_MISMATCH`).
- A requestId binds only its own record and scope. There is no inheritance, parent/wildcard/‘subsequent’ grant; every new request needs its own `approved` transition.
- Chat text is never authorisation. Only the structured owner actor + exact scopeDigest on the operation are accepted.

## Owner and model authority

- Owner-level actions (submit, list, approve, execute) require `isOwner:true`, `authenticated:true`, `channelType:'owner_dm'`, non-empty id. Otherwise fail with `OWNER_CHANNEL_REQUIRED`; missing actor is rejected at the bridge input boundary.
- Explicit model refusal: `modelObjection:true` at submit, or `decline_evolution_request` with `actorType:'model'`, sets `declined` and `decisionCode:'MODEL_OBJECTION'`. Decline never grants approval.
- `decline` also accepts the owner actor (`OWNER_DECLINED`). A decline or rejection cannot later be approved/executed.

## Bridge operations (strict allowlisted args)

- `submit_evolution_request {actor,title,rationaleCode,scope,expiresAtUtc,requestedBy?,modelObjection?}`
- `approve_evolution_request {actor,requestId,scopeDigest}`
- `execute_evolution_request {actor,requestId,scopeDigest}`
- `decline_evolution_request {actor,requestId}`
- `list_evolution_requests {actor,status?,limit?}` (limit 1..100).

## Audit

- Every transition adds a content-free Supervisor Ledger `kind:'evolution_request'` event: only code, timestamp and `requestId` in refIds. Titles, rationale text, targets and chat text are never ledger content.
- Codes: `submitted`, `model_objection_submitted`, `approved`, `executed`, `declined_owner`, `declined_model_objection`, `expired`, `scope_mismatch`, `invalid_transition`, `already_executed`, `owner_required`.

## Non-goals

- Local Deploy Interface (file/config writes, deploy receipt, rollback) is a later increment. `execute` only records the protocol transition.
- No autonomous approvals, gate/threshold changes, or auto-tuning.
