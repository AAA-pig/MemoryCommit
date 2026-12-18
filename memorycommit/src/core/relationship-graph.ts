import type { MemoryRelationship, RelationshipTraversalNode, RelationshipType } from './types/relationship.js';

export interface RelationshipTraversalOptions {
  readonly maxHops?: number;
  readonly limit?: number;
  readonly types?: readonly RelationshipType[];
}

export function relationshipsForItem(
  relationships: Iterable<MemoryRelationship>,
  itemId: string,
): MemoryRelationship[] {
  return [...relationships].filter((rel) => rel.fromItemId === itemId || rel.toItemId === itemId);
}

/**
 * Bounded BFS over persistent Active Memory relationships. A relation is
 * traversed in either direction; the node records the direction from the
 * node we arrived at. Cycles are visited once and never expand forever.
 */
export function traverseRelationships(
  relationships: Iterable<MemoryRelationship>,
  startItemId: string,
  options: RelationshipTraversalOptions = {},
): RelationshipTraversalNode[] {
  const maxHops = Math.max(0, Math.min(5, Math.trunc(options.maxHops ?? 1)));
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  const types = options.types === undefined ? undefined : new Set(options.types);
  if (maxHops === 0) return [];
  const all = [...relationships];
  const visited = new Set<string>([startItemId]);
  const result: RelationshipTraversalNode[] = [];
  let frontier: string[] = [startItemId];
  for (let depth = 1; depth <= maxHops && frontier.length > 0 && result.length < limit; depth += 1) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const rel of all) {
        if (types !== undefined && !types.has(rel.type)) continue;
        let neighbor: string | undefined;
        let direction: RelationshipTraversalNode['direction'] | undefined;
        if (rel.fromItemId === current) { neighbor = rel.toItemId; direction = 'outgoing'; }
        else if (rel.toItemId === current) { neighbor = rel.fromItemId; direction = 'incoming'; }
        if (neighbor === undefined || direction === undefined || visited.has(neighbor)) continue;
        visited.add(neighbor);
        next.push(neighbor);
        result.push({ itemId: neighbor, depth, viaRelationshipId: rel.id, relationType: rel.type, direction });
        if (result.length >= limit) break;
      }
      if (result.length >= limit) break;
    }
    frontier = next;
  }
  return result;
}
