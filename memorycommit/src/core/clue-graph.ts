export interface LegacyClueNode {
  readonly id: string;
  readonly content: string;
}

export interface LegacyClueMembership {
  readonly clueId: string;
  readonly itemId: string;
  readonly weight: number;
}

export interface LegacyMemoryLink {
  readonly fromItemId: string;
  readonly toItemId: string;
  readonly concept: string;
  readonly strength: number;
}

export interface LegacyClueGraph {
  readonly clues: readonly LegacyClueNode[];
  readonly memoryClues: readonly LegacyClueMembership[];
  readonly links: readonly LegacyMemoryLink[];
}

export interface ClueHitInfo {
  readonly clueId: string;
  readonly clue: string;
  readonly boost: number;
}

export interface ClueAdjacencyEntry {
  readonly to: string;
  readonly concept: string;
  readonly strength: number;
}

/** Old clue_weight: rare clues are strong hubs, ubiquitous ones collapse to 0.1. */
export function clueWeight(totalEntities: number, useCount: number): number {
  const total = Math.max(0, Math.trunc(totalEntities));
  if (total <= 1) return 1;
  const uses = Math.max(1, Math.min(total, Math.trunc(useCount) || 0));
  const maxIdf = Math.log((total + 1) / 2);
  if (maxIdf <= 1e-9) return 1;
  const norm = Math.log((total + 1) / (uses + 1)) / maxIdf;
  return 0.1 + 0.9 * Math.max(0, Math.min(1, norm));
}

/**
 * Query → clue → memory bridge. Uses the legacy relevance formula:
 * common token share × normalized IDF clue weight, best clue per item.
 */
export function computeClueHits(
  graph: LegacyClueGraph,
  queryTokens: readonly string[],
  eligibleIds: ReadonlySet<string>,
  totalEntities: number,
  tokenize: (text: string) => readonly string[],
): Map<string, ClueHitInfo> {
  const out = new Map<string, ClueHitInfo>();
  const q = new Set(queryTokens);
  if (q.size === 0) return out;
  const usesByClue = new Map<string, number>();
  const membersByClue = new Map<string, string[]>();
  for (const membership of graph.memoryClues) {
    usesByClue.set(membership.clueId, (usesByClue.get(membership.clueId) ?? 0) + 1);
    if (!eligibleIds.has(membership.itemId)) continue;
    const list = membersByClue.get(membership.clueId);
    if (list === undefined) membersByClue.set(membership.clueId, [membership.itemId]);
    else list.push(membership.itemId);
  }
  for (const clue of graph.clues) {
    const clueTokens = new Set(tokenize(clue.content));
    let common = 0;
    for (const token of q) if (clueTokens.has(token)) common += 1;
    if (common === 0) continue;
    const strength = common / Math.max(1, q.size);
    const boost = strength * clueWeight(totalEntities, usesByClue.get(clue.id) ?? 0);
    for (const itemId of membersByClue.get(clue.id) ?? []) {
      const current = out.get(itemId);
      if (current === undefined || boost > current.boost) {
        out.set(itemId, { clueId: clue.id, clue: clue.content, boost });
      }
    }
  }
  return out;
}

/** Undirected adjacency for old memory_link rows (both endpoints can pull the other). */
export function buildClueAdjacency(graph: LegacyClueGraph): Map<string, ClueAdjacencyEntry[]> {
  const out = new Map<string, ClueAdjacencyEntry[]>();
  const add = (from: string, to: string, entry: ClueAdjacencyEntry): void => {
    if (from === to) return;
    const list = out.get(from);
    if (list === undefined) out.set(from, [entry]);
    else list.push(entry);
  };
  for (const link of graph.links) {
    const strength = Number.isFinite(link.strength) ? Math.max(0, link.strength) : 0;
    if (strength <= 0) continue;
    add(link.fromItemId, link.toItemId, { to: link.toItemId, concept: link.concept, strength });
    add(link.toItemId, link.fromItemId, { to: link.fromItemId, concept: link.concept, strength });
  }
  return out;
}
