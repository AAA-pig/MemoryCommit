import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseBackup, serializeBackup } from '../backup.js';
import type { CoreState } from './db.js';
import { computeSaltedContentHash, sha256Hex } from '../ledger/fingerprint.js';
import type { PurgeLayerReport } from '../types/ledger-egress.js';
import type { PostPurgeBackupReceipt } from '../types/forget-request.js';
import { classifyStorageRole, isPathUnder, resolvePhysicalPath, resolveStorageLayout } from '../storage/layout-resolver.js';
import type { StorageLayoutConfig } from '../types/storage-layout.js';

export interface ManagedArtifactScope {
  readonly statePath: string;
  readonly backupDir: string;
  readonly exportDir: string;
  readonly evaluationDir: string;
  readonly logDir: string;
}

export function resolveManagedArtifactScope(statePath: string, env: NodeJS.ProcessEnv = process.env, layoutOverride?: StorageLayoutConfig): ManagedArtifactScope {
  const stateFile = path.resolve(statePath);
  const stateDir = path.dirname(stateFile);
  const configuredRoot = (env.JJ_MEMORY_DIR ?? '').trim() || (env.JJ_STORAGE_ROOT ?? '').trim();
  const layout = layoutOverride ?? resolveStorageLayout(env);
  let root: string;
  if (configuredRoot) root = path.resolve(configuredRoot);
  else if (isPathUnder(stateFile, layout.activeDir) || path.basename(stateDir).toLowerCase() === 'active') root = path.dirname(stateDir);
  else root = stateDir;
  const scope: ManagedArtifactScope = {
    statePath: stateFile,
    backupDir: path.join(root, 'backup'),
    exportDir: path.join(root, 'exports'),
    evaluationDir: path.join(stateDir, 'evaluation'),
    logDir: path.join(stateDir, 'logs'),
  };
  assertManagedArtifactScopePhysical(scope, layout);
  return scope;
}

export function assertManagedArtifactScopePhysical(scope: ManagedArtifactScope, layout = resolveStorageLayout()): void {
  for (const target of [scope.statePath, scope.backupDir, scope.exportDir, scope.evaluationDir, scope.logDir]) {
    if (classifyStorageRole(target, layout) === 'legacy-archive') {
      throw new Error(`Managed artifact path resolves inside the sealed legacy archive: ${target}`);
    }
  }
}

async function listSafeFiles(directory: string, allowDirectories = false): Promise<string[]> {
  const root = resolvePhysicalPath(directory);
  let info;
  try { info = await lstat(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  if (!info.isDirectory()) throw new Error(`Managed artifact path is not a directory: ${directory}`);
  const names = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of names) {
    const candidate = path.join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in managed artifact directory: ${candidate}`);
    const entryInfo = await lstat(candidate);
    if (entryInfo.isSymbolicLink()) throw new Error(`Refusing symlink in managed artifact directory: ${candidate}`);
    if (!entryInfo.isFile()) {
      if (allowDirectories && entryInfo.isDirectory()) continue;
      throw new Error(`Refusing non-file managed artifact entry: ${candidate}`);
    }
    if (!isPathUnder(candidate, root)) throw new Error(`Managed artifact escaped its root: ${candidate}`);
    files.push(candidate);
  }
  return files.sort();
}

function containsAnyId(text: string, ids: ReadonlySet<string>): boolean {
  for (const id of ids) if (text.includes(id)) return true;
  return false;
}

/** Content-level detector used for backup state copies (not audit receipts or tombstones). */
export function stateContainsTargetContent(state: CoreState, ids: readonly string[], hashes: readonly string[]): boolean {
  const idSet = new Set(ids);
  const selected = {
    items: state.items,
    sources: state.sources,
    legacySummaryViews: state.legacySummaryViews,
    relationships: state.relationships,
    conversationSessions: state.conversationSessions,
    confirmationQueue: state.confirmationQueue,
    snapshots: state.snapshots,
    legacyClueGraph: state.legacyClueGraph,
    accessLog: state.accessLog,
    injectionRecency: state.injectionRecency,
    meta: state.meta,
  };
  const text = JSON.stringify(selected);
  return containsAnyId(text, idSet) || hashes.some((hash) => text.includes(hash));
}

function parseManagedBackup(text: string, filePath: string): CoreState {
  try { return parseBackup(text).state; } catch (error) {
    throw new Error(`Managed backup is unreadable (${filePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export class ManagedArtifactPurge {
  constructor(private readonly scope: ManagedArtifactScope, private readonly layout = resolveStorageLayout()) {}

  private assertScopeBoundary(): void {
    assertManagedArtifactScopePhysical(this.scope, this.layout);
  }

  private async purgeMatchingFiles(
    layerName: string,
    directory: string,
    isTarget: (text: string, filePath: string) => boolean | Promise<boolean>,
  ): Promise<PurgeLayerReport> {
    const files = await listSafeFiles(directory);
    let purgedCount = 0;
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      if (await isTarget(text, file)) { await unlink(file); purgedCount += 1; }
    }
    let residualMatches = 0;
    for (const file of await listSafeFiles(directory)) {
      const text = await readFile(file, 'utf8');
      if (await isTarget(text, file)) residualMatches += 1;
    }
    return { layerName, purgedCount, residualMatches };
  }

  private async purgeStateAuxiliary(ids: readonly string[], hashes: readonly string[], salt: string): Promise<PurgeLayerReport> {
    const stateDir = path.dirname(this.scope.statePath);
    const stateName = path.basename(this.scope.statePath);
    const files = await listSafeFiles(stateDir, true);
    const isClueSidecar = (name: string): boolean => name.startsWith(`${stateName}.clue-`) && name.endsWith('.json');
    const isTempFile = (name: string): boolean =>
      name.endsWith('.tmp') && (name.startsWith(`${stateName}.`) || name.startsWith('conversation-archive.jsonl.'));
    const sidecarMatches = (text: string): boolean => {
      const parsed = JSON.parse(text) as { clues?: readonly { content?: unknown }[]; memoryClues?: readonly { itemId?: unknown }[] };
      if ((parsed.memoryClues ?? []).some((entry) => typeof entry.itemId === 'string' && ids.includes(entry.itemId))) return true;
      return (parsed.clues ?? []).some((clue) => typeof clue.content === 'string' && hashes.includes(computeSaltedContentHash(clue.content, salt)));
    };
    let purgedCount = 0;
    for (const file of files) {
      const name = path.basename(file);
      if (isTempFile(name)) { await unlink(file); purgedCount += 1; continue; }
      if (isClueSidecar(name) && sidecarMatches(await readFile(file, 'utf8'))) { await unlink(file); purgedCount += 1; }
    }
    let residualMatches = 0;
    for (const file of await listSafeFiles(stateDir, true)) {
      const name = path.basename(file);
      if (isTempFile(name)) residualMatches += 1;
      else if (isClueSidecar(name) && sidecarMatches(await readFile(file, 'utf8'))) residualMatches += 1;
    }
    return { layerName: 'state-auxiliary-and-temp', purgedCount, residualMatches };
  }

  async purgeByIds(ids: readonly string[], hashes: readonly string[], salt: string): Promise<readonly PurgeLayerReport[]> {
    this.assertScopeBoundary();
    const idSet = new Set(ids);
    const reports: PurgeLayerReport[] = [];
    reports.push(await this.purgeMatchingFiles('managed-backups', this.scope.backupDir, (text, file) => {
      const name = path.basename(file);
      if (name.startsWith('post_purge_') && name.endsWith('.tmp')) return true;
      return stateContainsTargetContent(parseManagedBackup(text, file), ids, hashes);
    }));
    reports.push(await this.purgeMatchingFiles('managed-exports', this.scope.exportDir, (text) => containsAnyId(text, idSet)));
    reports.push(await this.purgeMatchingFiles('retrieval-evaluation-artifacts', this.scope.evaluationDir, () => true));
    reports.push(await this.purgeMatchingFiles('managed-logs', this.scope.logDir, (text) => containsAnyId(text, idSet)));
    reports.push(await this.purgeStateAuxiliary(ids, hashes, salt));
    return reports;
  }

  async countResidualTargets(ids: readonly string[], hashes: readonly string[], salt: string): Promise<number> {
    this.assertScopeBoundary();
    let residual = 0;
    const idSet = new Set(ids);
    for (const file of await listSafeFiles(this.scope.backupDir)) {
      residual += stateContainsTargetContent(parseManagedBackup(await readFile(file, 'utf8'), file), ids, hashes) ? 1 : 0;
    }
    for (const directory of [this.scope.exportDir, this.scope.evaluationDir, this.scope.logDir]) {
      for (const file of await listSafeFiles(directory)) residual += containsAnyId(await readFile(file, 'utf8'), idSet) ? 1 : 0;
    }
    const stateDir = path.dirname(this.scope.statePath);
    const stateName = path.basename(this.scope.statePath);
    for (const file of await listSafeFiles(stateDir, true)) {
      const name = path.basename(file);
      if (name.endsWith('.tmp') && (name.startsWith(`${stateName}.`) || name.startsWith('conversation-archive.jsonl.'))) { residual += 1; continue; }
      if (!name.startsWith(`${stateName}.clue-`) || !name.endsWith('.json')) continue;
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { clues?: readonly { content?: unknown }[]; memoryClues?: readonly { itemId?: unknown }[] };
      if ((parsed.memoryClues ?? []).some((entry) => typeof entry.itemId === 'string' && ids.includes(entry.itemId))) residual += 1;
      else if ((parsed.clues ?? []).some((clue) => typeof clue.content === 'string' && hashes.includes(computeSaltedContentHash(clue.content, salt)))) residual += 1;
    }
    return residual;
  }

  async createPostPurgeBackup(state: CoreState, nowUtc: string, requestId: string, ids: readonly string[], hashes: readonly string[]): Promise<PostPurgeBackupReceipt> {
    this.assertScopeBoundary();
    await mkdir(this.scope.backupDir, { recursive: true });
    await listSafeFiles(this.scope.backupDir);
    const safeId = requestId.replace(/[^A-Za-z0-9_.-]/g, '_');
    const target = path.join(this.scope.backupDir, `post_purge_${safeId}.jsonl`);
    if (!isPathUnder(target, this.scope.backupDir)) throw new Error(`Post-purge backup path escaped backup scope: ${target}`);
    try { const info = await lstat(target); if (info.isSymbolicLink()) throw new Error(`Refusing to overwrite symlinked post-purge backup: ${target}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const text = serializeBackup(state, nowUtc);
    const parsed = parseBackup(text);
    if (stateContainsTargetContent(parsed.state, ids, hashes)) throw new Error('Post-purge backup unexpectedly contains target content.');
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temp, text, 'utf8');
      await rename(temp, target);
    } catch (error) {
      try { await unlink(temp); } catch { /* temp absent or cleanup refused; keep the original error */ }
      throw error;
    }
    const written = parseBackup(await readFile(target, 'utf8'));
    if (stateContainsTargetContent(written.state, ids, hashes)) throw new Error('Written post-purge backup unexpectedly contains target content.');
    return { path: target, sha256: sha256Hex(text), checksumVerified: true };
  }
}
