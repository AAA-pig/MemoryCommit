import { sha256Hex } from './ledger/fingerprint.js';
import type { CoreState } from './store/db.js';
import { migrateCoreState } from './store/schema-migrations.js';

export const BACKUP_FORMAT = 'memorycommit-core-backup';
export const BACKUP_VERSION = 1;

export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

export interface ParsedBackup {
  readonly state: CoreState;
  readonly exportedAtUtc: string;
  readonly counts: Readonly<Record<string, number>>;
}

function countsOf(state: CoreState): Record<string, number> {
  return {
    sources: Object.keys(state.sources).length,
    items: Object.keys(state.items).length,
    tombstones: state.tombstones.length,
    confirmations: state.confirmationQueue.length,
  };
}

/** JSONL: header line, one state payload line, eof line carrying sha256. */
export function serializeBackup(state: CoreState, exportedAtUtc: string): string {
  const stateLine = JSON.stringify({ type: 'state', data: state });
  const header = JSON.stringify({
    type: 'header',
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAtUtc,
    counts: countsOf(state),
  });
  const eof = JSON.stringify({ type: 'eof', sha256: sha256Hex(stateLine) });
  return `${header}\n${stateLine}\n${eof}\n`;
}

export function parseBackup(text: string): ParsedBackup {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length < 3) throw new BackupFormatError('backup must contain header, state and eof lines');
  let header: Record<string, unknown>;
  let stateLine: string;
  let eof: Record<string, unknown>;
  try {
    header = JSON.parse(lines[0] as string) as Record<string, unknown>;
    stateLine = lines[1] as string;
    eof = JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>;
  } catch {
    throw new BackupFormatError('backup contains invalid JSON');
  }
  if (header.type !== 'header' || header.format !== BACKUP_FORMAT || header.version !== BACKUP_VERSION) {
    throw new BackupFormatError('unsupported backup header/format/version');
  }
  if (eof.type !== 'eof' || typeof eof.sha256 !== 'string' || eof.sha256 !== sha256Hex(stateLine)) {
    throw new BackupFormatError('backup checksum does not match the state line');
  }
  let envelope: { type?: unknown; data?: unknown };
  try {
    envelope = JSON.parse(stateLine) as { type?: unknown; data?: unknown };
  } catch {
    throw new BackupFormatError('backup state line is not valid JSON');
  }
  if (envelope.type !== 'state' || typeof envelope.data !== 'object' || envelope.data === null) {
    throw new BackupFormatError('backup state envelope is invalid');
  }
  const state = envelope.data as Partial<CoreState>;
  const schemaVersion: unknown = state.schemaVersion;
  if ((schemaVersion !== 1 && schemaVersion !== 2) || typeof state.salt !== 'string' || typeof state.sources !== 'object' || state.sources === null || typeof state.items !== 'object' || state.items === null) {
    throw new BackupFormatError('backup state is missing required core fields');
  }
  return {
    state: migrateCoreState(envelope.data),
    exportedAtUtc: String(header.exportedAtUtc ?? ''),
    counts: (header.counts ?? {}) as Record<string, number>,
  };
}
