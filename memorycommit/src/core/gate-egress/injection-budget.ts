import type { EgressPipelineResult } from './egress-pipeline.js';
import { renderPromptMemoryBlock } from './egress-pipeline.js';

export const DEFAULT_INJECT_SLOTS = 4;
export const DEFAULT_INJECT_MAX_CHARS = 420;
export const DEFAULT_INJECT_COOLDOWN_MINUTES = 25;
export const DEFAULT_INJECT_ITEM_CHARS = 80;

export interface InjectionBudgetOptions {
  readonly slots: number;
  readonly maxChars: number;
  readonly cooldownMinutes: number;
  readonly maxItemChars: number;
}

export interface InjectionBudgetStats {
  readonly slots: number;
  readonly maxChars: number;
  readonly cooldownMinutes: number;
  readonly eligible: number;
  readonly selected: number;
  readonly skippedCooldown: number;
  readonly skippedSlots: number;
  readonly skippedBudget: number;
  readonly chars: number;
}

export interface InjectionBudgetOutcome {
  readonly result: EgressPipelineResult;
  readonly selectedIds: string[];
  readonly stats: InjectionBudgetStats;
}

function zeroStats(options: InjectionBudgetOptions, eligible = 0): InjectionBudgetStats {
  return { ...options, eligible, selected: 0, skippedCooldown: 0, skippedSlots: 0, skippedBudget: 0, chars: 0 };
}

/**
 * Port of the old render_brief budget: at most slots lines, at most maxChars
 * prompt characters, and an item just surfaced is silenced for the cooldown.
 * Old cooldown was in-memory (~25 min); here recency is persisted in state so a
 * bridge restart does not immediately re-inject the same memory.
 */
export function budgetInjectionResult(
  result: EgressPipelineResult,
  injectionRecency: Readonly<Record<string, string>>,
  nowUtc: string,
  rawOptions: Partial<InjectionBudgetOptions> = {},
  speakerLabels: Readonly<Record<string, string>> = {},
): InjectionBudgetOutcome {
  const options: InjectionBudgetOptions = {
    slots: Math.max(1, Math.trunc(rawOptions.slots ?? DEFAULT_INJECT_SLOTS)),
    maxChars: Math.max(1, Math.trunc(rawOptions.maxChars ?? DEFAULT_INJECT_MAX_CHARS)),
    cooldownMinutes: Math.max(0, rawOptions.cooldownMinutes ?? DEFAULT_INJECT_COOLDOWN_MINUTES),
    maxItemChars: Math.max(1, Math.trunc(rawOptions.maxItemChars ?? DEFAULT_INJECT_ITEM_CHARS)),
  };
  if (!result.memoryInjectionActive || result.allowedItems.length === 0) {
    return { result, selectedIds: [], stats: zeroStats(options) };
  }
  const nowMs = Date.parse(nowUtc);
  const cooldownMs = options.cooldownMinutes * 60_000;
  let skippedCooldown = 0;
  const eligible = result.allowedItems.filter((item) => {
    const last = injectionRecency[item.id];
    if (last !== undefined && Number.isFinite(nowMs)) {
      const lastMs = Date.parse(last);
      if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
        skippedCooldown += 1;
        return false;
      }
    }
    return true;
  });
  const slotPool = eligible.slice(0, options.slots);
  const skippedSlots = eligible.length - slotPool.length;
  const picked: typeof slotPool = [];
  let skippedBudget = 0;
  for (const item of slotPool) {
    const trialResult = { ...result, allowedItems: [...picked, item] };
    const block = renderPromptMemoryBlock(trialResult, options.maxItemChars, speakerLabels);
    if (block.length <= options.maxChars) {
      picked.push(item);
      continue;
    }
      if (picked.length === 0) {
        const flat = item.content.replace(/\s+/g, ' ').trim();
        const unconfirmed = item.status === 'candidate' ? ' [unconfirmed]' : '';
        const speaker = speakerLabels[item.id] ?? '未记录';
        const prefixLength = `- [${item.disclosure}]${unconfirmed} [说话人: ${speaker}] `.length;
        const available = options.maxChars - prefixLength - 1;
      if (available >= 1) {
        const shortened = { ...item, content: flat.slice(0, available) + '…' };
        const shortBlock = renderPromptMemoryBlock({ ...result, allowedItems: [shortened] }, options.maxItemChars, speakerLabels);
        if (shortBlock.length <= options.maxChars) picked.push(shortened);
      }
    }
    skippedBudget = slotPool.length - picked.length;
    break;
  }
  const finalResult: EgressPipelineResult = { ...result, allowedItems: picked };
  const block = picked.length > 0 ? renderPromptMemoryBlock(finalResult, options.maxItemChars, speakerLabels) : '';
  return {
    result: finalResult,
    selectedIds: picked.map((item) => item.id),
    stats: {
      ...options,
      eligible: eligible.length,
      selected: picked.length,
      skippedCooldown,
      skippedSlots,
      skippedBudget,
      chars: block.length,
    },
  };
}
