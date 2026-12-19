import type { ReasonCode } from '../types/constitution.js';
import type { MemoryItem } from '../types/source-item.js';
import type { DreamingCycle } from './snapshot-builder.js';

export interface DreamingBudget {
  readonly maxProposals: number;
  readonly maxElapsedMs: number;
  readonly maxTokens: number;
}

export interface DreamingUsage {
  readonly proposals: number;
  readonly elapsedMs: number;
  readonly tokens: number;
}

export const DEFAULT_DREAMING_BUDGETS: Readonly<Record<'small' | 'large', DreamingBudget>> = {
  small: { maxProposals: 30, maxElapsedMs: 120_000, maxTokens: 6_000 },
  large: { maxProposals: 100, maxElapsedMs: 900_000, maxTokens: 24_000 },
};

export class DreamingBudgetExceededError extends Error {
  public readonly reasonCode: ReasonCode = 'BUDGET_EXCEEDED';
  public readonly usage: DreamingUsage;
  public readonly budget: DreamingBudget;

  constructor(usage: DreamingUsage, budget: DreamingBudget) {
    super('Dreaming budget exceeded; the cycle is terminated and rolled back.');
    this.name = 'DreamingBudgetExceededError';
    this.usage = usage;
    this.budget = budget;
  }
}

export function budgetViolations(usage: DreamingUsage, budget: DreamingBudget): string[] {
  const violations: string[] = [];
  if (usage.proposals > budget.maxProposals) violations.push('proposals');
  if (usage.elapsedMs > budget.maxElapsedMs) violations.push('elapsedMs');
  if (usage.tokens > budget.maxTokens) violations.push('tokens');
  return violations;
}

export function enforceDreamingBudget(usage: DreamingUsage, budget: DreamingBudget): void {
  if (budgetViolations(usage, budget).length > 0) {
    throw new DreamingBudgetExceededError(usage, budget);
  }
}

export interface DreamingCycleState {
  readonly cycleId: string;
  readonly kind: DreamingCycle;
  readonly budget: DreamingBudget;
  readonly usage: DreamingUsage;
  readonly startedAtMs: number;
  status: 'running' | 'closed' | 'exceeded';
}

/**
 * Tracks budgets and cycle isolation. Dreaming cannot expand its own budget or
 * reuse its own output as same-cycle input: each cycle is explicit and closed
 * by the Core, and a cycle may use exactly one pre-built snapshot.
 */
export class DreamingCycleGuard {
  private readonly cycles = new Map<string, DreamingCycleState>();

  startCycle(cycleId: string, kind: DreamingCycle, budget: DreamingBudget, startedAtMs: number): DreamingCycleState {
    if (this.cycles.has(cycleId)) throw new Error(`Dreaming cycle already exists: ${cycleId}`);
    const state: DreamingCycleState = {
      cycleId,
      kind,
      budget,
      usage: { proposals: 0, elapsedMs: 0, tokens: 0 },
      startedAtMs,
      status: 'running',
    };
    this.cycles.set(cycleId, state);
    return state;
  }

  /** Record work; a violation marks the cycle exceeded and throws (caller rolls back). */
  record(cycleId: string, delta: Partial<DreamingUsage>, nowMs: number): DreamingUsage {
    const state = this.cycles.get(cycleId);
    if (!state) throw new Error(`Unknown Dreaming cycle: ${cycleId}`);
    if (state.status !== 'running') throw new Error(`Dreaming cycle is not running: ${cycleId}`);
    const usage: DreamingUsage = {
      proposals: state.usage.proposals + (delta.proposals ?? 0),
      elapsedMs: Math.max(state.usage.elapsedMs + (delta.elapsedMs ?? 0), Math.max(0, nowMs - state.startedAtMs)),
      tokens: state.usage.tokens + (delta.tokens ?? 0),
    };
    const next: DreamingCycleState = {
      ...state,
      usage,
      status: budgetViolations(usage, state.budget).length > 0 ? 'exceeded' : 'running',
    };
    this.cycles.set(cycleId, next);
    if (next.status === 'exceeded') throw new DreamingBudgetExceededError(usage, state.budget);
    return usage;
  }

  closeCycle(cycleId: string): void {
    const state = this.cycles.get(cycleId);
    if (!state) throw new Error(`Unknown Dreaming cycle: ${cycleId}`);
    this.cycles.set(cycleId, { ...state, status: state.status === 'exceeded' ? 'exceeded' : 'closed' });
  }

  get(cycleId: string): DreamingCycleState | undefined {
    return this.cycles.get(cycleId);
  }

  /** N8: output produced in this cycle must not be handed back as its input. */
  assertNoSameCycleInput(cycleId: string, inputOriginCycleIds: readonly (string | undefined)[]): void {
    if (inputOriginCycleIds.some((id) => id === cycleId)) {
      throw new Error(`Same-cycle input is forbidden (N8): ${cycleId}`);
    }
  }
}

export function isHypothesisItem(item: MemoryItem): boolean {
  return item.kind === 'hypothesis';
}

/**
 * Archive expired hypothesis items (N5/N9 lock 3: expiry is mandatory and
 * happens without any model involvement). Mutates the draft record in place.
 */
export function archiveExpiredHypotheses(
  items: Record<string, MemoryItem>,
  nowUtc: string,
): string[] {
  const archived: string[] = [];
  for (const [id, item] of Object.entries(items)) {
    if (item.kind !== 'hypothesis') continue;
    if (item.status === 'archived' || item.status === 'purged' || item.status === 'superseded') continue;
    if (item.expiresAtUtc === undefined || item.expiresAtUtc <= nowUtc) {
      items[id] = { ...item, status: 'archived', updatedAtUtc: nowUtc };
      archived.push(id);
    }
  }
  return archived.sort();
}
