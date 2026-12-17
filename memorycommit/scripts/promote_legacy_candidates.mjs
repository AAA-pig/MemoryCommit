#!/usr/bin/env node
import process from 'node:process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertWritableStoragePath,
  openMemoryCore,
  resolveStorageLayout,
  selectLegacyImportCandidateIds,
} from '../dist/index.js';

function parse(argv) {
  let statePath = '';
  let dryRun = false;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--state') statePath = argv[++i] || '';
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node scripts/promote_legacy_candidates.mjs --state <path> [--dry-run]');
      process.exit(0);
    } else throw new Error('unknown argument: ' + argv[i]);
  }
  if (!statePath) throw new Error('--state <path> is required');
  return { statePath: path.resolve(statePath), dryRun };
}

async function main() {
  const { statePath, dryRun } = parse(process.argv);
  assertWritableStoragePath(statePath, resolveStorageLayout());
  const core = await openMemoryCore(statePath);
  const selected = selectLegacyImportCandidateIds(core.readState());
  console.log('selected=' + selected.length);
  if (dryRun) {
    console.log('dry-run: no changes');
    return;
  }
  const result = await core.promoteCandidatesToActive(selected, 'owner-cli-batch-confirm', { pin: true });
  console.log('promoted=' + result.promotedIds.length + ' pinned=' + result.pinned + ' skipped=' + result.skipped.length);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
