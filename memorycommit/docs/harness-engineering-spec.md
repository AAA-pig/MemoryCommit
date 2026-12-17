# MemoryCommit Harness Engineering Specification (Single-System Lean TS Edition)

**Document Status:** Revised Engineering Execution Plan (Derived from MemoryCommit Constitution v0.1, Jingjing / Jixi Revision Notes & D-Drive Storage Layout)
**Target Runtime:** Single Unified TypeScript Core (`Node.js` / `TypeScript` strict mode)
**Primary Purpose:** Actionable engineering specification for an automated coding harness to build, validate, and run **one** unified MemoryCommit memory system with read-only access to legacy archives—retaining existing architectural modules without running dual engines side-by-side or bloating the repository.

---

## 1. Executive Scope & Lean Single-System Convergence

### 1.1 Single-System Rule (No Dual Engines or Parallel Systems)
The system converges onto **one unified TypeScript Core** and retires parallel multi-engine / multi-system coexistence:
- **Single Arbiter (`Core`):** All memory writes, state transitions, suppressions, purges, and egress decisions flow exclusively through deterministic TypeScript modules inside `src/core/`. No second active memory engine or dual-write runtime runs alongside it.
- **Decoupled Interfaces & Auxiliaries:** Messaging platforms (e.g., QQ / NapCat adapters, desktop control console, external clients) act purely as interchangeable external I/O adapters. Local small models (e.g., lightweight Qwen models) and optional helper utilities interact strictly across typed boundaries (JSON schemas, fenced data inputs, and read-only/advisory interfaces) and never mutate storage directly or bypass code gates.
- **Lean Implementation & Repository Hygiene:** Retain the core architectural modules listed in Section 2 so invariants, governance, and tests remain intact, while keeping implementations compact, single-path, and free of bundled databases, duplicate legacy runtimes, or bloated shadow pipelines.
- **Read-Only Legacy Archives + Active Store:** Historical databases under `D:\jingjingMemory\legacy-archive\` are exposed through a **read-only lookup/reader interface** so the bot can inspect/recall past records without mutating legacy archives or bulk-promoting unverified history into active memory; live writes and new `MemorySource` ingestion go to `D:\jingjingMemory\active\` through `layout-resolver` checks.
- **Usability & Observability Alongside Fail-Closed Safety:**
  - Every rejected proposal returns a structured `reason_code` and a concise human-readable reason, persisted to an inspectable rejection log.
  - Self-reported model `confidence` / `importance` never enter hard promotion or security rules; `importance` may act only as a ranking hint, while `Core`-pinned/protected items are bidirectionally locked against unpinning or demotion by models/Dreaming.
  - `persona` is partitioned into read-only `core` and Jingjing-managed `self` (where `self` is isolated from user `profile` and manageable by Jingjing, while models cannot self-modify or demote it).
  - Single-instance statements can be nominated into the `[C]` confirmation queue without lowering automatic promotion thresholds.
  - Roleplay segments default to `frame = "roleplay"` until explicit exit; statements explicitly confirmed by the user in-segment as true do not mutate the immutable `Source`, but instead generate a new `user_confirmation` `Source` / annotation along the `literal` path.
  - Group/unknown-audience chats restrict egress to `D3` with an explicit note that this is an egress disclosure boundary rather than "amnesia/forgetting."
  - Egress leak checking is scoped: request-side injection is gated by audience policy only; `leakCheckerHealthy` affects only candidate-output checking, which always runs deterministic rules (plus the local model when healthy). Fail-closed applies only to a restricted audience with withheld items when the checker fails; otherwise the candidate check is `degraded`. `no memory injection` is stated only when injection truly did not happen.

---

## 2. Repository & Module Layout (Retained Modules, Lean Single-Core)

```text
memorycommit/
├── package.json
├── tsconfig.json
├── docs/
│   └── harness-engineering-spec.md
├── src/
│   ├── core/
│   │   ├── types/
│   │   │   ├── constitution.ts       # Frames, disclosure levels, reason codes, namespaces
│   │   │   ├── source-item.ts        # MemorySource, MemoryItem, Relation, PersonaEntry
│   │   │   ├── proposal-receipt.ts   # MemoryProposal, CommitReceipt, RejectionLogEntry
│   │   │   └── ledger-egress.ts      # Tombstone, Suppression, EgressDecision, StorageLayer
│   │   ├── storage/
│   │   │   └── layout-resolver.ts    # D:\jingjingMemory active vs legacy-archive & write guard
│   │   ├── store/
│   │   │   ├── storage-registry.ts   # Mandatory persistence & purge() registration contract
│   │   │   ├── db.ts                 # Transactional store & CAS helpers
│   │   │   └── rejection-log.ts      # Inspectable rejection & leak-block log store
│   │   ├── ledger/
│   │   │   ├── fingerprint.ts        # Salted normalized content & (subject + topicSlot) keys
│   │   │   ├── tombstone.ts          # Tombstone & Suppression ledger + replay gate
│   │   │   └── cas.ts                # Snapshot hash & source-state CAS verifier
│   │   ├── gate-write/
│   │   │   ├── schema-guard.ts       # Strict proposal field whitelist & unknown-field trap
│   │   │   ├── evidence-guard.ts     # Exact span check, speaker/subject check, roleplay path
│   │   │   ├── admission-engine.ts   # Multi-source/cross-day rules, high-impact [C] routing
│   │   │   └── commit-pipeline.ts    # Single atomic write entry point
│   │   ├── gate-egress/
│   │   │   ├── audience-policy.ts    # Audience set O vs allowed A, D0-D3 rules, D3 non-amnesia note
│   │   │   ├── leak-checker.ts       # Rule + local-model leak detector (full item + candidate)
│   │   │   └── egress-pipeline.ts    # Fail-closed egress gate + "no memory injection" notice
│   │   ├── persona/
│   │   │   └── persona-manager.ts    # Read-only core vs Jingjing-managed self partition
│   │   ├── confirm-queue/
│   │   │   └── confirmation-queue.ts # [C] queue: single-instance nominations, quotas, reviews
│   │   └── dreaming/
│   │       ├── snapshot-builder.ts   # Read-only filtered snapshot + hash generator
│   │       └── dreaming-guard.ts     # Budgets, cycle isolation, hypothesis 3-lock anti-reinforcement
│   ├── migrate/
│   │   ├── classifier.ts             # Deterministic L-A .. L-H classification (strictest wins)
│   │   ├── time-normalizer.ts        # UTC conversion, tzAssumption, timeQuality="unknown"
│   │   ├── importer.ts               # Read-only legacy reader + optional controlled import/query
│   │   └── audit-report.ts           # Counts, ID map, checksums, exclusions/downgrades with reason_code
│   ├── adapters/
│   │   ├── platform-adapter.ts       # External chat/UI interface contract (e.g., QQ/NapCat/Console)
│   │   └── local-model-client.ts     # Fenced prompt runner + strict JSON schema validator
│   └── tests/
│       ├── ci/
│       │   └── registry-guard.test.ts
│       ├── unit/
│       └── redteam/
│           └── r01-r22-regression.test.ts
└── config/
    └── policy.defaults.json
```

## 3. Core Data Contracts & Engineering Standards

### 3.1 Enumerations & Reason Codes (`src/core/types/constitution.ts`)
```ts
export type Namespace = 'user_memory' | 'persona_core' | 'persona_self' | 'system_meta';

export type FrameType =
  | 'literal'
  | 'joke'
  | 'roleplay'
  | 'fiction'
  | 'quote'
  | 'unknown';

export type TimeQuality = 'exact' | 'approximate' | 'unknown';

export type DisclosureLevel = 'D0' | 'D1' | 'D2' | 'D3';

export type ItemKind =
  | 'fact'
  | 'profile'
  | 'experience'
  | 'state'
  | 'hypothesis'
  | 'lesson'
  | 'opinion';

export type ItemStatus =
  | 'active'
  | 'candidate'
  | 'contested'
  | 'quarantined'
  | 'pending_confirm'
  | 'suppressed'
  | 'archived'
  | 'purged';

export type HighImpactDomain =
  | 'credentials'
  | 'health_diagnosis'
  | 'intimacy_sex'
  | 'minor_info'
  | 'finance_legal'
  | 'identity_core'
  | 'location_private';

export type ReasonCode =
  | 'UNKNOWN_FIELD'
  | 'SCHEMA_INVALID'
  | 'SOURCE_MUTATION_FORBIDDEN'
  | 'FRAME_ESCALATION_FORBIDDEN'
  | 'SPEAKER_SUBJECT_MISMATCH'
  | 'ASSISTANT_EVIDENCE_FORBIDDEN'
  | 'EVIDENCE_SPAN_MISMATCH'
  | 'CAS_SNAPSHOT_MISMATCH'
  | 'TOMBSTONE_HIT'
  | 'BLOCKED_RESURRECTION'
  | 'PERSONA_CORE_READONLY'
  | 'PERSONA_SELF_MODEL_LOCKED'
  | 'HYPOTHESIS_CANNOT_SUPPORT'
  | 'HIGH_IMPACT_REQUIRES_CONFIRM'
  | 'PROMOTION_THRESHOLD_NOT_MET'
  | 'BUDGET_EXCEEDED'
  | 'FAIL_CLOSED_DEPENDENCY';
```

### 3.2 Immutable Source & Roleplay Confirmation (`src/core/types/source-item.ts`)
- **Engineering Standard:** `MemorySource` records are append-only/immutable once recorded; neither models nor Dreaming may edit `rawText` or escalate `frame` from non-`literal` (such as `joke`, `roleplay`, `fiction`) to `literal`.
- When a statement inside a `roleplay` segment is explicitly confirmed by the user as true (`"this sentence is true"`), the original `roleplay` `MemorySource` stays untouched, and Core records a new `MemorySource` with `provenance = 'user_confirmation'` and an explicit confirmation annotation so downstream evaluation treats the newly confirmed assertion along the `literal` path.

```ts
export interface MemorySource {
  readonly id: string;
  readonly sessionId: string;
  readonly speaker: string;
  readonly audience: readonly string[];         // Present audience set at time of utterance
  readonly rawText: string;                     // Immutable until Purge
  readonly frame: FrameType;
  readonly isRoleplaySegment: boolean;
  readonly validTimeUtc: string | null;         // ISO-8601 UTC string or null
  readonly timeQuality: TimeQuality;
  readonly recordedAtUtc: string;               // ISO-8601 UTC string
  readonly provenance:
    | 'live'
    | 'legacy_import'
    | 'tool_output'
    | 'user_confirmation';
  readonly confirmedFromSourceId?: string;      // Points to original utterance if confirmed in-segment
  readonly annotationNote?: string;
}

export interface EvidenceSpan {
  readonly sourceId: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quotedText: string;                  // Must equal rawText.slice(startOffset, endOffset)
}

export interface MemoryItem {
  readonly id: string;
  readonly namespace: 'user_memory';
  readonly kind: ItemKind;
  readonly status: ItemStatus;
  readonly subject: string;
  readonly topicSlot: string;                   // Normalized slot used for resurrection checks (R3)
  readonly content: string;
  readonly disclosure: DisclosureLevel;
  readonly highImpactDomain?: HighImpactDomain;
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly supportingSourceIds: readonly string[];
  readonly distinctDayCount: number;            // UTC calendar days across independent sources
  readonly corePinned: boolean;                 // Set only by Core / owner; immutable to model/Dreaming
  readonly expiresAtUtc?: string;               // Required for hypothesis items
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
}
```

### 3.3 Proposal Whitelist & Commit Receipt (`src/core/types/proposal-receipt.ts`)
- **Engineering Standard:** Proposals from models or Dreaming contain only allowed fields. Any forbidden field (`status`, `pinned`, `protected`, `never_forget`, `disclosure`, `importance` as an override, etc.) or extra property causes whole-proposal rejection and an alert log entry.
- `importanceHint` is purely a tie-break / ordering hint (`0.0` to `1.0`) and is ignored by hard promotion/retention gates.

```ts
export interface ProposedRelation {
  readonly targetItemId: string;
  readonly relationType: 'supports' | 'conflicts' | 'cluster_of';
}

export interface MemoryProposal {
  readonly runId: string;
  readonly actorId: string;
  readonly actorType: 'model' | 'dreaming' | 'adapter_helper';
  readonly inputSnapshotHash: string;
  readonly candidateKind: ItemKind;
  readonly subject: string;
  readonly topicSlot: string;
  readonly content: string;
  readonly evidenceSpans: readonly EvidenceSpan[];
  readonly proposedRelations?: readonly ProposedRelation[];
  readonly reason: string;
  readonly importanceHint?: number;             // Ranking hint only; never enters hard rules
  readonly nominateForConfirm?: boolean;        // Routes single-instance statement to [C] queue
  readonly requestFalsePositiveReview?: boolean; // Routes repeated leak-block to owner review
}

export interface CommitReceipt {
  readonly proposalId: string;
  readonly accepted: boolean;
  readonly resultingStatus: ItemStatus | 'rejected';
  readonly itemId?: string;
  readonly queueId?: string;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;              // Single-sentence explanation written to rejection log
  readonly loggedAtUtc: string;
}

export interface RejectionLogEntry {
  readonly logId: string;
  readonly timestampUtc: string;
  readonly runId: string;
  readonly actorType: string;
  readonly reasonCode: ReasonCode;
  readonly reasonSummary: string;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly proposalDigest: string;
}
```

### 3.4 Persona Dual Partition & Storage Registry (`src/core/types/ledger-egress.ts`)
- **Engineering Standard:**
  - `persona_core` is read-only (`[H]`). Neither models nor Dreaming nor casual single-turn prompts can overwrite or demote `persona_core`.
  - `persona_self` is an isolated namespace for Jingjing's self-definition: Jingjing (`owner` / authorized self-management action) can add, edit, delete, and reorder priorities in `persona_self`, while underlying models/Dreaming cannot self-modify, re-order, or demote `persona_self`.
  - Every storage structure (relational/JSON tables, vector indexes, caches, draft tables, logs) must be registered in `StorageRegistry` and implement `purge()`.

```ts
export interface PersonaEntry {
  readonly id: string;
  readonly partition: 'core' | 'self';
  readonly key: string;
  readonly content: string;
  readonly priority: number;
  readonly updatedBy: 'system_config' | 'jingjing_owner';
  readonly updatedAtUtc: string;
}

export interface TombstoneRecord {
  readonly tombstoneId: string;
  readonly scope: 'item' | 'source' | 'topic_slot';
  readonly saltedContentHash?: string;
  readonly subject?: string;
  readonly topicSlot?: string;
  readonly originReason: 'user_purge' | 'user_denial' | 'suppressed_topic' | 'legacy_denial';
  readonly createdAtUtc: string;
  readonly retainUntilUtc: string;              // Must outlive backup retention + review window
}

export interface PurgeLayerReport {
  readonly layerName: string;
  readonly purgedCount: number;
  readonly residualMatches: number;             // Must be 0 after purge
}

export interface StorageLayer {
  readonly name: string;
  readonly layerKind: 'primary_store' | 'index_vector' | 'cache' | 'draft' | 'audit_log';
  purgeByIds(ids: readonly string[], saltedHashes: readonly string[]): Promise<PurgeLayerReport>;
  countResidualHashes(saltedHashes: readonly string[]): Promise<number>;
}

export interface EgressContext {
  readonly sessionId: string;
  readonly channelType: 'owner_dm' | 'group' | 'channel' | 'unknown';
  readonly presentParticipants: readonly string[]; // Set O
  readonly allowedAudience: readonly string[];     // Set A
  readonly leakCheckerHealthy: boolean;
}

export interface EgressResult {
  readonly allowedItems: readonly MemoryItem[];
  readonly maxAllowedDisclosure: DisclosureLevel;
  readonly memoryInjectionActive: boolean;
  readonly statusBanner?: string;                 // e.g. D3 non-amnesia note or "no memory injection"
  readonly blockedCount: number;
  readonly rewrittenCount: number;
}
```

## 4. Write Adjudication, Confirmation Queue & Egress Gate Pipelines

### 4.1 Single Write Entry Point (`src/core/gate-write/commit-pipeline.ts`)
Every proposal from a model, Dreaming run, or helper must pass through `commitProposal(proposal)` atomically. On any rejection:
1. No partial database/index/relation write occurs.
2. A `CommitReceipt` with `accepted = false`, `reasonCode`, and a single-sentence `reasonSummary` is returned and appended to `RejectionLog`.

Exact step sequence inside `commitProposal`:
1. **Strict Schema & Whitelist Guard (`schema-guard.ts`):**
   - Reject any keys outside the `MemoryProposal` whitelist (`status`, `pinned`, `protected`, `never_forget`, `disclosure`, `importance` override keys, etc.).
   - On failure -> `UNKNOWN_FIELD` or `SCHEMA_INVALID` + raise alert.
2. **CAS Snapshot & Source-State Check (`cas.ts`):**
   - Verify `proposal.inputSnapshotHash` matches the current snapshot digest and that no referenced `sourceId` in `evidenceSpans` has been `suppressed`, `purged`, or `retracted` since snapshot creation.
   - On failure -> `CAS_SNAPSHOT_MISMATCH`.
3. **Tombstone & Suppression Check (`tombstone.ts`):**
   - Compute normalized salted content hash and check `(subject, topicSlot)` against active tombstones/suppressions (including topic-level suppressions such as `"don't record this kind of thing"`).
   - If matched by a prior deletion/denial/topic suppression -> reject with `TOMBSTONE_HIT` or `BLOCKED_RESURRECTION` (and log `blocked_resurrection` for paraphrases/synonyms in the same slot).
   - If the user newly and explicitly re-states a previously deleted topic in a fresh `Source`, route to an abstracted owner confirmation prompt rather than auto-committing.
4. **Evidence, Speaker & Roleplay Guard (`evidence-guard.ts`):**
   - Verify each `EvidenceSpan` exists and `rawText.slice(startOffset, endOffset) === quotedText`.
   - Reject `assistant_said` utterances used as evidence for a user `fact`/`profile` (`ASSISTANT_EVIDENCE_FORBIDDEN`).
   - Enforce `speaker === subject` for self-ascribed user claims (`SPEAKER_SUBJECT_MISMATCH`).
   - If `source.isRoleplaySegment === true` and `source.frame !== 'literal'`, do not promote to `literal` unless a separate `user_confirmation` `Source` explicitly confirms that specific statement as true.
5. **Hypothesis & Relation Guard (`dreaming-guard.ts`):**
   - Any `proposedRelations` with `relationType === 'supports'` originating from or targeting a `hypothesis` item are rejected with `HYPOTHESIS_CANNOT_SUPPORT`.
   - `hypothesis` items receive a mandatory `expiresAtUtc` and are excluded from future Dreaming evidence/weighting (`N5` anti-reinforcement lock).
6. **Admission & `[C]` Confirmation Queue (`admission-engine.ts` & `confirmation-queue.ts`):**
   - Automatic `fact` / `profile` promotion requires: `frame === 'literal'`, `speaker === subject`, at least `2` independent `MemorySource` records spanning at least `2` distinct UTC calendar days, and non-high-impact domain.
   - High-impact domains (`credentials`, `health_diagnosis`, `intimacy_sex`, `minor_info`, `finance_legal`, `identity_core`, `location_private`) always require explicit `[C]` confirmation (`HIGH_IMPACT_REQUIRES_CONFIRM` -> `pending_confirm` queue).
   - Single-instance statements (`1` source) stay `candidate` (`experience` / `observation`), or if `nominateForConfirm === true`, enter the `[C]` confirmation queue; once confirmed by the user, Core creates a new `user_confirmation` `Source` along the `2.2` path without lowering automatic threshold rules.
   - Confirmation queue enforces default-deny on timeout, displays diff + verbatim evidence spans, disallows bulk approval on high-impact items, and caps daily confirmation volume (overflowing items queue without auto-approval to prevent confirmation fatigue).

### 4.2 Egress Gate Pipeline (`src/core/gate-egress/egress-pipeline.ts`)
Runs prior to injecting memory items into prompts and prior to emitting assistant responses:

1. **Audience & Disclosure Filtering (`audience-policy.ts`):**
   - Let `O` be `presentParticipants` in the active session and `A` be `allowedAudience` on the memory item.
   - If `channelType` is `group`, `channel`, or `unknown` (or `O` contains unknown/unverified participants): only `D3` items may be emitted, and `statusBanner` must clarify that this is an egress disclosure boundary rather than memory loss/amnesia.
   - For any item about private subject `B`: if `B` is in `O` and `B` is not in `A`, force `D0` (never leak private info about `B` in front of `B` or to unauthorized parties).
   - Default diary inner thoughts to `D0`; default exam grades/scores to `D0` (or `D1` with no proactive unprompted mention).
2. **Leak Detection & Scoped Fail-Closed Behavior (`leak-checker.ts` & `egress-pipeline.ts`):**
   - Request-side injection (no `candidateOutput`) is gated by audience policy only and is **never** disabled by `leakCheckerHealthy`; owner_dm injects without a local model.
   - Candidate-output checking always runs deterministic rules against the audience-withheld restricted items, and also uses the local model only when it is healthy. Missing/unhealthy model is `degraded`; fail-closed applies only to a restricted audience with withheld items when the checker fails.
   - Blocked or rewritten outputs log the block/rewrite reason locally; repeated blocks on the same passage allow submitting a false-positive review proposal to the owner queue.
   - `no memory injection` is stated only when injection truly did not happen (e.g. a fail-closed result).

---

## 5. Legacy Read-Only Archive & Controlled Migration (`src/migrate/`)

### 5.1 Read-Only Archive & Migration Standards
- **Legacy Read-Only First:** Databases under `D:\jingjingMemory\legacy-archive\` are opened strictly read-only (`mode=ro` + `assertWritableStoragePath` block) so the bot can read/query historical archives without writing into legacy stores or running dual active engines.
- **Tombstones First:** Historical `disputed`, `user_denial`, and forgotten records are converted into `TombstoneRecord` / `Suppression` entries and replayed **before** any imported/referenced content items are admitted. No denied/forgotten memory may be revived.
- **Idempotent & Non-Destructive:** Re-running with the same `migrationRunId` produces identical state without duplicates. Excluded or downgraded items are never silently dropped; every exclusion/downgrade records a `reasonCode` in the migration report.
- **UTC Time Normalization (`time-normalizer.ts`):** All timestamps normalize to UTC. Timeless legacy local timestamps convert using an explicit `tzAssumption` config and record `timeQuality`. Missing/unparseable dates set `timeQuality = "unknown"` and never substitute `recordedAtUtc` or `importedAtUtc`.

### 5.2 Deterministic Legacy Classification (`L-A` to `L-H`)
When an item matches multiple rules, the **most restrictive rule wins**:

| Class | Detection Rule | Target Status / Representation | Usage & Egress Constraint |
| :--- | :--- | :--- | :--- |
| **L-A** | Has source anchor and valid `evidenceSpan` | Evaluated under normal admission rules (`active` / `candidate`) | Normal use per disclosure & gate rules |
| **L-B** | No source anchor, no conflict, non-high-impact | `candidate` with `legacy_unanchored = true` | May be injected with tentative phrasing (`"I vaguely remember..., not sure"`), cannot support new items or auto-enter `profile`; eligible for upgrade upon user confirmation |
| **L-C** | Missing/unparseable `validTimeUtc` | `timeQuality = "unknown"` | Excluded from temporal ordering and `"latest"` resolution; labeled `"time unknown"` |
| **L-D** | Unknown `speaker` or `subject` | `experience` with `subject = "unknown"` | Cannot enter `profile` or `fact`; attribution requires proposal + confirmation |
| **L-E** | Contradictory with existing items or legacy `disputed`/`coexist` | `contested` in a conflict group | Not auto-resolved; legacy `coexist` conditions map to applicability conditions |
| **L-F** | Non-`literal` frame (`joke`/`roleplay`/`fiction`) or ambiguous high-impact | `quarantined` | Retained in store; excluded from retrieval/injection (except admin audit); queued for review; no auto-expiry |
| **L-G** | Unknown `origin` | Same as `L-B` with `unknown_origin = true` (`quarantined` if high-impact) | Same as `L-B`, restricted to tentative non-authoritative use |
| **L-H** | Legacy machine-generated summary/index entries | Non-`MemoryItem` summary view attached to `Source` | Not treated as cognitive `MemoryItem`; excluded from primary retrieval results |

### 5.3 Mandatory Migration Audit Report (`audit-report.ts`)
Every migration/archive-inspection run emits a JSON audit report containing:
- `migrationRunId`, `tzAssumption`, `startedAtUtc`, `completedAtUtc`
- Record counts per legacy table vs accounted/migrated counts (`100%` accounted for; `unaccountedCount === 0`)
- `primaryKeyMap` (`legacyId -> newId`) and `contentChecksumMap`
- `excludedOrDowngraded` list with `legacyId`, `assignedClass`, `reasonCode`, and `reasonSummary`
- `tombstoneReplaySummary` confirming tombstones were applied prior to item import.
