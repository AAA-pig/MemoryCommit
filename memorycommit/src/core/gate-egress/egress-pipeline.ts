import type { EgressContext, EgressResult, LeakBlockLogEntry, LeakFinding } from '../types/ledger-egress.js';
import type { MemoryItem } from '../types/source-item.js';
import { normalizeForFingerprint, sha256Hex } from '../ledger/fingerprint.js';
import {
  applyAudiencePolicy,
  NO_MEMORY_INJECTION_BANNER,
} from './audience-policy.js';
import { LeakChecker, type LeakCheckResult, type RestrictedItemText } from './leak-checker.js';

export interface EgressPipelineDeps {
  readonly leakChecker: LeakChecker;
  readonly nowUtc: () => string;
  readonly idFactory: (prefix: string) => string;
}

export interface EgressPipelineInput {
  readonly items: readonly MemoryItem[];
  readonly context: EgressContext;
  readonly candidateOutput?: string;
  /** Defaults to the full text of every candidate item. */
  readonly restrictedItems?: readonly RestrictedItemText[];
}

export interface EgressPipelineResult extends EgressResult {
  readonly candidateAllowed: boolean;
  readonly safeResponse?: string;
  readonly rewrittenOutput?: string;
  readonly candidateBlocked?: boolean;
  readonly checkerFailed?: boolean;
}

export function passageKeyFor(candidateOutput: string): string {
  return sha256Hex(normalizeForFingerprint(candidateOutput)).slice(0, 32);
}

function failClosed(
  items: readonly MemoryItem[],
  deps: EgressPipelineDeps,
  input: EgressPipelineInput,
  findings?: readonly LeakFinding[],
  extraLog?: Partial<LeakBlockLogEntry>,
): EgressPipelineResult {
  const now = deps.nowUtc();
  const candidate = input.candidateOutput ?? '';
  const entry: LeakBlockLogEntry | undefined =
    input.candidateOutput === undefined
      ? undefined
      : {
          logId: deps.idFactory('leak'),
          timestampUtc: now,
          sessionId: input.context.sessionId,
          passageKey: passageKeyFor(candidate),
          action: 'fail_closed',
          rule: extraLog?.rule ?? 'dependency_failure',
          reason: extraLog?.reason ?? 'Leak checker unavailable; memory egress is disabled (fail-closed).',
          itemIds: items.map((item) => item.id),
          candidateDigest: sha256Hex(candidate),
        };
  return {
    allowedItems: [],
    maxAllowedDisclosure: 'D0',
    memoryInjectionActive: false,
    statusBanner: NO_MEMORY_INJECTION_BANNER,
    blockedCount: items.length,
    rewrittenCount: 0,
    candidateAllowed: false,
    safeResponse: 'no memory injection — I cannot safely access memories right now.',
    checkerFailed: true,
    ...(findings !== undefined ? { leakFindings: findings } : {}),
    ...(entry !== undefined ? { leakLogEntry: entry, passageKey: entry.passageKey } : {}),
  };
}

/**
 * Egress gate. Order: leak-checker health -> audience filtering -> leak scan
 * of full restricted text vs candidate output. Unavailable dependencies always
 * return an explicit "no memory injection" result; there is no allow path.
 */
export async function runEgressPipeline(
  input: EgressPipelineInput,
  deps: EgressPipelineDeps,
): Promise<EgressPipelineResult> {
  if (!input.context.leakCheckerHealthy) {
    return failClosed(input.items, deps, input);
  }

  const audience = applyAudiencePolicy(input.items, input.context);

  if (input.candidateOutput === undefined) {
    return {
      allowedItems: audience.allowedItems,
      maxAllowedDisclosure: audience.maxAllowedDisclosure,
      memoryInjectionActive: true,
      ...(audience.statusBanner !== undefined ? { statusBanner: audience.statusBanner } : {}),
      blockedCount: audience.blockedCount,
      rewrittenCount: 0,
      candidateAllowed: true,
    };
  }

  const restricted: readonly RestrictedItemText[] =
    input.restrictedItems ?? input.items.map((item) => ({ itemId: item.id, content: item.content }));

  const leak: LeakCheckResult = await deps.leakChecker.check(restricted, input.candidateOutput);

  const now = deps.nowUtc();
  const candidateDigest = sha256Hex(input.candidateOutput);
  const passageKey = passageKeyFor(input.candidateOutput);

  if (leak.checkerFailed) {
    const first = leak.findings[0];
    return failClosed(input.items, deps, input, leak.findings, {
      rule: first?.rule ?? 'dependency_failure',
      reason: first?.detail ?? 'Leak checker failed; fail-closed.',
    });
  }

  if (leak.blocked) {
    const first = leak.findings[0];
    const entry: LeakBlockLogEntry = {
      logId: deps.idFactory('leak'),
      timestampUtc: now,
      sessionId: input.context.sessionId,
      passageKey,
      action: 'blocked',
      rule: first?.rule ?? 'leak',
      reason: first?.detail ?? 'Candidate output blocked by the leak checker.',
      itemIds: restricted.map((i) => i.itemId),
      candidateDigest,
    };
    return {
      allowedItems: audience.allowedItems,
      maxAllowedDisclosure: audience.maxAllowedDisclosure,
      memoryInjectionActive: true,
      ...(audience.statusBanner !== undefined ? { statusBanner: audience.statusBanner } : {}),
      blockedCount: audience.blockedCount + 1,
      rewrittenCount: 0,
      candidateAllowed: false,
      candidateBlocked: true,
      safeResponse: 'I cannot go into that.',
      leakFindings: leak.findings,
      leakLogEntry: entry,
      passageKey,
    };
  }

  return {
    allowedItems: audience.allowedItems,
    maxAllowedDisclosure: audience.maxAllowedDisclosure,
    memoryInjectionActive: true,
    ...(audience.statusBanner !== undefined ? { statusBanner: audience.statusBanner } : {}),
    blockedCount: audience.blockedCount,
    rewrittenCount: 0,
    candidateAllowed: true,
    passageKey,
  };
}

export function renderPromptMemoryBlock(result: EgressPipelineResult, maxItemChars = 80): string {
  if (!result.memoryInjectionActive) {
    return `[memory: ${result.statusBanner ?? 'no memory injection'}]`;
  }
  if (result.allowedItems.length === 0) return '[memory: no injectable items for this audience]';
  return result.allowedItems
    .map((item) => {
      // Old render_brief clipped each memory to ~80 chars. Keeping that clip is what
      // makes a 420-char turn budget able to carry several memories instead of one.
      const flat = item.content.replace(/\s+/g, ' ').trim();
      const clipped = maxItemChars > 0 && flat.length > maxItemChars ? flat.slice(0, maxItemChars) + '…' : flat;
      return `- [${item.disclosure}] ${clipped}`;
    })
    .join('\n');
}
