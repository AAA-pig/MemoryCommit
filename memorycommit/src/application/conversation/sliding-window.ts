import type { ConversationMessage } from '../../core/types/conversation.js';

export interface SlidingWindowOptions {
  readonly tokenBudget: number;
  /** Tokens already occupied by system instructions / persona outside the window. */
  readonly reservedTokens?: number;
}

export interface SlidingWindowResult {
  readonly messages: readonly ConversationMessage[];
  readonly droppedCount: number;
  readonly usedTokens: number;
  readonly budgetTokens: number;
  readonly truncated: boolean;
  readonly overBudget: boolean;
}

export function estimateConversationTokens(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

export function estimateMessageTokens(message: ConversationMessage): number {
  return estimateConversationTokens(message.content) + 4;
}

function groupTurns(messages: readonly ConversationMessage[]): ConversationMessage[][] {
  const groups: ConversationMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'user' || groups.length === 0) groups.push([message]);
    else groups[groups.length - 1]?.push(message);
  }
  return groups;
}

/**
 * Token-budgeted sliding window. It keeps system messages as fixed prefix,
 * then adds complete newest-first turn groups until the next whole group
 * would not fit. The newest group is always kept whole (current user turn).
 */
export function buildSlidingWindow(
  messages: readonly ConversationMessage[],
  options: SlidingWindowOptions,
): SlidingWindowResult {
  const budgetTokens = Math.max(1, Math.trunc(Number.isFinite(options.tokenBudget) ? options.tokenBudget : 1));
  const reserved = Math.max(0, Math.trunc(options.reservedTokens ?? 0));
  const available = Math.max(0, budgetTokens - reserved);
  const fixed = messages.filter((message) => message.role === 'system');
  const dialog = messages.filter((message) => message.role !== 'system');
  const groups = groupTurns(dialog);
  const included = new Set<ConversationMessage>(fixed);
  let usedTokens = fixed.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const group = groups[i] as ConversationMessage[];
    const groupTokens = group.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    if (i !== groups.length - 1 && usedTokens + groupTokens > available) break;
    for (const message of group) included.add(message);
    usedTokens += groupTokens;
  }
  const kept = messages.filter((message) => included.has(message));
  return {
    messages: kept,
    droppedCount: messages.length - kept.length,
    usedTokens,
    budgetTokens,
    truncated: kept.length !== messages.length,
    overBudget: usedTokens > budgetTokens,
  };
}
