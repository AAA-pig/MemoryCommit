import type { PersonaEntry, PersonaPartition } from '../types/ledger-egress.js';
import type { ReasonCode } from '../types/constitution.js';

export type PersonaActor = 'jingjing_owner' | 'model' | 'dreaming' | 'system_config';

export interface PersonaChangeRequest {
  readonly actor: PersonaActor;
  readonly action: 'add' | 'edit' | 'delete' | 'reorder';
  readonly partition: PersonaPartition;
  readonly id?: string;
  readonly key?: string;
  readonly content?: string;
  readonly priority?: number;
  readonly order?: readonly string[];
}

export interface PersonaChangeResult {
  readonly ok: boolean;
  readonly reasonCode?: ReasonCode;
  readonly reasonSummary?: string;
  readonly entries: readonly PersonaEntry[];
  readonly changedId?: string;
}

function deny(entries: readonly PersonaEntry[], reasonCode: ReasonCode, reasonSummary: string): PersonaChangeResult {
  return { ok: false, reasonCode, reasonSummary, entries };
}

/**
 * Pure persona partition mutation.
 * - core: only seeded by system_config, then read-only to every actor.
 * - self: only jingjing_owner may add/edit/delete/reorder; models and Dreaming
 *   receive PERSONA_SELF_MODEL_LOCKED and cannot self-modify or demote.
 */
export function applyPersonaChange(
  entries: readonly PersonaEntry[],
  request: PersonaChangeRequest,
  nowUtc: string,
  newId: (prefix: string) => string,
): PersonaChangeResult {
  if (request.partition === 'core') {
    return deny(entries, 'PERSONA_CORE_READONLY', 'persona_core is read-only; only an explicit config seed can define it.');
  }
  if (request.actor !== 'jingjing_owner') {
    return deny(
      entries,
      'PERSONA_SELF_MODEL_LOCKED',
      'persona_self belongs to Jingjing (owner); models and Dreaming cannot change or demote it.',
    );
  }

  const selfEntries = entries.filter((e) => e.partition === 'self');
  const otherEntries = entries.filter((e) => e.partition !== 'self');

  if (request.action === 'add') {
    if (!request.key?.trim() || !request.content?.trim()) {
      return deny(entries, 'SCHEMA_INVALID', 'Adding a self entry requires key and content.');
    }
    const id = request.id ?? newId('persona');
    if (selfEntries.some((e) => e.id === id)) {
      return deny(entries, 'SCHEMA_INVALID', `Persona entry id already exists: ${id}`);
    }
    const next: PersonaEntry = {
      id,
      partition: 'self',
      key: request.key.trim(),
      content: request.content,
      priority: request.priority ?? 0,
      updatedBy: 'jingjing_owner',
      updatedAtUtc: nowUtc,
    };
    return { ok: true, entries: [...otherEntries, ...selfEntries, next], changedId: id };
  }

  if (request.action === 'edit') {
    const index = selfEntries.findIndex((e) => e.id === request.id);
    if (index < 0) return deny(entries, 'SCHEMA_INVALID', 'No matching persona_self entry to edit.');
    const current = selfEntries[index] as PersonaEntry;
    const updated: PersonaEntry = {
      ...current,
      ...(request.key !== undefined ? { key: request.key.trim() } : {}),
      ...(request.content !== undefined ? { content: request.content } : {}),
      ...(request.priority !== undefined ? { priority: request.priority } : {}),
      updatedBy: 'jingjing_owner',
      updatedAtUtc: nowUtc,
    };
    const nextSelf = [...selfEntries];
    nextSelf[index] = updated;
    return { ok: true, entries: [...otherEntries, ...nextSelf], changedId: updated.id };
  }

  if (request.action === 'delete') {
    const index = selfEntries.findIndex((e) => e.id === request.id);
    if (index < 0) return deny(entries, 'SCHEMA_INVALID', 'No matching persona_self entry to delete.');
    const nextSelf = selfEntries.filter((e) => e.id !== request.id);
    return { ok: true, entries: [...otherEntries, ...nextSelf], changedId: request.id as string };
  }

  // reorder: apply the explicit owner order as descending priorities.
  if (request.action === 'reorder') {
    const order = request.order ?? [];
    if (order.length !== selfEntries.length || new Set(order).size !== order.length) {
      return deny(entries, 'SCHEMA_INVALID', 'Reorder needs every persona_self id exactly once.');
    }
    const byId = new Map(selfEntries.map((e) => [e.id, e]));
    if (order.some((id) => !byId.has(id))) return deny(entries, 'SCHEMA_INVALID', 'Reorder contains an unknown id.');
    const nextSelf = order.map((id, index) => {
      const entry = byId.get(id) as PersonaEntry;
      return {
        ...entry,
        priority: order.length - index,
        updatedBy: 'jingjing_owner' as const,
        updatedAtUtc: nowUtc,
      };
    });
    return { ok: true, entries: [...otherEntries, ...nextSelf] };
  }

  return deny(entries, 'SCHEMA_INVALID', 'Unknown persona action.');
}

/** Seeds persona_core entries. This is the only way core content is created. */
export function seedPersonaCore(
  entries: readonly PersonaEntry[],
  seed: readonly { readonly id: string; readonly key: string; readonly content: string; readonly priority: number }[],
  nowUtc: string,
): readonly PersonaEntry[] {
  const existingIds = new Set(entries.filter((e) => e.partition === 'core').map((e) => e.id));
  const additions: PersonaEntry[] = seed
    .filter((s) => !existingIds.has(s.id))
    .map((s) => ({
      id: s.id,
      partition: 'core' as const,
      key: s.key,
      content: s.content,
      priority: s.priority,
      updatedBy: 'system_config' as const,
      updatedAtUtc: nowUtc,
    }));
  return [...entries, ...additions];
}

export function listPersona(entries: readonly PersonaEntry[], partition?: PersonaPartition): readonly PersonaEntry[] {
  return partition === undefined
    ? [...entries].sort((a, b) => b.priority - a.priority)
    : entries.filter((e) => e.partition === partition).sort((a, b) => b.priority - a.priority);
}
