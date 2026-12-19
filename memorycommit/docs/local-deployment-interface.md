# Local-First Deployment Interface

Scope: local stdio bridge only — no TCP/HTTP listener is opened; Python remains a thin host. These endpoints are observability/shutdown controls, not a deploy engine and not a memory-state mutation API.

## Probes

- `liveness_probe` (no args): `{ok:true, probe:'liveness', alive:true, nowUtc, uptimeMs}`. Contains no memory content or state path.
- `readiness_probe` (no args): `{ok:true, probe:'readiness', ready, degraded, checks:{stateReadable,tombstoneReplayCompleted,localModelConfigured,leakCheckerHealthy}, reasons:[...]}`.
- `ready` requires state readable + tombstone replay complete + not shutting down. `degraded` reflects only leak-checker health (missing local model is reported, not hidden); readiness does not disable request-side injection.
- Machine reason codes include `state_unreadable`, `tombstone_replay_incomplete`, `local_model_not_configured`, `local_model_unhealthy`, `shutdown_requested`.

## Owner-gated read-only supervision

- `supervision_snapshot {actor}` requires an owner private-chat actor: non-empty id, `isOwner:true`, `authenticated:true`, `channelType:'owner_dm'`. Group/other channels get `{ok:false, reasonCode:'OWNER_CHANNEL_REQUIRED'}`.
- Returns JSON schema `local-supervision/v1`: readiness, counts (sources/items/pending confirmations/rejections/pending follow-ups/evolution requests), evolutionStatusCounts, followUpStatusCounts, the content-free Supervisor Ledger summary, and shutdownRequested.
- It is read-only: state, policies, items and counters are unchanged. It never includes item content, raw source text, titles, scope targets, statePath or query text.
- Host `/记忆 监督` is owner-gate checked in the existing command dispatcher (group UMO denied) and returns the same structured JSON.
- Existing content-free read ops `list_supervisor_events` / `summarize_supervisor_ledger` remain available and strict-validated.

## Graceful shutdown

- `request_graceful_shutdown {actor}` is owner-channel-gated. An accepted call returns `{ok:true, accepted:true, alreadyRequested:false, atUtc}`; repeated calls while the process still lives are idempotent (`alreadyRequested:true`).
- The CLI writes the JSON response, closes readline and breaks its loop, so the current request completes before process exit. It exits with code 0 when idle; no new requests are read after shutdown.
- While still alive liveness stays true; readiness becomes false with reason `shutdown_requested`. Shutdown state is process-local, not persisted as memory state.

## Python thin wrappers

`ts_core_bridge.py` adds `liveness_probe()`, `readiness_probe()`, `supervision_snapshot(actor)`, `request_graceful_shutdown(actor)`. They only serialize a JSON-line request; no decision logic.

## Non-goals

- No network exposure, no automatic restart supervisor, no deploy, no file/config write endpoints, no auto-tuning, no raw memory content.
- Local model deployment remains documented separately in `local-model-deploy.md`.
