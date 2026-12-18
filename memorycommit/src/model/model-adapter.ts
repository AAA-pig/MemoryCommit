import type { JsonSchema } from '../adapters/local-model-client.js';

export type ModelMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ModelMessage {
  readonly role: ModelMessageRole;
  readonly content: string;
}

export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly responseFormat?: 'text' | 'json';
  readonly responseSchema?: JsonSchema;
  readonly taskLabel?: string;
}

export interface ModelCapabilities {
  readonly contextWindowTokens: number;
  readonly maxOutputTokens?: number;
  readonly supportsStructuredOutput: boolean;
}

export interface ModelHealth {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ModelResponse {
  readonly text: string;
  /** Validated JSON value when responseFormat is json. */
  readonly parsed?: unknown;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
}

export type ModelAdapterErrorCode =
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_TIMEOUT'
  | 'MODEL_PROVIDER_ERROR'
  | 'MODEL_INVALID_RESPONSE';

export class ModelAdapterError extends Error {
  constructor(readonly code: ModelAdapterErrorCode, message: string) {
    super(message);
    this.name = 'ModelAdapterError';
  }
}

export interface ModelCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Small stable port: a vendor adapter may never read or write memory storage. */
export interface ModelAdapter {
  readonly id: string;
  capabilities(): ModelCapabilities;
  health(): Promise<ModelHealth>;
  complete(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse>;
}

/** Reject with a typed timeout even if a buggy provider ignores AbortSignal. */
export async function completeWithTimeout(
  adapter: ModelAdapter,
  request: ModelRequest,
  timeoutMs: number,
): Promise<ModelResponse> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ModelAdapterError('MODEL_TIMEOUT', `Model call exceeded ${timeoutMs}ms.`));
    }, Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([adapter.complete(request, { signal: controller.signal, timeoutMs }), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface MockModelReply {
  readonly text: string;
  readonly parsed?: unknown;
  readonly delayMs?: number;
  readonly error?: { readonly code: ModelAdapterErrorCode; readonly message: string };
}

/** Deterministic model adapter for tests; no network access and no storage access. */
export class MockModelAdapter implements ModelAdapter {
  readonly id = 'mock-model';
  readonly requests: ModelRequest[] = [];
  private healthy = true;
  private readonly replies: MockModelReply[];

  constructor(replies: readonly MockModelReply[] = [], options: { readonly healthy?: boolean } = {}) {
    this.replies = [...replies];
    this.healthy = options.healthy ?? true;
  }

  setHealthy(healthy: boolean): void {
    this.healthy = healthy;
  }

  capabilities(): ModelCapabilities {
    return { contextWindowTokens: 32768, maxOutputTokens: 2048, supportsStructuredOutput: true };
  }

  async health(): Promise<ModelHealth> {
    return this.healthy ? { ok: true } : { ok: false, reason: 'mock model marked unhealthy' };
  }

  async complete(request: ModelRequest, options: ModelCallOptions = {}): Promise<ModelResponse> {
    this.requests.push(request);
    if (!this.healthy) throw new ModelAdapterError('MODEL_UNAVAILABLE', 'Mock model is unhealthy.');
    const reply = this.replies.shift();
    if (reply === undefined) throw new ModelAdapterError('MODEL_PROVIDER_ERROR', 'Mock model has no scripted reply.');
    if (reply.delayMs !== undefined && reply.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, reply.delayMs));
    }
    if (options.signal?.aborted === true) throw new ModelAdapterError('MODEL_TIMEOUT', 'Mock model call was aborted.');
    if (reply.error !== undefined) throw new ModelAdapterError(reply.error.code, reply.error.message);
    let parsed = reply.parsed;
    if (request.responseFormat === 'json' && parsed === undefined) {
      try { parsed = JSON.parse(reply.text); }
      catch { throw new ModelAdapterError('MODEL_INVALID_RESPONSE', 'Mock reply is not valid JSON.'); }
    }
    return {
      text: reply.text,
      ...(parsed !== undefined ? { parsed } : {}),
    };
  }
}
