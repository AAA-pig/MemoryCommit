import type { TransactionalStore } from '../store/db.js';
import type { MemoryItem, MemorySource } from '../types/source-item.js';
import type { MemoryRelationship, RelationshipTraversalNode, RelationshipType } from '../types/relationship.js';
import type { ConversationSessionState } from '../types/conversation.js';
import type { CommitReceipt, RejectionLogEntry } from '../types/proposal-receipt.js';
import { relationshipsForItem, traverseRelationships } from '../relationship-graph.js';

export interface MemoryItemRepository {
  list(): readonly MemoryItem[];
  get(itemId: string): MemoryItem | undefined;
}

export interface SourceRepository {
  get(sourceId: string): MemorySource | undefined;
  listBySession(sessionId: string): readonly MemorySource[];
}

export interface RelationshipRepository {
  list(itemId?: string): readonly MemoryRelationship[];
  traverse(itemId: string, options?: { maxHops?: number; limit?: number; types?: readonly RelationshipType[] }): readonly RelationshipTraversalNode[];
}

export interface ConversationSessionRepository {
  get(sessionId: string): ConversationSessionState | undefined;
  list(): readonly ConversationSessionState[];
}

export interface ProposalRepository {
  receiptByDigest(digest: string): CommitReceipt | undefined;
  recentReceipts(limit?: number): readonly CommitReceipt[];
  rejections(limit?: number): readonly RejectionLogEntry[];
}

/** Read-side seam over the one Active Memory document. Writes stay in Core transactions. */
export interface ActiveMemoryRepositories {
  readonly items: MemoryItemRepository;
  readonly sources: SourceRepository;
  readonly relationships: RelationshipRepository;
  readonly sessions: ConversationSessionRepository;
  readonly proposals: ProposalRepository;
}

export function createActiveMemoryRepositories(store: TransactionalStore): ActiveMemoryRepositories {
  const items: MemoryItemRepository = {
    list: () => Object.values(store.read().items),
    get: (itemId) => store.read().items[itemId],
  };
  const sources: SourceRepository = {
    get: (sourceId) => store.read().sources[sourceId],
    listBySession: (sessionId) =>
      Object.values(store.read().sources).filter((source) => source.sessionId === sessionId),
  };
  const relationships: RelationshipRepository = {
    list: (itemId) => {
      const all = Object.values(store.read().relationships);
      return itemId === undefined ? all : relationshipsForItem(all, itemId);
    },
    traverse: (itemId, options) =>
      traverseRelationships(Object.values(store.read().relationships), itemId, options),
  };
  const sessions: ConversationSessionRepository = {
    get: (sessionId) => store.read().conversationSessions[sessionId],
    list: () => Object.values(store.read().conversationSessions),
  };
  const proposals: ProposalRepository = {
    receiptByDigest: (digest) => store.read().receiptsByDigest[digest],
    recentReceipts: (limit = 20) =>
      Object.values(store.read().receiptsByDigest)
        .sort((a, b) => b.loggedAtUtc.localeCompare(a.loggedAtUtc))
        .slice(0, Math.max(1, Math.min(200, Math.trunc(limit)))),
    rejections: (limit = 20) =>
      [...store.read().rejections]
        .sort((a, b) => b.timestampUtc.localeCompare(a.timestampUtc))
        .slice(0, Math.max(1, Math.min(200, Math.trunc(limit)))),
  };
  return { items, sources, relationships, sessions, proposals };
}
