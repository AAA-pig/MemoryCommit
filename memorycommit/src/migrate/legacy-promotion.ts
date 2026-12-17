import type { CoreState } from '../core/store/db.js';

/** Candidate items whose every supporting source is legacy_import (vacuously true if none). */
export function selectLegacyImportCandidateIds(
  state: Pick<CoreState, 'items' | 'sources'>,
): string[] {
  return Object.values(state.items)
    .filter((item) => {
      if (item.status !== 'candidate') return false;
      return item.supportingSourceIds.every(
        (sourceId) => state.sources[sourceId]?.provenance === 'legacy_import',
      );
    })
    .map((item) => item.id);
}
