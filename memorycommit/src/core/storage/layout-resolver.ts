import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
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

export class StoragePathResolutionError extends Error {
  public readonly targetPath: string;

  constructor(targetPath: string, message: string) {
    super(`Cannot physically verify storage path ${targetPath}: ${message}`);
    this.name = 'StoragePathResolutionError';
    this.targetPath = targetPath;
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

/**
 * Resolve an existing path (or the nearest existing ancestor plus the remaining
 * components) through the filesystem. This is what prevents a parent Junction
 * or symlink from making a lexical path look writable while writes land in the
 * sealed legacy archive. Missing paths are validated via their real ancestor;
 * dangling symlinks and inaccessible components fail closed.
 */
export function resolvePhysicalPath(targetPath: string): string {
  if (!targetPath.trim()) throw new StoragePathResolutionError(targetPath, 'empty path');
  let candidate = path.resolve(targetPath);
  const missing: string[] = [];
  for (let i = 0; i < 512; i += 1) {
    try {
      lstatSync(candidate);
      try {
        const actual = realpathSync.native(candidate);
        return path.join(actual, ...missing);
      } catch (error) {
        throw new StoragePathResolutionError(targetPath, error instanceof Error ? error.message : String(error));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (error instanceof StoragePathResolutionError) throw error;
        throw new StoragePathResolutionError(targetPath, error instanceof Error ? error.message : String(error));
      }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) throw new StoragePathResolutionError(targetPath, 'no existing ancestor');
    missing.unshift(path.basename(candidate));
    candidate = parent;
  }
  throw new StoragePathResolutionError(targetPath, 'too many missing path components');
}

function canonicalComparePath(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPhysicalPathUnder(targetPath: string, baseDir: string): boolean {
  const relative = path.relative(canonicalComparePath(baseDir), canonicalComparePath(targetPath));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function storageLayoutsEqual(a: StorageLayoutConfig, b: StorageLayoutConfig): boolean {
  if (a.readOnlyLegacyArchive !== b.readOnlyLegacyArchive) return false;
  if (canonicalComparePath(a.rootDir) !== canonicalComparePath(b.rootDir)) return false;
  if (canonicalComparePath(a.activeDir) !== canonicalComparePath(b.activeDir)) return false;
  if (canonicalComparePath(a.legacyArchiveRoot) !== canonicalComparePath(b.legacyArchiveRoot)) return false;
  const keys = Object.keys(DEFAULT_STORAGE_LAYOUT.legacyArchivePaths) as Array<keyof StorageLayoutConfig['legacyArchivePaths']>;
  return keys.every((key) => canonicalComparePath(a.legacyArchivePaths[key]) === canonicalComparePath(b.legacyArchivePaths[key]));
}

/** Freeze a resolved layout so a persistent Store's authority cannot be mutated by callers. */
export function freezeStorageLayout(layout: StorageLayoutConfig): StorageLayoutConfig {
  return Object.freeze({
    ...layout,
    legacyArchivePaths: Object.freeze({ ...layout.legacyArchivePaths }),
  }) as StorageLayoutConfig;
}

function hasSealedLegacySegment(actualPath: string): boolean {
  return canonicalComparePath(actualPath)
    .split(/[\\/]+/)
    .some((segment) => segment === 'legacy-archive');
}

export function classifyStorageRole(
  targetPath: string,
  layout: StorageLayoutConfig = resolveStorageLayout(),
): StorageRole | 'unknown' {
  const actual = resolvePhysicalPath(targetPath);
  if (hasSealedLegacySegment(actual)) {
    // Defense in depth for a root-wide alias: the configured legacy root itself
    // is derived through that alias, so the canonical destination carries the
    // sealed directory name while the configured root is the aliased legacy
    // root. Ordinary unrelated directories with a similar name are unaffected.
    const actualRoot = resolvePhysicalPath(layout.rootDir);
    if (hasSealedLegacySegment(actualRoot)) return 'legacy-archive';
  }
  // Legacy takes precedence: a configured activeDir might itself be an alias
  // that resolves inside the sealed archive.
  const legacyRoots = [
    ...Object.values(DEFAULT_STORAGE_LAYOUT.legacyArchivePaths),
    DEFAULT_STORAGE_LAYOUT.legacyArchiveRoot,
    layout.legacyArchiveRoot,
    ...Object.values(layout.legacyArchivePaths),
  ];
  if (legacyRoots.some((root) => isPhysicalPathUnder(actual, resolvePhysicalPath(root)))) {
    return 'legacy-archive';
  }
  if (isPhysicalPathUnder(actual, resolvePhysicalPath(layout.activeDir))) {
    return 'active';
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
