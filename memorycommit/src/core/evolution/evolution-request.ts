import { canonicalJson, sha256Text } from '../ledger/cas.js';
import type { EvolutionActor, EvolutionScope, EvolutionScopeKind } from '../types/evolution-request.js';
import { EVOLUTION_SCOPE_KINDS } from '../types/evolution-request.js';

export const EVOLUTION_MAX_TARGETS = 20;
export const EVOLUTION_MAX_TITLE_CHARS = 200;
export const EVOLUTION_MAX_EXPIRY_DAYS = 30;
const MACHINE_CODE = /^[A-Za-z0-9_.:-]{1,80}$/;

export function isEvolutionMachineCode(value: unknown): value is string {
  return typeof value === 'string' && MACHINE_CODE.test(value);
}

export interface EvolutionScopeValidation {
  readonly ok: boolean;
  readonly scope?: EvolutionScope;
  readonly reason?: string;
}

export function validateEvolutionScope(raw: unknown): EvolutionScopeValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'scope_must_be_object' };
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'kind' && key !== 'targets')) return { ok: false, reason: 'scope_unknown_field' };
  const kind = record.kind;
  if (typeof kind !== 'string' || !(EVOLUTION_SCOPE_KINDS as readonly string[]).includes(kind)) return { ok: false, reason: 'scope_kind_invalid' };
  if (!Array.isArray(record.targets) || record.targets.length === 0 || record.targets.length > EVOLUTION_MAX_TARGETS) return { ok: false, reason: 'scope_targets_invalid' };
  if (record.targets.some((target) => !isEvolutionMachineCode(target))) return { ok: false, reason: 'scope_target_invalid' };
  const targets = [...new Set(record.targets as string[])].sort();
  return { ok: true, scope: { kind: kind as EvolutionScopeKind, targets } };
}

export function evolutionScopeDigest(scope: EvolutionScope): string {
  return sha256Text(canonicalJson({ kind: scope.kind, targets: scope.targets }));
}

export function isOwnerEvolutionActor(actor: EvolutionActor | undefined): boolean {
  return actor !== undefined && actor.id.length > 0 && actor.isOwner === true && actor.authenticated === true && actor.channelType === 'owner_dm';
}

export function isModelEvolutionActor(actor: EvolutionActor | undefined): boolean {
  return actor !== undefined && actor.id.length > 0 && actor.authenticated === true && actor.actorType === 'model' && actor.isOwner !== true;
}
