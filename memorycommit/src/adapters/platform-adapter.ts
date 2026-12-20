import type { EgressContext } from '../core/types/ledger-egress.js';
import type { FrameType, TimeQuality } from '../core/types/constitution.js';
import type { MemorySource, SourceProvenance } from '../core/types/source-item.js';

export type PlatformRole = 'user' | 'assistant' | 'tool';

export interface PlatformMessage {
  readonly platform: string;
  readonly messageId: string;
  readonly sessionId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly role: PlatformRole;
  readonly text: string;
  readonly recordedAtUtc: string;
  readonly validTimeUtc: string | null;
  readonly timeQuality: TimeQuality;
  readonly frame: FrameType;
  readonly isRoleplaySegment: boolean;
  readonly channelType: EgressContext['channelType'];
  readonly presentParticipants: readonly string[];
  readonly allowedAudience: readonly string[];
  readonly isOwnerVerified: boolean;
  readonly provenance: SourceProvenance;
}

/** External chat/UI adapters are interchangeable I/O only; Core keeps all gates. */
export interface PlatformAdapter<Event = unknown> {
  readonly name: string;
  normalize(event: Event, nowUtc: string): PlatformMessage;
  toMemorySource(event: Event, nowUtc: string): MemorySource;
  toEgressContext(event: Event, leakCheckerHealthy: boolean): EgressContext;
}

export function platformMessageToMemorySource(message: PlatformMessage): MemorySource {
  return {
    id: message.messageId,
    sessionId: message.sessionId,
    speaker: message.role === 'assistant' ? 'assistant' : message.senderId,
    ...(message.role !== 'assistant' && message.senderName !== undefined && message.senderName.trim() !== ''
      ? { speakerName: message.senderName }
      : {}),
    audience: message.presentParticipants,
    rawText: message.text,
    frame: message.frame,
    isRoleplaySegment: message.isRoleplaySegment,
    validTimeUtc: message.validTimeUtc,
    timeQuality: message.timeQuality,
    recordedAtUtc: message.recordedAtUtc,
    provenance: message.provenance,
  };
}

export function platformMessageToEgressContext(
  message: PlatformMessage,
  leakCheckerHealthy: boolean,
): EgressContext {
  return {
    sessionId: message.sessionId,
    channelType: message.channelType,
    presentParticipants: message.presentParticipants,
    allowedAudience: message.allowedAudience,
    leakCheckerHealthy,
  };
}

/** Structural snapshot of the fields AstrBot already exposes to a plugin. */
export interface AstrBotEventSnapshot {
  readonly unifiedMsgOrigin: string;
  readonly messageId?: string | number;
  readonly senderId: string | number;
  readonly senderName?: string;
  readonly messageText: string;
  readonly timestamp?: string | number | null;
  readonly role?: PlatformRole;
  readonly frame?: FrameType;
  readonly isRoleplaySegment?: boolean;
  readonly presentParticipants?: readonly string[];
  readonly allowedAudience?: readonly string[];
  readonly isOwnerVerified?: boolean;
}

export interface AstrBotAdapterOptions {
  /** Same owner UMOS set the Python plugin reads from owners.json. */
  readonly ownerUnifiedMsgOrigins: readonly string[];
  readonly platformName?: string;
}

function validTimestamp(value: string | number | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null;
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * AstrBot boundary contract. AstrBot (QQ/NapCat, console, other platforms)
 * supplies already-normalized message fields and receives a MemorySource plus
 * an EgressContext; it never writes storage directly. This adapter contains no
 * dispatch logic and can be wired into the Python plugin later.
 */
export class AstrBotAdapter implements PlatformAdapter<AstrBotEventSnapshot> {
  readonly name: string;
  private readonly owners: ReadonlySet<string>;
  private readonly platformName: string;

  constructor(options: AstrBotAdapterOptions) {
    this.owners = new Set(options.ownerUnifiedMsgOrigins);
    this.platformName = options.platformName ?? 'astrbot';
    this.name = this.platformName;
  }

  private isGroup(event: AstrBotEventSnapshot): boolean {
    return event.unifiedMsgOrigin.includes('GroupMessage');
  }

  normalize(event: AstrBotEventSnapshot, nowUtc: string): PlatformMessage {
    const group = this.isGroup(event);
    const ownerVerified = event.isOwnerVerified ?? this.owners.has(event.unifiedMsgOrigin);
    const channelType: EgressContext['channelType'] = group
      ? 'group'
      : ownerVerified
        ? 'owner_dm'
        : 'unknown';
    const sender = String(event.senderId);
    const present = event.presentParticipants ?? (group ? [sender, 'unknown'] : [sender]);
    const allowed = event.allowedAudience ?? (channelType === 'owner_dm' ? [sender] : []);
    const timestamp = validTimestamp(event.timestamp);

    return {
      platform: this.platformName,
      messageId: event.messageId !== undefined
        ? `astrbot:${event.unifiedMsgOrigin}:${String(event.messageId)}`
        : `astrbot:${event.unifiedMsgOrigin}:${nowUtc}`,
      sessionId: event.unifiedMsgOrigin,
      senderId: sender,
      ...(event.senderName !== undefined ? { senderName: event.senderName } : {}),
      role: event.role ?? 'user',
      text: event.messageText,
      recordedAtUtc: nowUtc,
      validTimeUtc: timestamp,
      timeQuality: timestamp === null ? 'unknown' : 'exact',
      frame: event.frame ?? 'literal',
      isRoleplaySegment: event.isRoleplaySegment ?? false,
      channelType,
      presentParticipants: present,
      allowedAudience: allowed,
      isOwnerVerified: ownerVerified,
      provenance: 'live',
    };
  }

  toMemorySource(event: AstrBotEventSnapshot, nowUtc: string): MemorySource {
    return platformMessageToMemorySource(this.normalize(event, nowUtc));
  }

  toEgressContext(event: AstrBotEventSnapshot, leakCheckerHealthy: boolean): EgressContext {
    return {
      ...platformMessageToEgressContext(this.normalize(event, nowUtcFromEvent(event)), leakCheckerHealthy),
      modelTrust: 'remote',
    };
  }
}

function nowUtcFromEvent(event: AstrBotEventSnapshot): string {
  return validTimestamp(event.timestamp) ?? new Date().toISOString();
}
