import type { PurgeLayerReport, StorageLayer, StorageLayerKind } from '../types/ledger-egress.js';
import { computeSaltedContentHash } from '../ledger/fingerprint.js';
import type { CoreState, TransactionalStore } from './db.js';
import { REQUIRED_STORAGE_LAYERS, StorageRegistry } from './storage-registry.js';

function residualCount(state: CoreState, hashes: readonly string[]): number {
  if (hashes.length === 0) return 0;
  const wanted = new Set(hashes);
  let count = 0;
  for (const item of Object.values(state.items)) {
    if (wanted.has(computeSaltedContentHash(item.content, state.salt))) count += 1;
  }
  for (const source of Object.values(state.sources)) {
    if (wanted.has(computeSaltedContentHash(source.rawText, state.salt))) count += 1;
  }
  for (const view of Object.values(state.legacySummaryViews)) {
    if (wanted.has(computeSaltedContentHash(view.content, state.salt))) count += 1;
  }
  for (const entry of state.rejections) {
    if (wanted.has(entry.proposalDigest)) count += 1;
  }
  for (const entry of state.leakBlockLog) {
    if (wanted.has(entry.candidateDigest)) count += 1;
  }
  for (const clue of state.legacyClueGraph?.clues ?? []) {
    if (wanted.has(computeSaltedContentHash(clue.content, state.salt))) count += 1;
  }
  for (const rel of Object.values(state.relationships)) {
    for (const span of rel.evidenceSpans) {
      if (wanted.has(computeSaltedContentHash(span.quotedText, state.salt))) count += 1;
    }
  }
  for (const session of Object.values(state.conversationSessions)) {
    if (session.summary !== undefined && wanted.has(computeSaltedContentHash(session.summary.content, state.salt))) count += 1;
    if (session.lastUserText !== undefined && wanted.has(computeSaltedContentHash(session.lastUserText, state.salt))) count += 1;
  }
  return count;
}

class PrimaryStateLayer implements StorageLayer {
  readonly name = 'primary-state';
  readonly layerKind: StorageLayerKind = 'primary_store';

  constructor(private readonly store: TransactionalStore) {}

  async purgeByIds(ids: readonly string[], hashes: readonly string[]): Promise<PurgeLayerReport> {
    return this.store.transact((draft) => {
      const idSet = new Set(ids);
      const hashSet = new Set(hashes);
      let purged = 0;
      const purgedSourceSessionIds = new Set<string>();

      for (const key of Object.keys(draft.meta)) {
        if ([...idSet].some((id) => key.endsWith(':' + id))) delete draft.meta[key];
      }

      for (const [id, item] of Object.entries(draft.items)) {
        const matches =
          idSet.has(id) ||
          hashSet.has(computeSaltedContentHash(item.content, draft.salt)) ||
          item.supportingSourceIds.some((sid) => idSet.has(sid));
        if (matches) {
          delete draft.items[id];
          purged += 1;
        }
      }
      for (const [id, source] of Object.entries(draft.sources)) {
        const matches = idSet.has(id) || hashSet.has(computeSaltedContentHash(source.rawText, draft.salt));
        if (matches) {
          delete draft.sources[id];
          delete draft.sourceStates[id];
          purgedSourceSessionIds.add(source.sessionId);
          purged += 1;
        }
      }
      for (const [id, view] of Object.entries(draft.legacySummaryViews)) {
        if (
          idSet.has(view.legacyId)
          || (view.sourceId !== undefined && (idSet.has(view.sourceId) || draft.sources[view.sourceId] === undefined))
          || hashSet.has(computeSaltedContentHash(view.content, draft.salt))
        ) {
          delete draft.legacySummaryViews[id];
          purged += 1;
        }
      }
      for (const [id, item] of Object.entries(draft.items)) {
        if (item.supportingSourceIds.some((sid) => draft.sources[sid] === undefined)) {
          delete draft.items[id];
          purged += 1;
        }
      }
      for (const [rid, rel] of Object.entries(draft.relationships)) {
        const dangling = draft.items[rel.fromItemId] === undefined
          || draft.items[rel.toItemId] === undefined
          || rel.sourceIds.some((sid) => draft.sources[sid] === undefined)
          || rel.evidenceSpans.some((span) => draft.sources[span.sourceId] === undefined || idSet.has(span.sourceId) || hashSet.has(computeSaltedContentHash(span.quotedText, draft.salt)));
        if (dangling) { delete draft.relationships[rid]; purged += 1; }
      }
      for (const [sessionId, session] of Object.entries(draft.conversationSessions)) {
        const messageLinked =
          (session.lastUserSourceId !== undefined && idSet.has(session.lastUserSourceId))
          || purgedSourceSessionIds.has(session.sessionId)
          || purgedSourceSessionIds.has(sessionId);
        if (
          messageLinked
          || (session.summary !== undefined && hashSet.has(computeSaltedContentHash(session.summary.content, draft.salt)))
          || (session.lastUserText !== undefined && hashSet.has(computeSaltedContentHash(session.lastUserText, draft.salt)))
        ) {
          delete draft.conversationSessions[sessionId];
          purged += 1;
          continue;
        }
        const guard = session.pendingEgressGuard;
        if (guard !== undefined && guard.withheldItemIds.some((itemId) => idSet.has(itemId))) {
          const withheldItemIds = guard.withheldItemIds.filter((itemId) => !idSet.has(itemId));
          if (withheldItemIds.length === 0) {
            const { pendingEgressGuard: _removedGuard, ...withoutGuard } = session;
            draft.conversationSessions[sessionId] = withoutGuard;
          } else {
            draft.conversationSessions[sessionId] = {
              ...session,
              pendingEgressGuard: { ...guard, withheldItemIds },
            };
          }
        }
      }
      // Derived maintenance state must not keep ids/clue terms after purge.
      draft.accessLog = (draft.accessLog ?? []).filter((entry) => draft.items[entry.itemId] !== undefined);
      if (draft.injectionRecency !== undefined) {
        for (const key of Object.keys(draft.injectionRecency)) {
          if (draft.items[key] === undefined) delete draft.injectionRecency[key];
        }
      }
      if (draft.legacyClueGraph !== undefined) {
        const memberships = draft.legacyClueGraph.memoryClues.filter((m) => draft.items[m.itemId] !== undefined);
        const links = draft.legacyClueGraph.links.filter(
          (l) => draft.items[l.fromItemId] !== undefined && draft.items[l.toItemId] !== undefined,
        );
        const usedClues = new Set(memberships.map((m) => m.clueId));
        draft.legacyClueGraph = {
          clues: draft.legacyClueGraph.clues.filter((c) => usedClues.has(c.id)),
          memoryClues: memberships,
          links,
        };
      }
      return {
        layerName: this.name,
        purgedCount: purged,
        residualMatches: residualCount(draft, hashes),
      };
    });
  }

  async countResidualHashes(hashes: readonly string[]): Promise<number> {
    return residualCount(this.store.read(), hashes);
  }
}

class RejectionLogLayer implements StorageLayer {
  readonly name = 'rejection-log';
  readonly layerKind: StorageLayerKind = 'audit_log';

  constructor(private readonly store: TransactionalStore) {}

  async purgeByIds(ids: readonly string[], hashes: readonly string[]): Promise<PurgeLayerReport> {
    return this.store.transact((draft) => {
      const wanted = new Set(hashes);
      const before = draft.rejections.length;
      draft.rejections = draft.rejections.filter((e) => !wanted.has(e.proposalDigest) && !ids.includes(e.runId));
      return {
        layerName: this.name,
        purgedCount: before - draft.rejections.length,
        residualMatches: draft.rejections.some((e) => wanted.has(e.proposalDigest)) ? 1 : 0,
      };
    });
  }

  async countResidualHashes(hashes: readonly string[]): Promise<number> {
    const wanted = new Set(hashes);
    return this.store.read().rejections.some((e) => wanted.has(e.proposalDigest)) ? 1 : 0;
  }
}

class LeakBlockLogLayer implements StorageLayer {
  readonly name = 'leak-block-log';
  readonly layerKind: StorageLayerKind = 'audit_log';

  constructor(private readonly store: TransactionalStore) {}

  async purgeByIds(ids: readonly string[], hashes: readonly string[]): Promise<PurgeLayerReport> {
    return this.store.transact((draft) => {
      const wanted = new Set(hashes);
      const idSet = new Set(ids);
      const before = draft.leakBlockLog.length;
      draft.leakBlockLog = draft.leakBlockLog.filter(
        (e) => !wanted.has(e.candidateDigest) && !e.itemIds.some((id) => idSet.has(id)),
      );
      return {
        layerName: this.name,
        purgedCount: before - draft.leakBlockLog.length,
        residualMatches: draft.leakBlockLog.some((e) => wanted.has(e.candidateDigest)) ? 1 : 0,
      };
    });
  }

  async countResidualHashes(hashes: readonly string[]): Promise<number> {
    const wanted = new Set(hashes);
    return this.store.read().leakBlockLog.some((e) => wanted.has(e.candidateDigest)) ? 1 : 0;
  }
}

class DerivedLayer implements StorageLayer {
  readonly name: string;
  readonly layerKind: StorageLayerKind;

  constructor(
    name: string,
    layerKind: StorageLayerKind,
    private readonly store: TransactionalStore,
    private readonly purge: (draft: CoreState, ids: ReadonlySet<string>, hashes: ReadonlySet<string>) => number,
    private readonly residual?: (draft: CoreState, hashes: ReadonlySet<string>) => number,
  ) {
    this.name = name;
    this.layerKind = layerKind;
  }

  async purgeByIds(ids: readonly string[], hashes: readonly string[]): Promise<PurgeLayerReport> {
    return this.store.transact((draft) => {
      const wanted = new Set(hashes);
      const purgedCount = this.purge(draft, new Set(ids), wanted);
      return {
        layerName: this.name,
        purgedCount,
        residualMatches: this.residual ? this.residual(draft, wanted) : 0,
      };
    });
  }

  async countResidualHashes(hashes: readonly string[]): Promise<number> {
    return this.residual ? this.residual(this.store.read(), new Set(hashes)) : 0;
  }
}

export function createCoreStorageRegistry(store: TransactionalStore): StorageRegistry {
  const registry = new StorageRegistry();
  registry.register(new PrimaryStateLayer(store));
  registry.register(new RejectionLogLayer(store));
  registry.register(new LeakBlockLogLayer(store));
  registry.register(
    new DerivedLayer('dreaming-snapshots', 'draft', store, (draft, ids) => {
      let count = 0;
      for (const [runId, snapshot] of Object.entries(draft.snapshots)) {
        if (snapshot.sourceIds.some((id) => ids.has(id)) || snapshot.itemIds.some((id) => ids.has(id))) {
          delete draft.snapshots[runId];
          count += 1;
        }
      }
      return count;
    }),
  );
  registry.register(
    new DerivedLayer('confirmation-queue', 'draft', store, (draft, ids) => {
      const before = draft.confirmationQueue.length;
      draft.confirmationQueue = draft.confirmationQueue.filter(
        (entry) =>
          !(entry.itemId !== undefined && ids.has(entry.itemId)) &&
          !entry.evidenceSpans.some((span) => ids.has(span.sourceId)),
      );
      return before - draft.confirmationQueue.length;
    }, (draft, hashes) => draft.confirmationQueue.filter((entry) =>
      hashes.has(computeSaltedContentHash(entry.diff.after, draft.salt)) ||
      entry.evidenceSpans.some((span) => hashes.has(computeSaltedContentHash(span.quotedText, draft.salt))),
    ).length),
  );
  registry.register(
    new DerivedLayer('schema-alerts', 'audit_log', store, (draft, ids) => {
      const before = draft.schemaAlerts.length;
      draft.schemaAlerts = draft.schemaAlerts.filter((alert) => !ids.has(alert.proposalDigest));
      return before - draft.schemaAlerts.length;
    }),
  );
  registry.requireRegistered(REQUIRED_STORAGE_LAYERS);
  return registry;
}
