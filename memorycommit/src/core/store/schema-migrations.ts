import type { CoreState } from './db.js';
import { createEmptySupervisorLedger, type SupervisorLedgerState } from '../supervisor/supervisor-ledger.js';

export const CURRENT_CORE_SCHEMA_VERSION = 2 as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Safe additive migration for the single Active Memory document. Schema v2
 * adds persistent relationships and per-session runtime state. Existing data
 * is never rewritten in place here: the caller replaces the document only
 * through its normal atomic transaction.
 */
export function migrateCoreState(raw: unknown): CoreState {
  if (!isRecord(raw)) throw new Error('Core state must be an object.');
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    throw new Error(`Unsupported core state schemaVersion: ${String(raw.schemaVersion)}`);
  }
  const version = raw.schemaVersion;
  const migrated = {
    ...raw,
    schemaVersion: CURRENT_CORE_SCHEMA_VERSION,
    relationships: isRecord(raw.relationships) ? raw.relationships : {},
    conversationSessions: isRecord(raw.conversationSessions) ? raw.conversationSessions : {},
    archiveCursors: isRecord(raw.archiveCursors) ? raw.archiveCursors : {},
    deletionRequests: isRecord(raw.deletionRequests) ? raw.deletionRequests : {},
    modelRoutingAuditLog: Array.isArray(raw.modelRoutingAuditLog) ? raw.modelRoutingAuditLog : [],
    followUpPlans: isRecord(raw.followUpPlans) ? raw.followUpPlans : {},
    supervisorLedger: isRecord(raw.supervisorLedger) ? raw.supervisorLedger as unknown as SupervisorLedgerState : createEmptySupervisorLedger(),
    evolutionRequests: isRecord(raw.evolutionRequests) ? raw.evolutionRequests : {},
    followUpState: isRecord(raw.followUpState)
      ? {
          enabled: raw.followUpState.enabled !== false,
          ...(typeof raw.followUpState.lastDeliveredAtUtc === 'string' ? { lastDeliveredAtUtc: raw.followUpState.lastDeliveredAtUtc } : {}),
          deliveredByUtcDay: isRecord(raw.followUpState.deliveredByUtcDay) ? raw.followUpState.deliveredByUtcDay : {},
        }
      : { enabled: true, deliveredByUtcDay: {} },
  } as unknown as CoreState;
  if (version === 1) {
    return migrated;
  }
  return migrated;
}
