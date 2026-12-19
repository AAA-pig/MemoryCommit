import type { PurgeLayerReport, StorageLayer } from '../types/ledger-egress.js';

export const REQUIRED_STORAGE_LAYERS = [
  'primary-state',
  'rejection-log',
  'leak-block-log',
] as const;

export class StorageRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageRegistryError';
  }
}

export class PurgeResidualError extends Error {
  public readonly reports: readonly PurgeLayerReport[];

  constructor(reports: readonly PurgeLayerReport[]) {
    const residual = reports.filter((r) => r.residualMatches > 0).map((r) => r.layerName);
    super(`Purge left residual matches in: ${residual.join(', ') || 'unknown'}`);
    this.name = 'PurgeResidualError';
    this.reports = reports;
  }
}

/**
 * Mandatory registration + purge contract. Anything that persists a derived
 * representation must be registered here and implement purge().
 */
export class StorageRegistry {
  private readonly layers = new Map<string, StorageLayer>();

  register(layer: StorageLayer): void {
    if (!layer.name || !layer.name.trim()) throw new StorageRegistryError('Storage layer needs a name.');
    if (typeof layer.purgeByIds !== 'function' || typeof layer.countResidualHashes !== 'function') {
      throw new StorageRegistryError(`Storage layer ${layer.name} does not implement purge().`);
    }
    if (this.layers.has(layer.name)) {
      throw new StorageRegistryError(`Storage layer already registered: ${layer.name}`);
    }
    this.layers.set(layer.name, layer);
  }

  get(name: string): StorageLayer | undefined {
    return this.layers.get(name);
  }

  list(): readonly StorageLayer[] {
    return [...this.layers.values()];
  }

  requireRegistered(names: readonly string[]): void {
    for (const name of names) {
      if (!this.layers.has(name)) {
        throw new StorageRegistryError(`Required storage layer is not registered: ${name}`);
      }
    }
  }

  async purgeByIds(
    ids: readonly string[],
    saltedHashes: readonly string[],
    onLayerReport?: (report: PurgeLayerReport) => void | Promise<void>,
  ): Promise<readonly PurgeLayerReport[]> {
    const reports: PurgeLayerReport[] = [];
    for (const layer of this.layers.values()) {
      const report = await layer.purgeByIds(ids, saltedHashes);
      reports.push(report);
      await onLayerReport?.(report);
    }
    if (reports.some((r) => r.residualMatches > 0)) {
      throw new PurgeResidualError(reports);
    }
    return reports;
  }

  async countResidualHashes(saltedHashes: readonly string[]): Promise<number> {
    let total = 0;
    for (const layer of this.layers.values()) {
      total += await layer.countResidualHashes(saltedHashes);
    }
    return total;
  }
}
