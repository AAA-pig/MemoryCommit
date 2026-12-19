import type { DisclosureLevel } from '../core/types/constitution.js';
import type { ModelTrustCategory } from '../core/types/ledger-egress.js';
import type { MemoryItem } from '../core/types/source-item.js';
import { effectiveDisclosure } from '../core/gate-egress/audience-policy.js';

export const TRUSTED_LOOPBACK_IP = '127.0.0.1';

export type ModelTaskType = 'raw_archive_extraction' | 'memory_item_analysis';

export interface ModelAccessSettings {
  readonly remoteD1Enabled?: boolean;
  readonly remoteArchiveExtractionEnabled?: boolean;
}

export const DEFAULT_MODEL_ACCESS_SETTINGS = {
  remoteD1Enabled: true,
  remoteArchiveExtractionEnabled: false,
} as const;

export interface EndpointTrustInput {
  readonly configuredEndpoint?: string | null;
  readonly actualRequestUrl?: string | null;
  readonly trustedEndpoints?: readonly string[];
  readonly redirected?: boolean;
}

export interface EndpointTrustDecision {
  readonly category: ModelTrustCategory;
  readonly endpointIdentity: string | null;
  readonly allowlisted: boolean;
  readonly reason: string;
  readonly reasonSummary: string;
}

function parseEndpoint(raw: string | null | undefined): URL | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return null;
    return url;
  } catch {
    return null;
  }
}

function endpointIdentity(url: URL): string {
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${pathname}`;
}

export function isRequestWithinConfiguredEndpoint(configuredEndpoint: string, actualRequestUrl: string): boolean {
  const configured = parseEndpoint(configuredEndpoint);
  const actual = parseEndpoint(actualRequestUrl);
  return configured !== null && actual !== null && pathIsWithinConfigured(configured, actual);
}

function pathIsWithinConfigured(configured: URL, actual: URL): boolean {
  if (actual.origin !== configured.origin) return false;
  const base = configured.pathname.replace(/\/+$/, '');
  if (base === '') return true;
  return actual.pathname === base || actual.pathname.startsWith(`${base}/`);
}

export function parseTrustedModelEndpointAllowlist(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw.split(/[\s,;]+/).map((value) => value.trim()).filter((value) => value.length > 0);
}

/**
 * Trust requires a literal 127.0.0.1 URL, an exact allowlist entry, a matching
 * actual destination, and no redirect. Model names/provider labels are never
 * inputs to this decision.
 */
export function classifyModelEndpoint(input: EndpointTrustInput): EndpointTrustDecision {
  const configured = parseEndpoint(input.configuredEndpoint);
  if (configured === null) {
    return { category: 'unknown', endpointIdentity: null, allowlisted: false, reason: 'invalid_or_missing_endpoint', reasonSummary: 'Endpoint metadata is missing or invalid; treated as unknown.' };
  }
  const identity = endpointIdentity(configured);
  if (configured.hostname !== TRUSTED_LOOPBACK_IP) {
    const localhost = configured.hostname === 'localhost' || configured.hostname.endsWith('.localhost');
    return {
      category: localhost ? 'unknown' : 'remote',
      endpointIdentity: identity,
      allowlisted: false,
      reason: localhost ? 'localhost_is_not_literal_loopback' : 'non_loopback_endpoint',
      reasonSummary: localhost ? 'localhost is not the literal loopback IP and is not trusted.' : 'Endpoint is not the literal loopback IP.',
    };
  }
  const allowlist = new Set(
    (input.trustedEndpoints ?? []).map((entry) => parseEndpoint(entry)).filter((entry): entry is URL => entry !== null).map(endpointIdentity),
  );
  if (!allowlist.has(identity)) {
    return { category: 'unknown', endpointIdentity: identity, allowlisted: false, reason: 'endpoint_not_allowlisted', reasonSummary: 'The endpoint is not explicitly in the trusted endpoint allowlist.' };
  }
  if (input.redirected === true) {
    return { category: 'unknown', endpointIdentity: identity, allowlisted: true, reason: 'redirect_not_allowed', reasonSummary: 'A redirected request cannot be trusted even when its starting endpoint is allowlisted.' };
  }
  const actual = parseEndpoint(input.actualRequestUrl);
  if (actual === null) {
    return { category: 'unknown', endpointIdentity: identity, allowlisted: true, reason: 'missing_actual_destination', reasonSummary: 'The actual request destination must be verified before trust is granted.' };
  }
  if (!pathIsWithinConfigured(configured, actual)) {
    return { category: 'unknown', endpointIdentity: identity, allowlisted: true, reason: 'actual_destination_mismatch', reasonSummary: 'The actual request destination does not match the configured trusted endpoint.' };
  }
  return { category: 'trusted_local', endpointIdentity: identity, allowlisted: true, reason: 'allowlisted_loopback_endpoint', reasonSummary: 'Allowlisted literal 127.0.0.1 endpoint with a matching actual destination.' };
}

export interface ModelRouteCandidate {
  readonly modelId: string;
  readonly configuredEndpoint?: string | null;
  readonly actualRequestUrl?: string | null;
  readonly redirected?: boolean;
}

export interface ModelAccessRequest {
  readonly task: ModelTaskType;
  readonly candidates: readonly ModelRouteCandidate[];
  readonly trustedEndpoints?: readonly string[];
  readonly settings?: ModelAccessSettings;
  readonly ownerPrivateChat?: boolean;
  readonly items?: readonly MemoryItem[];
  readonly nowUtc?: string;
}

export interface ModelRoutingSwitchState {
  readonly remoteD1Enabled: boolean;
  readonly remoteArchiveExtractionEnabled: boolean;
}

export interface DreamingModelRoutingConfig {
  readonly candidates: readonly ModelRouteCandidate[];
  readonly trustedEndpoints: readonly string[];
}

export interface ModelRoutingAuditRecord {
  readonly timestampUtc: string;
  readonly taskType: ModelTaskType;
  readonly trustCategory: ModelTrustCategory;
  readonly endpointIdentity: string | null;
  readonly modelId: string | null;
  readonly policyDecision: 'allowed' | 'skipped';
  readonly reason: string;
  readonly exceptionPolicyEnabled: boolean;
  readonly allowedItemIds: readonly string[];
  readonly excludedItemIds: readonly string[];
  readonly switchState: ModelRoutingSwitchState;
  readonly runId?: string;
  readonly allowedSourceIds?: readonly string[];
  readonly excludedSourceIds?: readonly string[];
}

export interface ModelAccessDecision {
  readonly allowed: boolean;
  readonly skipped: boolean;
  readonly reason: string;
  readonly taskType: ModelTaskType;
  readonly trustCategory: ModelTrustCategory;
  readonly modelId?: string;
  readonly endpointIdentity: string | null;
  readonly allowedItems: readonly MemoryItem[];
  readonly excludedItemIds: readonly string[];
  readonly audit: ModelRoutingAuditRecord;
}

const ALL_DISCLOSURES: readonly DisclosureLevel[] = ['D0', 'D1', 'D2', 'D3'];
const UNTRUSTED_ITEM_ANALYSIS_DISCLOSURES: readonly DisclosureLevel[] = ['D2', 'D3'];

function switchStateFor(request: ModelAccessRequest): ModelRoutingSwitchState {
  const settings = { ...DEFAULT_MODEL_ACCESS_SETTINGS, ...request.settings };
  return {
    remoteD1Enabled: settings.remoteD1Enabled !== false,
    remoteArchiveExtractionEnabled: settings.remoteArchiveExtractionEnabled === true,
  };
}

function rankTrust(category: ModelTrustCategory): number {
  return category === 'trusted_local' ? 0 : category === 'remote' ? 1 : 2;
}

function skippedDecision(
  request: ModelAccessRequest,
  trustCategory: ModelTrustCategory,
  endpointIdentity: string | null,
  modelId: string | null,
  reason: string,
  excludedItemIds: readonly string[],
  exceptionPolicyEnabled: boolean,
  timestampUtc: string,
): ModelAccessDecision {
  const audit: ModelRoutingAuditRecord = {
    timestampUtc, taskType: request.task, trustCategory, endpointIdentity, modelId,
    policyDecision: 'skipped', reason, exceptionPolicyEnabled,
    allowedItemIds: [], excludedItemIds: excludedItemIds, switchState: switchStateFor(request),
  };
  return { allowed: false, skipped: true, reason, taskType: request.task, trustCategory, ...(modelId !== null ? { modelId } : {}), endpointIdentity, allowedItems: [], excludedItemIds, audit };
}

/**
 * Deterministic routing and pre-snapshot filtering boundary for future Dreaming
 * tasks. Content is selected before any model request; audit has no raw text.
 */
export function decideModelAccess(request: ModelAccessRequest): ModelAccessDecision {
  const settings = { ...DEFAULT_MODEL_ACCESS_SETTINGS, ...request.settings };
  const timestampUtc = request.nowUtc ?? new Date().toISOString();
  const classified = request.candidates.map((candidate) => ({
    candidate,
    trust: classifyModelEndpoint({
      configuredEndpoint: candidate.configuredEndpoint ?? null,
      ...(candidate.actualRequestUrl !== undefined ? { actualRequestUrl: candidate.actualRequestUrl } : {}),
      ...(request.trustedEndpoints !== undefined ? { trustedEndpoints: request.trustedEndpoints } : {}),
      ...(candidate.redirected !== undefined ? { redirected: candidate.redirected } : {}),
    }),
  })).sort((a, b) => rankTrust(a.trust.category) - rankTrust(b.trust.category));
  if (classified.length === 0) {
    return skippedDecision(request, 'unknown', null, null, 'no_eligible_model', [], false, timestampUtc);
  }
  if (request.task === 'raw_archive_extraction') {
    const local = classified.find((entry) => entry.trust.category === 'trusted_local');
    if (local !== undefined) {
      return allowedDecision(request, local.candidate, local.trust, allowedItemsForRawArchive(request), [], timestampUtc);
    }
    if (settings.remoteArchiveExtractionEnabled) {
      const remote = classified.find((entry) => entry.trust.category === 'remote');
      if (remote !== undefined) {
        return allowedDecision(request, remote.candidate, remote.trust, allowedItemsForRawArchive(request), [], timestampUtc, true);
      }
    }
    return skippedDecision(request, classified[0]?.trust.category ?? 'unknown', classified[0]?.trust.endpointIdentity ?? null, classified[0]?.candidate.modelId ?? null, settings.remoteArchiveExtractionEnabled ? 'no_eligible_model' : 'remote_archive_extraction_opt_in_disabled', [], false, timestampUtc);
  }
  const items = request.items ?? [];
  for (const entry of classified) {
    const allowed = filterItemsForModelTrust(items, entry.trust.category);
    if (allowed.allowedItems.length === 0 && items.length > 0) continue;
    return allowedDecision(request, entry.candidate, entry.trust, allowed.allowedItems, allowed.excludedItemIds, timestampUtc);
  }
  const excluded = items.map((item) => item.id);
  return skippedDecision(request, classified[0]?.trust.category ?? 'unknown', classified[0]?.trust.endpointIdentity ?? null, classified[0]?.candidate.modelId ?? null, items.length > 0 ? 'no_eligible_items' : 'no_eligible_model', excluded, false, timestampUtc);
}

function allowedItemsForRawArchive(request: ModelAccessRequest): readonly MemoryItem[] {
  return request.items ?? [];
}

export function filterItemsForModelTrust(items: readonly MemoryItem[], trustCategory: ModelTrustCategory): { readonly allowedItems: readonly MemoryItem[]; readonly excludedItemIds: readonly string[] } {
  const allowedDisclosures = trustCategory === 'trusted_local' ? ALL_DISCLOSURES : UNTRUSTED_ITEM_ANALYSIS_DISCLOSURES;
  const allowedItems: MemoryItem[] = [];
  const excludedItemIds: string[] = [];
  for (const item of items) {
    if (allowedDisclosures.includes(effectiveDisclosure(item))) allowedItems.push(item);
    else excludedItemIds.push(item.id);
  }
  return { allowedItems, excludedItemIds };
}

function allowedDecision(
  request: ModelAccessRequest,
  candidate: ModelRouteCandidate,
  trust: EndpointTrustDecision,
  allowedItems: readonly MemoryItem[],
  excludedItemIds: readonly string[],
  timestampUtc: string,
  exceptionPolicyEnabled = false,
): ModelAccessDecision {
  const allowedItemIds = allowedItems.map((item) => item.id);
  const reason = request.task === 'raw_archive_extraction'
    ? (trust.category === 'trusted_local' ? 'trusted_local_archive_extraction' : 'remote_archive_extraction_opt_in')
    : (trust.category === 'trusted_local' ? 'trusted_local_item_analysis' : 'untrusted_d2_d3_item_analysis');
  const audit: ModelRoutingAuditRecord = {
    timestampUtc, taskType: request.task, trustCategory: trust.category, endpointIdentity: trust.endpointIdentity,
    modelId: candidate.modelId, policyDecision: 'allowed', reason, exceptionPolicyEnabled,
    allowedItemIds, excludedItemIds, switchState: switchStateFor(request),
  };
  return {
    allowed: true, skipped: false, reason, taskType: request.task, trustCategory: trust.category,
    modelId: candidate.modelId, endpointIdentity: trust.endpointIdentity,
    allowedItems, excludedItemIds, audit,
  };
}
