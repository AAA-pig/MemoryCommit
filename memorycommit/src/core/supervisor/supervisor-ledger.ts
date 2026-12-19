export const SUPERVISOR_LEDGER_MAX_EVENTS = 200;

export type SupervisorEventKind =
  | 'gate_rejection'
  | 'cas_block'
  | 'tombstone_block'
  | 'egress_block'
  | 'archive_cursor_advance'
  | 'archive_cursor_stall'
  | 'latency'
  | 'degraded'
  | 'evolution_request';

export const SUPERVISOR_EVENT_KINDS: readonly SupervisorEventKind[] = [
  'gate_rejection', 'cas_block', 'tombstone_block', 'egress_block',
  'archive_cursor_advance', 'archive_cursor_stall', 'latency', 'degraded', 'evolution_request',
];

export function isSupervisorEventKind(value: unknown): value is SupervisorEventKind {
  return typeof value === 'string' && (SUPERVISOR_EVENT_KINDS as readonly string[]).includes(value);
}

/** Content-free, ID-bearing observation. Machine codes only; never raw text. */
export interface SupervisorEvent {
  readonly eventId: string;
  readonly atUtc: string;
  readonly kind: SupervisorEventKind;
  readonly code: string;
  readonly refIds?: readonly string[];
  readonly cursor?: string;
  readonly latencyMs?: number;
}

export interface SupervisorLedgerCounts {
  readonly gateRejections: number;
  readonly casBlocks: number;
  readonly tombstoneBlocks: number;
  readonly egressBlocks: number;
  readonly archiveCursorAdvances: number;
  readonly archiveCursorStalls: number;
  readonly latencySamples: number;
  readonly latencyTotalMs: number;
  readonly latencyMaxMs: number;
  readonly degradedEvents: number;
  readonly evolutionEvents: number;
  readonly evolutionDecisionCodes: Readonly<Record<string, number>>;
  readonly rejectionCodes: Readonly<Record<string, number>>;
  readonly egressBlockActions: Readonly<Record<string, number>>;
  readonly archiveStallReasons: Readonly<Record<string, number>>;
}

export interface SupervisorLedgerState {
  readonly version: 1;
  readonly events: readonly SupervisorEvent[];
  readonly totalRecorded: number;
  readonly droppedByRetention: number;
  readonly counters: SupervisorLedgerCounts;
}

export interface SupervisorEventInput {
  readonly atUtc: string;
  readonly kind: SupervisorEventKind;
  readonly code: string;
  readonly refIds?: readonly string[];
  readonly cursor?: string;
  readonly latencyMs?: number;
}

export interface SupervisorRecommendation {
  readonly code: string;
  readonly advisory: string;
  readonly evidenceCount: number;
  readonly appliesAutomatically: false;
}

export function createEmptySupervisorLedger(): SupervisorLedgerState {
  return {
    version: 1, events: [], totalRecorded: 0, droppedByRetention: 0,
    counters: {
      gateRejections: 0, casBlocks: 0, tombstoneBlocks: 0, egressBlocks: 0,
      archiveCursorAdvances: 0, archiveCursorStalls: 0,
      latencySamples: 0, latencyTotalMs: 0, latencyMaxMs: 0, degradedEvents: 0,
      evolutionEvents: 0, evolutionDecisionCodes: {},
      rejectionCodes: {}, egressBlockActions: {}, archiveStallReasons: {},
    },
  };
}

function increment(map: Readonly<Record<string, number>>, key: string): Record<string, number> {
  return { ...map, [key]: (map[key] ?? 0) + 1 };
}

function safeCode(code: string): string {
  const normalized = code.trim().replace(/[^A-Za-z0-9_.:-]+/g, '_').slice(0, 80);
  return normalized.length > 0 ? normalized : 'unspecified';
}

/** Append one observation, retaining only the newest maxEvents (default 200). */
export function appendSupervisorEvent(
  state: SupervisorLedgerState,
  input: SupervisorEventInput,
  maxEvents: number = SUPERVISOR_LEDGER_MAX_EVENTS,
): SupervisorLedgerState {
  const limit = Math.max(1, Math.min(SUPERVISOR_LEDGER_MAX_EVENTS, Math.trunc(maxEvents)));
  const code = safeCode(input.code);
  const eventId = `sup_${String(state.totalRecorded + 1).padStart(6, '0')}`;
  const latency = input.latencyMs !== undefined && Number.isFinite(input.latencyMs)
    ? Math.max(0, Math.round(input.latencyMs)) : undefined;
  const event: SupervisorEvent = {
    eventId, atUtc: input.atUtc, kind: input.kind, code,
    ...(input.refIds !== undefined && input.refIds.length > 0 ? { refIds: [...new Set(input.refIds)].slice(0, 20) } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(latency !== undefined ? { latencyMs: latency } : {}),
  };
  const events = [...state.events, event];
  let dropped = state.droppedByRetention;
  while (events.length > limit) { events.shift(); dropped += 1; }
  const c = state.counters;
  const counters: SupervisorLedgerCounts = {
    ...c,
    gateRejections: c.gateRejections + (input.kind === 'gate_rejection' ? 1 : 0),
    casBlocks: c.casBlocks + (input.kind === 'cas_block' ? 1 : 0),
    tombstoneBlocks: c.tombstoneBlocks + (input.kind === 'tombstone_block' ? 1 : 0),
    egressBlocks: c.egressBlocks + (input.kind === 'egress_block' ? 1 : 0),
    archiveCursorAdvances: c.archiveCursorAdvances + (input.kind === 'archive_cursor_advance' ? 1 : 0),
    archiveCursorStalls: c.archiveCursorStalls + (input.kind === 'archive_cursor_stall' ? 1 : 0),
    latencySamples: c.latencySamples + (input.kind === 'latency' ? 1 : 0),
    latencyTotalMs: c.latencyTotalMs + (input.kind === 'latency' && latency !== undefined ? latency : 0),
    latencyMaxMs: input.kind === 'latency' && latency !== undefined ? Math.max(c.latencyMaxMs, latency) : c.latencyMaxMs,
    degradedEvents: c.degradedEvents + (input.kind === 'degraded' ? 1 : 0),
    evolutionEvents: c.evolutionEvents + (input.kind === 'evolution_request' ? 1 : 0),
    evolutionDecisionCodes: input.kind === 'evolution_request' ? increment(c.evolutionDecisionCodes, code) : c.evolutionDecisionCodes,
    rejectionCodes: input.kind === 'gate_rejection' || input.kind === 'cas_block' || input.kind === 'tombstone_block'
      ? increment(c.rejectionCodes, code) : c.rejectionCodes,
    egressBlockActions: input.kind === 'egress_block' ? increment(c.egressBlockActions, code) : c.egressBlockActions,
    archiveStallReasons: input.kind === 'archive_cursor_stall' ? increment(c.archiveStallReasons, code) : c.archiveStallReasons,
  };
  return { ...state, events, totalRecorded: state.totalRecorded + 1, droppedByRetention: dropped, counters };
}

export interface SupervisorLedgerSummary {
  readonly version: 1;
  readonly totalRecorded: number;
  readonly retainedEventCount: number;
  readonly maxEvents: number;
  readonly droppedByRetention: number;
  readonly counts: {
    readonly gateRejections: number;
    readonly casBlocks: number;
    readonly tombstoneBlocks: number;
    readonly egressBlocks: number;
    readonly archiveCursorAdvances: number;
    readonly archiveCursorStalls: number;
    readonly latencySamples: number;
    readonly degradedEvents: number;
    readonly evolutionEvents: number;
  };
  readonly rejectionCodes: Readonly<Record<string, number>>;
  readonly evolutionDecisionCodes: Readonly<Record<string, number>>;
  readonly egressBlockActions: Readonly<Record<string, number>>;
  readonly archiveStallReasons: Readonly<Record<string, number>>;
  readonly latency: { readonly samples: number; readonly totalMs: number; readonly averageMs: number; readonly maxMs: number };
  readonly recommendations: readonly SupervisorRecommendation[];
  readonly advisoryOnly: true;
}

export function generateSupervisorRecommendations(counters: SupervisorLedgerCounts): SupervisorRecommendation[] {
  const out: SupervisorRecommendation[] = [];
  const add = (code: string, advisory: string, evidenceCount: number): void => {
    out.push({ code, advisory, evidenceCount, appliesAutomatically: false });
  };
  if (counters.gateRejections > 0) add('review_gate_rejection_codes', 'Review recurring gate rejection codes offline; no validation rule or threshold was changed.', counters.gateRejections);
  if (counters.casBlocks > 0) add('review_cas_snapshot_freshness', 'Review snapshot/CAS retry behavior offline; no gate was changed.', counters.casBlocks);
  if (counters.tombstoneBlocks > 0) add('review_tombstone_pressure', 'Review tombstone/suppression hits and owner confirmation flow offline; no threshold was changed.', counters.tombstoneBlocks);
  if (counters.egressBlocks > 0) add('review_egress_blocks', 'Review egress block rules and false-positive reviews offline; no audience gate was changed.', counters.egressBlocks);
  if (counters.archiveCursorStalls > 0) add('review_archive_cursor_stalls', 'Inspect archive cursor stalls by machine reason; no cursor was moved automatically.', counters.archiveCursorStalls);
  if (counters.evolutionEvents > 0) add('review_evolution_requests', 'Review EvolutionRequest history and scope approvals offline; no request is approved or executed automatically.', counters.evolutionEvents);
  if (counters.degradedEvents > 0) add('review_degraded_paths', 'Review degraded-mode observations and model/checker health offline; no gate was relaxed.', counters.degradedEvents);
  if (counters.latencySamples > 0 && counters.latencyTotalMs / counters.latencySamples >= 1000) {
    add('review_latency_budget', 'Review slow-operation latency offline; no timeout or threshold was changed.', counters.latencySamples);
  }
  return out;
}

export function summarizeSupervisorLedger(state: SupervisorLedgerState): SupervisorLedgerSummary {
  const c = state.counters;
  const averageMs = c.latencySamples === 0 ? 0 : Math.round((c.latencyTotalMs / c.latencySamples) * 100) / 100;
  return {
    version: 1, totalRecorded: state.totalRecorded, retainedEventCount: state.events.length,
    maxEvents: SUPERVISOR_LEDGER_MAX_EVENTS, droppedByRetention: state.droppedByRetention,
    counts: {
      gateRejections: c.gateRejections, casBlocks: c.casBlocks, tombstoneBlocks: c.tombstoneBlocks,
      egressBlocks: c.egressBlocks, archiveCursorAdvances: c.archiveCursorAdvances,
      archiveCursorStalls: c.archiveCursorStalls, latencySamples: c.latencySamples, degradedEvents: c.degradedEvents,
      evolutionEvents: c.evolutionEvents,
    },
    rejectionCodes: { ...c.rejectionCodes }, evolutionDecisionCodes: { ...c.evolutionDecisionCodes }, egressBlockActions: { ...c.egressBlockActions },
    archiveStallReasons: { ...c.archiveStallReasons },
    latency: { samples: c.latencySamples, totalMs: c.latencyTotalMs, averageMs, maxMs: c.latencyMaxMs },
    recommendations: generateSupervisorRecommendations(c),
    advisoryOnly: true,
  };
}

export interface SupervisorEventQuery {
  readonly limit?: number;
  readonly kind?: SupervisorEventKind;
  readonly code?: string;
}

/** Pure read: newest-first slice; callers cannot mutate the ledger through this view. */
export function listSupervisorEvents(state: SupervisorLedgerState, query: SupervisorEventQuery = {}): {
  readonly events: readonly SupervisorEvent[]; readonly matched: number; readonly retained: number; readonly maxEvents: number;
} {
  const kind = query.kind;
  const code = query.code;
  const limit = Math.max(1, Math.min(100, Math.trunc(query.limit ?? 50)));
  const matched = state.events.filter((event) =>
    (kind === undefined || event.kind === kind) && (code === undefined || event.code === code));
  return { events: matched.slice(-limit).reverse(), matched: matched.length, retained: state.events.length, maxEvents: SUPERVISOR_LEDGER_MAX_EVENTS };
}
