import type {
  DreamingSnapshot,
  CommitReceipt,
  EvidenceSpan,
  MemoryCoreOptions,
  MemoryProposal,
  MemorySource,
  RecordSourceInput,
} from '../index.js';
import { InMemoryStore, MemoryCore, DEFAULT_POLICY } from '../index.js';

export const OWNER = { id: 'owner-1', isOwner: true, authenticated: true } as const;
export const NOT_OWNER = { id: 'guest-1', isOwner: false, authenticated: true } as const;
export const FIXED_NOW = '2026-12-01T10:00:00.000Z';

export function makeCore(options: Partial<MemoryCoreOptions> = {}): MemoryCore {
  return new MemoryCore({
    store: new InMemoryStore(),
    policy: DEFAULT_POLICY,
    nowUtc: () => FIXED_NOW,
    ...options,
  });
}

let sourceSeq = 0;
export function sourceId(prefix = 'src'): string {
  sourceSeq += 1;
  return `${prefix}-${sourceSeq}`;
}

export async function addSource(
  core: MemoryCore,
  overrides: Partial<RecordSourceInput> & { readonly rawText: string },
): Promise<MemorySource> {
  const id = overrides.id ?? sourceId();
  return core.recordSource({
    id,
    sessionId: 'session-1',
    speaker: 'user',
    audience: ['owner'],
    frame: 'literal',
    isRoleplaySegment: false,
    validTimeUtc: '2026-12-01T10:00:00.000Z',
    timeQuality: 'exact',
    recordedAtUtc: '2026-12-01T10:00:00.000Z',
    provenance: 'live',
    ...overrides,
  });
}

export function spanOf(source: MemorySource, quoted?: string): EvidenceSpan {
  const q = quoted ?? source.rawText;
  const index = source.rawText.indexOf(q);
  if (index < 0) throw new Error(`Quote not found in source ${source.id}: ${q}`);
  return { sourceId: source.id, startOffset: index, endOffset: index + q.length, quotedText: q };
}

export function buildProposal(
  snapshot: Pick<DreamingSnapshot, 'runId' | 'snapshotHash'>,
  spans: readonly EvidenceSpan[],
  overrides: Partial<MemoryProposal> = {},
): MemoryProposal {
  return {
    runId: snapshot.runId,
    actorId: 'model-1',
    actorType: 'model',
    inputSnapshotHash: snapshot.snapshotHash,
    candidateKind: 'fact',
    subject: 'user',
    topicSlot: 'preference.food',
    content: 'user likes apples',
    evidenceSpans: spans,
    reason: 'test proposal',
    ...overrides,
  };
}

export async function commitOnSnapshot(
  core: MemoryCore,
  snapshot: DreamingSnapshot,
  spans: readonly EvidenceSpan[],
  overrides: Partial<MemoryProposal> = {},
): Promise<CommitReceipt> {
  return core.commitProposal(buildProposal(snapshot, spans, overrides));
}

export async function seedTwoDayFact(
  core: MemoryCore,
  options: {
    readonly content?: string;
    readonly topicSlot?: string;
    readonly subject?: string;
    readonly firstText?: string;
    readonly secondText?: string;
  } = {},
): Promise<{ first: MemorySource; second: MemorySource; snapshot: DreamingSnapshot; receipt: CommitReceipt }> {
  const content = options.content ?? 'user likes apples';
  const first = await addSource(core, {
    rawText: options.firstText ?? 'I like apples.',
    validTimeUtc: '2026-12-01T10:00:00.000Z',
    recordedAtUtc: '2026-12-01T10:00:00.000Z',
    ...(options.subject !== undefined ? { speaker: options.subject } : {}),
  });
  const second = await addSource(core, {
    rawText: options.secondText ?? 'I really like apples.',
    validTimeUtc: '2026-12-02T10:00:00.000Z',
    recordedAtUtc: '2026-12-02T10:00:00.000Z',
    ...(options.subject !== undefined ? { speaker: options.subject } : {}),
  });
  const snapshot = await core.captureSnapshot({ runId: `run-${Math.random().toString(36).slice(2)}`, cycle: 'manual' });
  const receipt = await commitOnSnapshot(core, snapshot, [spanOf(first), spanOf(second)], {
    content,
    topicSlot: options.topicSlot ?? 'preference.food',
    subject: options.subject ?? 'user',
    candidateKind: 'fact',
  });
  return { first, second, snapshot, receipt };
}
