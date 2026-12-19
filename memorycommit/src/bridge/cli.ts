#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { BridgeDispatcher } from './bridge.js';
import { ConversationArchive } from '../core/archive/conversation-archive.js';
import { resolveManagedArtifactScope } from '../core/store/managed-artifact-purge.js';
import { MemoryCore } from '../core/memory-core.js';
import { JsonFileStore } from '../core/store/db.js';
import { resolveStorageLayout } from '../core/storage/layout-resolver.js';
import { DEFAULT_POLICY } from '../core/policy.js';
import { DEFAULT_LOCAL_MODEL_TIMEOUT_MS, QwenLocalModelClient } from '../adapters/local-model-client.js';
import { parseTrustedModelEndpointAllowlist } from '../model/model-access-policy.js';

export interface BridgeCliOptions {
  readonly statePath: string;
  readonly endpoint?: string;
  readonly model?: string;
  readonly localTimeoutMs?: number;
  readonly trustedModelEndpoints: readonly string[];
}

export function parseBridgeArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): BridgeCliOptions {
  let statePath =
    env.JJ_MEMORY_TS_STATE && env.JJ_MEMORY_TS_STATE.trim()
      ? env.JJ_MEMORY_TS_STATE.trim()
      : path.join(resolveStorageLayout(env).activeDir, DEFAULT_POLICY.storage.stateFileName);
  let endpoint = env.JJ_MEMORY_TS_LOCAL_ENDPOINT?.trim() || undefined;
  let model = env.JJ_MEMORY_TS_LOCAL_MODEL?.trim() || undefined;
  const rawLocalTimeout = env.JJ_MEMORY_TS_LOCAL_TIMEOUT_MS?.trim();
  const parsedTimeout = rawLocalTimeout === undefined || rawLocalTimeout === '' ? NaN : Number(rawLocalTimeout);
  const localTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.floor(parsedTimeout)
    : DEFAULT_LOCAL_MODEL_TIMEOUT_MS;
  const trustedModelEndpoints = parseTrustedModelEndpointAllowlist(env.JJ_MEMORY_TS_TRUSTED_MODEL_ENDPOINTS);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--state' && next !== undefined) {
      statePath = next;
      i += 1;
    } else if (arg === '--endpoint' && next !== undefined) {
      endpoint = next;
      i += 1;
    } else if (arg === '--model' && next !== undefined) {
      model = next;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'memorycommit bridge (JSON lines on stdin/stdout)\n' +
          'usage: node cli.js [--state state.json] [--endpoint http://127.0.0.1:8080] [--model qwen2.5-3b-instruct]\n',
      );
      process.exit(0);
    }
  }

  return {
    statePath,
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(model !== undefined ? { model } : {}),
    localTimeoutMs,
    trustedModelEndpoints,
  };
}

async function main(): Promise<void> {
  const options = parseBridgeArgs(process.argv.slice(2));
  const store = await JsonFileStore.open(options.statePath);
  const localModel = options.endpoint
    ? new QwenLocalModelClient({
        endpoint: options.endpoint,
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.localTimeoutMs !== undefined ? { timeoutMs: options.localTimeoutMs } : {}),
      })
    : undefined;
  const archive = new ConversationArchive(path.join(path.dirname(options.statePath), 'conversation-archive.jsonl'), store.storageLayout);
  const managedArtifactScope = resolveManagedArtifactScope(options.statePath, process.env, store.storageLayout);
  const dreamingCandidates = options.endpoint === undefined
    ? []
    : [{
        modelId: options.model ?? 'qwen2.5-3b-instruct',
        configuredEndpoint: options.endpoint,
        actualRequestUrl: `${options.endpoint.replace(/\/+$/, '')}/v1/chat/completions`,
      }];
  const core = new MemoryCore({
    store,
    archive,
    managedArtifactScope,
    ...(localModel !== undefined ? { localModel } : {}),
    dreamingModelRouting: {
      candidates: dreamingCandidates,
      trustedEndpoints: options.trustedModelEndpoints,
    },
  });
  const dispatcher = new BridgeDispatcher(core, options.statePath, archive, { trustedModelEndpoints: options.trustedModelEndpoints });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({
          id: null,
          ok: false,
          error: { code: 'BAD_JSON', message: error instanceof Error ? error.message : String(error) },
        })}\n`,
      );
      continue;
    }
    const response = await dispatcher.handle(request);
    process.stdout.write(`${JSON.stringify(response)}\n`);
    if (dispatcher.isShutdownRequested()) {
      rl.close();
      break;
    }
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
