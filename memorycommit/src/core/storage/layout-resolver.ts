import path from 'node:path';
import { DEFAULT_STORAGE_LAYOUT, type StorageLayoutConfig, type StorageRole } from '../types/storage-layout.js';

export type StorageEnv = Record<string, string | undefined>;

export class LegacyArchiveReadOnlyError extends Error {
  public readonly targetPath: string;

  constructor(targetPath: string, message?: string) {
    super(
      message ??
        `Legacy archive is read-only and append/write operations are blocked: ${targetPath}`,
    );
    this.name = 'LegacyArchiveReadOnlyError';
    this.targetPath = targetPath;
  }
}

export class StoragePathNotWritableError extends Error {
  public readonly targetPath: string;
  public readonly role: StorageRole | 'unknown';

  constructor(targetPath: string, role: StorageRole | 'unknown') {
    super(`Only the active store is writable; path is ${role}: ${targetPath}`);
    this.name = 'StoragePathNotWritableError';
    this.targetPath = targetPath;
    this.role = role;
  }
}

const WIN = path.win32;

export function resolveStorageLayout(env: StorageEnv = process.env): StorageLayoutConfig {
  const rootDir = (env.JJ_STORAGE_ROOT || DEFAULT_STORAGE_LAYOUT.rootDir).trim();
  const activeDir = (env.JJ_ACTIVE_DIR || WIN.join(rootDir, 'active')).trim();
  const legacyArchiveRoot = (env.JJ_LEGACY_ARCHIVE_ROOT || WIN.join(rootDir, 'legacy-archive')).trim();

  return {
    rootDir,
    activeDir,
    legacyArchiveRoot,
    legacyArchivePaths: {
      jingjingMemory: (env.JJ_LEGACY_JINGJING_DIR || WIN.join(legacyArchiveRoot, 'jingjing-memory')).trim(),
      bilibiliAiBot: (env.JJ_BILI_DATA_DIR || WIN.join(legacyArchiveRoot, 'bilibili_ai_bot')).trim(),
      companionPreShutdown: WIN.join(legacyArchiveRoot, 'companion-pre-shutdown'),
      companion946: WIN.join(legacyArchiveRoot, 'companion-946'),
      repoJingjingBackup02: WIN.join(legacyArchiveRoot, 'repo-jingjing-backup-02'),
      snapshots: WIN.join(legacyArchiveRoot, 'snapshots'),
    },
    readOnlyLegacyArchive: true,
  };
}

function normalizeWinPath(p: string): string {
  const resolved = WIN.resolve(p.replace(/\//g, '\\')).replace(/\\+$/, '');
  return resolved.toLowerCase();
}

export function isPathUnder(targetPath: string, baseDir: string): boolean {
  if (!targetPath.trim() || !baseDir.trim()) {
    return false;
  }
  const normTarget = normalizeWinPath(targetPath);
  const normBase = normalizeWinPath(baseDir);
  if (!normTarget || !normBase) {
    return false;
  }
  return normTarget === normBase || normTarget.startsWith(`${normBase}\\`);
}

export function classifyStorageRole(
  targetPath: string,
  layout: StorageLayoutConfig = resolveStorageLayout(),
): StorageRole | 'unknown' {
  if (isPathUnder(targetPath, layout.activeDir)) {
    return 'active';
  }
  if (isPathUnder(targetPath, layout.legacyArchiveRoot)) {
    return 'legacy-archive';
  }
  const allLegacyPaths = Object.values(layout.legacyArchivePaths);
  if (allLegacyPaths.some((p) => isPathUnder(targetPath, p))) {
    return 'legacy-archive';
  }
  return 'unknown';
}

/**
 * The legacy archive is strictly read-only. unknown paths are left to the
 * caller's own policy because this helper only guards archive mutability.
 */
export function assertWritableStoragePath(
  targetPath: string,
  layout: StorageLayoutConfig = resolveStorageLayout(),
): string {
  const role = classifyStorageRole(targetPath, layout);
  if (layout.readOnlyLegacyArchive && role === 'legacy-archive') {
    throw new LegacyArchiveReadOnlyError(targetPath);
  }
  return targetPath;
}

/** Use for live memory writes: only the active store may receive them. */
export function assertActiveStoragePath(
  targetPath: string,
  layout: StorageLayoutConfig = resolveStorageLayout(),
): string {
  const role = classifyStorageRole(targetPath, layout);
  if (role !== 'active') {
    throw new StoragePathNotWritableError(targetPath, role);
  }
  return targetPath;
}

export function assertLegacyArchivePath(
  targetPath: string,
  layout: StorageLayoutConfig = resolveStorageLayout(),
): string {
  if (classifyStorageRole(targetPath, layout) !== 'legacy-archive') {
    throw new Error(`Not inside the legacy archive: ${targetPath}`);
  }
  return targetPath;
}

export function activePath(layout: StorageLayoutConfig, ...segments: string[]): string {
  return assertActiveStoragePath(WIN.join(layout.activeDir, ...segments), layout);
}
