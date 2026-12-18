import type { EgressContext } from './ledger-egress.js';

/** OpenAI-chat-shaped message used by the context window contract. */
export type ConversationRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ConversationMessage {
  readonly role: ConversationRole;
  readonly content: string;
}

/** A session-scoped note. It is not a MemoryItem and never auto-admits to Active Memory. */
export interface SessionSummary {
  readonly sessionId: string;
  readonly content: string;
  readonly updatedAtUtc: string;
  readonly throughMessageId?: string;
  readonly writtenBy: 'owner' | 'runtime' | 'model';
}

export interface PendingEgressGuard {
  readonly context: EgressContext;
  readonly withheldItemIds: readonly string[];
}

/** Per-session runtime state stored in the Active Memory database, not another database. */
export interface ConversationSessionState {
  readonly sessionId: string;
  readonly updatedAtUtc: string;
  readonly summary?: SessionSummary;
  readonly lastUserSourceId?: string;
  readonly lastUserMessageId?: string;
  readonly lastUserText?: string;
  readonly pendingEgressGuard?: PendingEgressGuard;
}
