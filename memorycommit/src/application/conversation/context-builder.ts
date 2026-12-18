import type { ConversationMessage } from '../../core/types/conversation.js';

export type ContextSectionKind =
  | 'system_instructions'
  | 'persona'
  | 'session_summary'
  | 'recent_window'
  | 'active_memory'
  | 'current_user_message';

export interface ContextSection {
  readonly kind: ContextSectionKind;
  readonly content: string;
}

export interface ContextAssemblyInput {
  readonly systemInstructions: string;
  readonly persona?: string;
  readonly sessionSummary?: string;
  readonly window: readonly ConversationMessage[];
  readonly activeMemoryBlock?: string;
  readonly currentUserMessage: string;
}

export interface AssembledConversationContext {
  readonly sections: readonly ContextSection[];
  readonly windowMessages: readonly ConversationMessage[];
  readonly currentUserMessage: string;
}

function transcript(messages: readonly ConversationMessage[]): string {
  return messages.map((message) => `[${message.role}] ${message.content}`).join('\n');
}

/**
 * Context is assembled from independent sources in a fixed order. Nothing is
 * flattened into one undifferentiated prompt blob, and Legacy History has no
 * parameter or automatic path into this function.
 */
export function assembleConversationContext(input: ContextAssemblyInput): AssembledConversationContext {
  const sections: ContextSection[] = [];
  const push = (kind: ContextSectionKind, content: string): void => {
    if (content.trim().length > 0) sections.push({ kind, content });
  };
  push('system_instructions', input.systemInstructions);
  push('persona', input.persona ?? '');
  push('session_summary', input.sessionSummary ?? '');
  push('recent_window', transcript(input.window));
  push('active_memory', input.activeMemoryBlock ?? '');
  push('current_user_message', input.currentUserMessage);
  return {
    sections,
    windowMessages: input.window,
    currentUserMessage: input.currentUserMessage,
  };
}
