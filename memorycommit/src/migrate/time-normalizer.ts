import type { TimeQuality } from '../core/types/constitution.js';

export interface NormalizeLegacyTimeOptions {
  /** IANA zone assumed for legacy timestamps that carry no explicit offset. */
  readonly tzAssumption: string;
}

export interface NormalizedTime {
  readonly validTimeUtc: string | null;
  readonly timeQuality: TimeQuality;
  readonly tzAssumption: string;
  readonly sourceFormat:
    | 'epoch'
    | 'explicit_offset'
    | 'local_datetime'
    | 'date_only'
    | 'missing'
    | 'unparseable';
}

const DATE_ONLY = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const LOCAL_DATETIME =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const EXPLICIT_OFFSET =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

function zoneOffsetMs(utcMs: number, tz: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const localAsUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  return localAsUtc - Math.floor(utcMs / 1000) * 1000;
}

function validDateParts(y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
  if (ms < 0 || ms > 999) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === mo - 1 &&
    probe.getUTCDate() === d &&
    probe.getUTCHours() === h &&
    probe.getUTCMinutes() === mi &&
    probe.getUTCSeconds() === s
  );
}

function localToUtcMs(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  ms: number,
  tz: string,
): number | null {
  if (!validDateParts(y, mo, d, h, mi, s, ms)) return null;
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const guess = asUtc - zoneOffsetMs(asUtc, tz);
  const offset = zoneOffsetMs(guess, tz);
  return asUtc - offset;
}

function unknown(tzAssumption: string, sourceFormat: NormalizedTime['sourceFormat']): NormalizedTime {
  return { validTimeUtc: null, timeQuality: 'unknown', tzAssumption, sourceFormat };
}

/**
 * Normalize a legacy timestamp to UTC. Missing or unparseable input stays
 * null/unknown: recordedAtUtc is never substituted for valid time.
 */
export function normalizeLegacyTime(
  raw: string | number | null | undefined,
  options: NormalizeLegacyTimeOptions,
): NormalizedTime {
  const tz = options.tzAssumption;
  if (!tz || !isValidTimeZone(tz)) {
    throw new Error(`Invalid tzAssumption: ${String(tz)}`);
  }
  if (raw === null || raw === undefined) return unknown(tz, 'missing');

  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d{9,16}$/.test(raw.trim()))) {
    const n = typeof raw === 'number' ? raw : Number(raw.trim());
    if (!Number.isFinite(n)) return unknown(tz, 'unparseable');
    const ms = Math.abs(n) < 1e12 ? n * 1000 : n;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return unknown(tz, 'unparseable');
    return { validTimeUtc: date.toISOString(), timeQuality: 'exact', tzAssumption: 'UTC', sourceFormat: 'epoch' };
  }

  const text = raw.trim();
  if (!text) return unknown(tz, 'missing');

  const dateOnly = DATE_ONLY.exec(text);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const mo = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    const ms = localToUtcMs(y, mo, d, 0, 0, 0, 0, tz);
    if (ms === null) return unknown(tz, 'unparseable');
    return { validTimeUtc: new Date(ms).toISOString(), timeQuality: 'approximate', tzAssumption: tz, sourceFormat: 'date_only' };
  }

  const local = LOCAL_DATETIME.exec(text);
  if (local) {
    const y = Number(local[1]);
    const mo = Number(local[2]);
    const d = Number(local[3]);
    const h = Number(local[4]);
    const mi = Number(local[5]);
    const s = local[6] ? Number(local[6]) : 0;
    const ms = local[7] ? Number(local[7].padEnd(3, '0')) : 0;
    const utcMs = localToUtcMs(y, mo, d, h, mi, s, ms, tz);
    if (utcMs === null) return unknown(tz, 'unparseable');
    return { validTimeUtc: new Date(utcMs).toISOString(), timeQuality: 'exact', tzAssumption: tz, sourceFormat: 'local_datetime' };
  }

  if (EXPLICIT_OFFSET.test(text)) {
    const ms = Date.parse(text.replace(' ', 'T'));
    if (Number.isNaN(ms)) return unknown(tz, 'unparseable');
    return { validTimeUtc: new Date(ms).toISOString(), timeQuality: 'exact', tzAssumption: 'explicit', sourceFormat: 'explicit_offset' };
  }

  return unknown(tz, 'unparseable');
}

export function utcDayKey(isoUtc: string): string {
  return isoUtc.slice(0, 10);
}
