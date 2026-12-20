import type { EgressContext, EgressResult, LeakBlockLogEntry, LeakFinding } from '../types/ledger-egress.js';
import type { MemoryItem, MemorySource } from '../types/source-item.js';
import { normalizeForFingerprint, sha256Hex } from '../ledger/fingerprint.js';
import {
  applyAudiencePolicy,
  isRestrictedAudience,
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
    safeResponse: '我现在不方便回答这个问题。',
    checkerFailed: true,
    ...(findings !== undefined ? { leakFindings: findings } : {}),
    ...(entry !== undefined ? { leakLogEntry: entry, passageKey: entry.passageKey } : {}),
  };
}

/**
 * Egress gate. Request-side injection is gated only by audience policy. A
 * candidate-output check runs deterministic leak rules against items the
 * current audience must NOT receive; an absent model is a degraded mode, and
 * fail-closed is reserved for restricted audiences with withheld items.
 */
export async function runEgressPipeline(
  input: EgressPipelineInput,
  deps: EgressPipelineDeps,
): Promise<EgressPipelineResult> {
  const audience = applyAudiencePolicy(input.items, input.context);
  const withheldItemIds = audience.decisions.filter((d) => !d.allowed).map((d) => d.itemId);
  const allowedBase = {
    allowedItems: audience.allowedItems,
    maxAllowedDisclosure: audience.maxAllowedDisclosure,
    memoryInjectionActive: true,
    ...(audience.statusBanner !== undefined ? { statusBanner: audience.statusBanner } : {}),
    blockedCount: audience.blockedCount,
    rewrittenCount: 0,
    withheldItemIds,
  };

  if (input.candidateOutput === undefined) {
    return { ...allowedBase, candidateAllowed: true };
  }

  const withheldSet = new Set(withheldItemIds);
  const withheldItems = input.items.filter((item) => withheldSet.has(item.id));
  const restricted: readonly RestrictedItemText[] = input.restrictedItems ??
    withheldItems.map((item) => ({ itemId: item.id, content: item.content }));

  if (restricted.length === 0) {
    // Nothing withheld for this audience: there is no memory egress to check.
    return { ...allowedBase, candidateAllowed: true };
  }

  const leak: LeakCheckResult = await deps.leakChecker.check(restricted, input.candidateOutput);
  const now = deps.nowUtc();
  const candidateDigest = sha256Hex(input.candidateOutput);
  const passageKey = passageKeyFor(input.candidateOutput);

  if (leak.checkerFailed && isRestrictedAudience(input.context)) {
    const first = leak.findings[0];
    return {
      ...failClosed(input.items, deps, input, leak.findings, {
        rule: first?.rule ?? 'dependency_failure',
        reason: first?.detail ?? 'Leak checker failed for restricted audience with withheld items; fail-closed.',
      }),
      withheldItemIds,
      degraded: true,
    };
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
      ...allowedBase,
      blockedCount: audience.blockedCount + 1,
      candidateAllowed: false,
      candidateBlocked: true,
      safeResponse: '这个我就不展开了。',
      leakFindings: leak.findings,
      leakLogEntry: entry,
      passageKey,
      ...(leak.degraded === true ? { degraded: true } : {}),
    };
  }

  return {
    ...allowedBase,
    candidateAllowed: true,
    passageKey,
    ...(leak.degraded === true ? { degraded: true } : {}),
  };
}

export function buildSpeakerLabels(
  items: readonly MemoryItem[],
  sources: Readonly<Record<string, MemorySource>>,
): Readonly<Record<string, string>> {
  const labels: Record<string, string> = {};
  for (const item of items) {
    const ids = [
      ...(item.evidenceSpans ?? []).map((span) => span.sourceId),
      ...(item.supportingSourceIds ?? []),
    ];
    const found: string[] = [];
    for (const sourceId of [...new Set(ids)]) {
      const source = sources[sourceId];
      if (source === undefined) continue;
      const speaker = source.speaker.replace(/[\r\n\t\[\]]+/g, ' ').trim().slice(0, 64);
      const name = (source.speakerName ?? '').replace(/\s+/g, ' ').trim().slice(0, 64).replaceAll('[', '［').replaceAll(']', '］');
      const label = speaker === 'assistant'
        ? '助手（自己）'
        : speaker !== '' && speaker !== 'unknown' && speaker !== 'user'
          ? (name !== '' ? `${name} (id=${speaker})` : `id=${speaker}`)
          : '未记录';
      if (!found.includes(label)) found.push(label);
    }
    labels[item.id] = found.length > 0 ? found.join(' / ') : '未记录';
  }
  return labels;
}

export function renderPromptMemoryBlock(
  result: EgressPipelineResult,
  maxItemChars = 80,
  speakerLabels: Readonly<Record<string, string>> = {},
): string {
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
      const unconfirmed = item.status === 'candidate' ? ' [unconfirmed]' : '';
      const speaker = speakerLabels[item.id] ?? '未记录';
      return `- [${item.disclosure}]${unconfirmed} [说话人: ${speaker}] ${clipped}`;
    })
    .join('\n');
}
