import { createHash } from 'node:crypto';
import type { SourceState } from '../types/constitution.js';

/**
 * Deterministic JSON (sorted keys, undefined omitted) so hashes never depend on
 * property insertion order.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return JSON.stringify(value);
  if (t === 'string') return JSON.stringify(value);
  if (t === 'undefined') return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return 'null';
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computeSnapshotDigest(payload: unknown): string {
  return sha256Text(canonicalJson(payload));
}

export function computeSourceStateDigest(
  states: Readonly<Record<string, SourceState>>,
): string {
  const entries = Object.entries(states).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Text(canonicalJson(entries));
}

export class CasSnapshotMismatchError extends Error {
  constructor(message = 'Snapshot hash no longer matches the current state.') {
    super(message);
    this.name = 'CasSnapshotMismatchError';
  }
}

export function assertSnapshotCas(expectedHash: string, actualHash: string): void {
  if (expectedHash !== actualHash) {
    throw new CasSnapshotMismatchError();
  }
}

export function verifySnapshotCas(expectedHash: string, actualHash: string): boolean {
  return expectedHash === actualHash;
}
