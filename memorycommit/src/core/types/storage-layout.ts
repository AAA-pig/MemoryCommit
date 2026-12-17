export type StorageRole = 'active' | 'legacy-archive';

export interface StorageLayoutConfig {
  rootDir: string;
  activeDir: string;
  legacyArchiveRoot: string;
  legacyArchivePaths: {
    jingjingMemory: string;
    bilibiliAiBot: string;
    companionPreShutdown: string;
    companion946: string;
    repoJingjingBackup02: string;
    snapshots: string;
  };
  readOnlyLegacyArchive: true;
}

export const DEFAULT_STORAGE_LAYOUT: StorageLayoutConfig = {
  rootDir: 'D:\\jingjingMemory',
  activeDir: 'D:\\jingjingMemory\\active',
  legacyArchiveRoot: 'D:\\jingjingMemory\\legacy-archive',
  legacyArchivePaths: {
    jingjingMemory: 'D:\\jingjingMemory\\legacy-archive\\jingjing-memory',
    bilibiliAiBot: 'D:\\jingjingMemory\\legacy-archive\\bilibili_ai_bot',
    companionPreShutdown: 'D:\\jingjingMemory\\legacy-archive\\companion-pre-shutdown',
    companion946: 'D:\\jingjingMemory\\legacy-archive\\companion-946',
    repoJingjingBackup02: 'D:\\jingjingMemory\\legacy-archive\\repo-jingjing-backup-02',
    snapshots: 'D:\\jingjingMemory\\legacy-archive\\snapshots',
  },
  readOnlyLegacyArchive: true,
};
