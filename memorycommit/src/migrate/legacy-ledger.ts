import type { MemorySource } from '../core/types/source-item.js';
import type { StorageLayoutConfig } from '../core/types/storage-layout.js';
import { detectHighImpactDomains } from '../core/gate-write/high-impact.js';
import { openLegacyArchiveReadOnly, type LegacyImportRow } from './importer.js';
import { normalizeLegacyTime } from './time-normalizer.js';

export interface LegacyPersonaSeed {
  readonly legacyId: string;
  readonly content: string;
  readonly priority: number;
  readonly createdAtUtc: string;
  readonly kind: 'self' | 'core';
}

export interface LegacyLedgerExtract {
  readonly records: LegacyImportRow[];
  readonly personaSelf: readonly LegacyPersonaSeed[];
  readonly personaCore: readonly LegacyPersonaSeed[];
  readonly stats: {
    readonly memoryRows: number;
    readonly anchoredMemories: number;
    readonly autoSinkMemories: number;
    readonly profileRows: number;
    readonly coreRuleRows: number;
    readonly disputedIds: readonly string[];
    readonly revokedDenials: readonly string[];
    readonly missingAnchorMessages: number;
  };
  readonly warnings: readonly string[];
}

export interface ReadLegacyLedgerOptions {
  readonly tzAssumption?: string;
  readonly layout?: StorageLayoutConfig;
}

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function num(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function tagsOf(value: unknown): string[] {
  return str(value)
    .split(/[，,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function isoOrUndefined(value: unknown, tzAssumption: string): string | undefined {
  const normalized = normalizeLegacyTime(str(value) || null, { tzAssumption });
  return normalized.validTimeUtc ?? undefined;
}

/**
 * Extract legacy jingjing-memory ledger.db rows into LegacyImportRow shape.
 * Read-only: only SELECTs run; the caller must pass the path via the ledger
 * layout resolver. Covers memories, anchored evidence, legacy profile facts,
 * self persona (core_rule), and the denied-memory tombstone seed.
 */
export function readLegacyLedger(
  dbPath: string,
  options: ReadLegacyLedgerOptions = {},
): LegacyLedgerExtract {
  const tzAssumption = options.tzAssumption ?? 'Asia/Shanghai';
  const reader = openLegacyArchiveReadOnly(dbPath, options.layout ?? undefined as never);
  try {
    const memoryRows = reader.readRows('memory', 100_000);
    const statusRows = reader.query('SELECT * FROM memory_status ORDER BY id');
    const anchorRows = reader.readRows('memory_source_anchor', 100_000);
    const profileRows = reader.readRows('profile', 100_000);
    const visibilityRows = reader.readRows('profile_visibility', 100_000);
    const coreRuleRows = reader.readRows('core_rule', 100_000);
    const denialRows = reader.readRows('user_denial', 100_000);

    const latestStatus = new Map<string, Record<string, unknown>>();
    for (const row of statusRows) latestStatus.set(str(row.memory_id), row);

    const anchorByMemory = new Map<string, Record<string, unknown>>();
    for (const row of anchorRows) anchorByMemory.set(str(row.memory_id), row);

    const currentIds = new Set(memoryRows.map((row) => str(row.id)));
    const warnings: string[] = [];
    const records: LegacyImportRow[] = [];

    const messageCache = new Map<string, Record<string, unknown>>();
    const getMessage = (seq: unknown): Record<string, unknown> | undefined => {
      const key = str(seq);
      if (messageCache.has(key)) return messageCache.get(key);
      const rows = reader.query('SELECT seq, session_id, role, content, at FROM message WHERE seq = ?', num(seq));
      const message = rows[0];
      if (message !== undefined) messageCache.set(key, message);
      return message;
    };

    let anchoredMemories = 0;
    let autoSinkMemories = 0;
    let missingAnchorMessages = 0;

    const deniedIds = new Set<string>();
    for (const [id, statusRow] of latestStatus) {
      if (str(statusRow.status) === 'disputed' && currentIds.has(id)) deniedIds.add(id);
    }

    for (const row of memoryRows) {
      const id = str(row.id);
      if (deniedIds.has(id)) continue;
      const summary = str(row.summary);
      if (!summary) {
        warnings.push(`memory ${id} has empty summary; skipped`);
        continue;
      }
      const tags = tagsOf(row.tags);
      const isAutoSink = tags.includes('type:auto_sink');
      if (isAutoSink) autoSinkMemories += 1;
      const anchor = anchorByMemory.get(id);
      const message = anchor === undefined ? undefined : getMessage(anchor.message_seq);
      if (anchor !== undefined && message === undefined) missingAnchorMessages += 1;
      const content = str(message?.content);
      const hasAnchor = message !== undefined && content.length > 0;
      if (hasAnchor) anchoredMemories += 1;

      const level = str(row.level) || 'day';
      const firstTag = tags.find((tag) => !tag.startsWith('type:')) ?? 'general';
      const highImpact = detectHighImpactDomains(summary).length > 0;
      const createdIso = isoOrUndefined(row.created_at, tzAssumption);
      const updatedIso = isoOrUndefined(row.updated_at, tzAssumption);
      const importance = num(row.importance, 0.5);

      records.push({
        legacyId: id,
        legacyTable: 'memory',
        content: summary,
        origin: 'legacy-ledger',
        speaker: hasAnchor ? (str(message?.role) === 'assistant' ? 'assistant' : 'user') : 'user',
        subject: 'user',
        frame: 'literal',
        rawValidTime: str(row.start_time) || str(row.created_at),
        hasSourceAnchor: hasAnchor,
        highImpact,
        isRoleplaySegment: false,
        candidateKind: 'experience',
        topicSlot: `legacy:${level}:${firstTag}`,
        disclosure: highImpact ? 'D0' : 'D1',
        importanceHint: importance,
        createdSeq: num(row.created_seq),
        lastAccessSeq: num(row.last_access_seq),
        accessCount: num(row.access_count),
        workingTier: num(row.grade) >= 1 ? 1 : 0,
        corePinned: importance >= 0.85,
        autoSink: isAutoSink,
        isMachineSummary: isAutoSink,
        legacyTags: tags,
        ...(createdIso !== undefined ? { createdAtUtc: createdIso } : {}),
        ...(updatedIso !== undefined ? { updatedAtUtc: updatedIso } : {}),
        ...(hasAnchor
          ? {
              sessionId: str(message?.session_id) || null,
              sourceText: content,
              evidenceSpan: {
                sourceId: `legacy-msg:${str(anchor?.message_seq)}`,
                startOffset: 0,
                endOffset: content.length,
                quotedText: content,
              },
            }
          : {}),
      });
    }

    // Denied legacy memories: latest memory_status is disputed and there is no
    // live memory row. Recover the fingerprint source text from commit history.
    const disputedIds = [...latestStatus.entries()]
      .filter(([, row]) => str(row.status) === 'disputed')
      .map(([id]) => id);

    const findDeniedText = (id: string): string => {
      const live = memoryRows.find((row) => str(row.id) === id);
      if (live !== undefined) return str(live.summary);
      const committed = reader.query(
        "SELECT after_json, before_json FROM commit_row WHERE tbl = 'memory' AND row_key = ? ORDER BY commit_id",
        `id=${id}`,
      );
      for (const hist of committed) {
        for (const fieldName of ['after_json', 'before_json']) {
          const text = str(hist[fieldName]);
          if (!text || text === 'null') continue;
          try {
            const parsed = JSON.parse(text) as { summary?: unknown };
            if (typeof parsed.summary === 'string' && parsed.summary.length > 0) return parsed.summary;
          } catch {
            // malformed history row: try the next candidate
          }
        }
      }
      return '';
    };

    const denialRecords: LegacyImportRow[] = [];
    for (const id of disputedIds) {
      const text = findDeniedText(id);
      if (!text) {
        warnings.push(`disputed memory ${id} has no recoverable text; no tombstone created`);
        continue;
      }
      if (currentIds.has(id) && !deniedIds.has(id)) continue;
      denialRecords.push({
        legacyId: `denial:${id}`,
        legacyTable: 'user_denial',
        content: text,
        origin: 'legacy:user_denial',
        subject: 'user',
        frame: 'literal',
        denial: true,
      });
    }

    // Old profile facts (owner profile). Without anchors they become
    // tentative candidates; visibility=private maps to D0 disclosure.
    const visibilityById = new Map<string, string>();
    for (const row of visibilityRows) visibilityById.set(str(row.profile_id), str(row.visibility));
    for (const row of profileRows) {
      const fact = str(row.fact);
      if (!fact) continue;
      const category = str(row.category) || 'general';
      const visibility = visibilityById.get(str(row.id)) ?? 'private';
      const updated = isoOrUndefined(row.updated_at, tzAssumption);
      const highImpact = detectHighImpactDomains(fact).length > 0;
      records.push({
        legacyId: `profile:${str(row.id)}`,
        legacyTable: 'profile',
        content: fact,
        origin: 'legacy:profile',
        speaker: 'user',
        subject: 'user',
        frame: 'literal',
        rawValidTime: str(row.updated_at),
        hasSourceAnchor: false,
        highImpact,
        candidateKind: 'profile',
        topicSlot: `profile:${category}`,
        disclosure: visibility === 'public' ? 'D3' : 'D0',
        ...(updated !== undefined ? { createdAtUtc: updated, updatedAtUtc: updated } : {}),
        legacyTags: [category, 'profile', ...(visibility ? [visibility] : [])],
      });
    }

    const personaSelf: LegacyPersonaSeed[] = [];
    const personaCore: LegacyPersonaSeed[] = [];
    for (const row of coreRuleRows) {
      const content = str(row.content);
      if (!content) continue;
      const created = isoOrUndefined(row.created_at, tzAssumption) ?? new Date(0).toISOString();
      const seed: LegacyPersonaSeed = {
        legacyId: str(row.id),
        content,
        priority: num(row.priority),
        createdAtUtc: created,
        kind: str(row.kind) === 'self' ? 'self' : 'core',
      };
      if (seed.kind === 'self') personaSelf.push(seed);
      else personaCore.push(seed);
    }

    const revokedDenials: string[] = [];
    for (const row of denialRows) {
      const id = str(row.memory_id);
      const last = latestStatus.get(id);
      if (last !== undefined && str(last.status) !== 'disputed') revokedDenials.push(id);
    }

    return {
      records: [...denialRecords, ...records],
      personaSelf,
      personaCore,
      stats: {
        memoryRows: memoryRows.length,
        anchoredMemories,
        autoSinkMemories,
        profileRows: profileRows.length,
        coreRuleRows: coreRuleRows.length,
        disputedIds,
        revokedDenials,
        missingAnchorMessages,
      },
      warnings,
    };
  } finally {
    reader.close();
  }
}


export interface LegacyClueGraphDraft {
  readonly clues: readonly { readonly id: string; readonly content: string }[];
  readonly memoryClues: readonly { readonly clueId: string; readonly memoryId: string; readonly weight: number }[];
  readonly links: readonly {
    readonly fromMemoryId: string;
    readonly toMemoryId: string;
    readonly concept: string;
    readonly strength: number;
  }[];
}

/** Read the old clue hub / memory_link graph. Caller maps legacy memory ids to TS item ids. */
export function readLegacyLedgerClueGraph(
  dbPath: string,
  options: ReadLegacyLedgerOptions = {},
): LegacyClueGraphDraft {
  const reader = openLegacyArchiveReadOnly(dbPath, options.layout ?? undefined as never);
  try {
    const clues = reader.readRows('clue', 100_000);
    const memoryClues = reader.readRows('memory_clue', 1_000_000);
    const links = reader.readRows('memory_link', 1_000_000);
    return {
      clues: clues
        .map((row) => ({ id: str(row.id), content: str(row.content) }))
        .filter((clue) => clue.id.length > 0 && clue.content.length > 0),
      memoryClues: memoryClues.map((row) => ({
        clueId: str(row.clue_id),
        memoryId: str(row.memory_id),
        weight: num(row.weight, 1),
      })),
      links: links.map((row) => ({
        fromMemoryId: str(row.from_id),
        toMemoryId: str(row.to_id),
        concept: str(row.concept),
        strength: num(row.strength, 1),
      })),
    };
  } finally {
    reader.close();
  }
}
