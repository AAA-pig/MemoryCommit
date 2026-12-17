import { readFileSync } from 'node:fs';
import type { AdmissionPolicyConfig } from './gate-write/admission-engine.js';
import type { ConfirmationPolicy } from './confirm-queue/confirmation-queue.js';
import type { DreamingBudget } from './dreaming/dreaming-guard.js';

export interface PolicyConfig {
  readonly admission: AdmissionPolicyConfig;
  readonly confirmation: ConfirmationPolicy;
  readonly hypothesis: { readonly ttlDays: number };
  readonly tombstone: { readonly retainDays: number; readonly permanentByDefault: boolean };
  readonly leak: { readonly falsePositiveReviewThreshold: number };
  readonly dreaming: { readonly small: DreamingBudget; readonly large: DreamingBudget };
  readonly storage: { readonly stateFileName: string };
}

export const DEFAULT_POLICY: PolicyConfig = {
  admission: {
    minDistinctSourcesForFactOrProfile: 2,
    minDistinctUtcDaysForFactOrProfile: 2,
    allowSingleInstanceNominationToConfirmQueue: true,
  },
  confirmation: {
    ttlHours: 72,
    dailyQuota: 8,
    dailyHighImpactQuota: 3,
  },
  hypothesis: { ttlDays: 14 },
  tombstone: { retainDays: 180, permanentByDefault: true },
  leak: { falsePositiveReviewThreshold: 3 },
  dreaming: {
    small: { maxProposals: 30, maxElapsedMs: 120_000, maxTokens: 6_000 },
    large: { maxProposals: 100, maxElapsedMs: 900_000, maxTokens: 24_000 },
  },
  storage: { stateFileName: 'state.json' },
};

export function loadPolicyDefaults(): PolicyConfig {
  const url = new URL('../../config/policy.defaults.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as PolicyConfig;
}

export function admissionConfigFromPolicy(policy: PolicyConfig): AdmissionPolicyConfig {
  return { ...policy.admission, hypothesisTtlDays: policy.hypothesis.ttlDays };
}
