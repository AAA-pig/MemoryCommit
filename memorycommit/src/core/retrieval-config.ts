import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RETRIEVAL_CONFIG_SCHEMA = 'memorycommit-retrieval-injection/v1';
export const RETRIEVAL_CONFIG_VERSION = 1;

export interface RetrievalParameters {
  readonly min_score_threshold: number;
  readonly half_life_days: number;
  readonly half_life_access_boost: number;
  readonly max_half_life_factor: number;
}

export interface InjectionParameters {
  readonly slots: number;
  readonly max_chars: number;
  readonly max_item_chars: number;
  readonly cooldown_minutes: number;
}

export interface RetrievalInjectionConfigV1 {
  readonly schema: typeof RETRIEVAL_CONFIG_SCHEMA;
  readonly version: typeof RETRIEVAL_CONFIG_VERSION;
  readonly status: 'frozen';
  readonly retrieval: RetrievalParameters;
  readonly injection: InjectionParameters;
}

export interface RetrievalConfigOverrides {
  readonly retrieval?: Partial<RetrievalParameters>;
  readonly injection?: Partial<InjectionParameters>;
}

export interface ResolveRetrievalConfigOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly configPath?: string;
  readonly overrides?: RetrievalConfigOverrides;
}

export class RetrievalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetrievalConfigError';
  }
}

const DEFAULT_RETRIEVAL: RetrievalParameters = {
  min_score_threshold: 0,
  half_life_days: 30,
  half_life_access_boost: 0.5,
  max_half_life_factor: 5,
};
const DEFAULT_INJECTION: InjectionParameters = {
  slots: 4,
  max_chars: 420,
  max_item_chars: 80,
  cooldown_minutes: 25,
};

export const RETRIEVAL_INJECTION_DEFAULTS: RetrievalInjectionConfigV1 = Object.freeze({
  schema: RETRIEVAL_CONFIG_SCHEMA,
  version: RETRIEVAL_CONFIG_VERSION,
  status: 'frozen',
  retrieval: Object.freeze({ ...DEFAULT_RETRIEVAL }),
  injection: Object.freeze({ ...DEFAULT_INJECTION }),
});

export const DEFAULT_RETRIEVAL_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'retrieval-injection.v1.json',
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw new RetrievalConfigError(`${label} has unknown or missing keys.`);
  }
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new RetrievalConfigError(`${label} must be a finite number.`);
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  const n = finiteNumber(value, label);
  if (!Number.isInteger(n) || n < 1) throw new RetrievalConfigError(`${label} must be a positive integer.`);
  return n;
}

export function validateRetrievalConfig(value: unknown): RetrievalInjectionConfigV1 {
  if (!isRecord(value)) throw new RetrievalConfigError('Retrieval config must be a JSON object.');
  assertExactKeys(value, ['schema', 'version', 'status', 'retrieval', 'injection'], 'Retrieval config');
  if (value.schema !== RETRIEVAL_CONFIG_SCHEMA) throw new RetrievalConfigError('Unsupported retrieval config schema.');
  if (value.version !== RETRIEVAL_CONFIG_VERSION) throw new RetrievalConfigError('Unsupported retrieval config version.');
  if (value.status !== 'frozen') throw new RetrievalConfigError('Retrieval config status must be frozen before tuning.');
  if (!isRecord(value.retrieval) || !isRecord(value.injection)) throw new RetrievalConfigError('Retrieval config needs retrieval and injection sections.');
  assertExactKeys(value.retrieval, ['min_score_threshold', 'half_life_days', 'half_life_access_boost', 'max_half_life_factor'], 'retrieval');
  assertExactKeys(value.injection, ['slots', 'max_chars', 'max_item_chars', 'cooldown_minutes'], 'injection');
  const retrieval = value.retrieval;
  const minScoreThreshold = finiteNumber(retrieval.min_score_threshold, 'min_score_threshold');
  if (minScoreThreshold < 0) throw new RetrievalConfigError('min_score_threshold must be >= 0.');
  const halfLifeDays = finiteNumber(retrieval.half_life_days, 'half_life_days');
  if (halfLifeDays <= 0) throw new RetrievalConfigError('half_life_days must be > 0.');
  const accessBoost = finiteNumber(retrieval.half_life_access_boost, 'half_life_access_boost');
  if (accessBoost < 0) throw new RetrievalConfigError('half_life_access_boost must be >= 0.');
  const maxFactor = finiteNumber(retrieval.max_half_life_factor, 'max_half_life_factor');
  if (maxFactor < 1) throw new RetrievalConfigError('max_half_life_factor must be >= 1.');
  const injection = value.injection;
  const cooldown = finiteNumber(injection.cooldown_minutes, 'cooldown_minutes');
  if (cooldown < 0) throw new RetrievalConfigError('cooldown_minutes must be >= 0.');
  const validated: RetrievalInjectionConfigV1 = {
    schema: RETRIEVAL_CONFIG_SCHEMA,
    version: RETRIEVAL_CONFIG_VERSION,
    status: 'frozen',
    retrieval: Object.freeze({
      min_score_threshold: minScoreThreshold,
      half_life_days: halfLifeDays,
      half_life_access_boost: accessBoost,
      max_half_life_factor: maxFactor,
    }),
    injection: Object.freeze({
      slots: positiveInteger(injection.slots, 'slots'),
      max_chars: positiveInteger(injection.max_chars, 'max_chars'),
      max_item_chars: positiveInteger(injection.max_item_chars, 'max_item_chars'),
      cooldown_minutes: cooldown,
    }),
  };
  return Object.freeze(validated);
}

function numberFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new RetrievalConfigError(`${name} must be a finite number.`);
  return parsed;
}

function applyEnvironment(config: RetrievalInjectionConfigV1, env: NodeJS.ProcessEnv): RetrievalInjectionConfigV1 {
  return validateRetrievalConfig({
    ...config,
    retrieval: {
      ...config.retrieval,
      ...(env.JJ_MEMORY_MIN_SCORE_THRESHOLD !== undefined ? { min_score_threshold: numberFromEnv(env, 'JJ_MEMORY_MIN_SCORE_THRESHOLD', config.retrieval.min_score_threshold) } : {}),
      ...(env.JJ_MEMORY_HALF_LIFE_DAYS !== undefined ? { half_life_days: numberFromEnv(env, 'JJ_MEMORY_HALF_LIFE_DAYS', config.retrieval.half_life_days) } : {}),
      ...(env.JJ_MEMORY_HALF_LIFE_ACCESS_BOOST !== undefined ? { half_life_access_boost: numberFromEnv(env, 'JJ_MEMORY_HALF_LIFE_ACCESS_BOOST', config.retrieval.half_life_access_boost) } : {}),
      ...(env.JJ_MEMORY_MAX_HALF_LIFE_FACTOR !== undefined ? { max_half_life_factor: numberFromEnv(env, 'JJ_MEMORY_MAX_HALF_LIFE_FACTOR', config.retrieval.max_half_life_factor) } : {}),
    },
    injection: {
      ...config.injection,
      ...(env.JJ_MEMORY_INJECT_SLOTS !== undefined ? { slots: numberFromEnv(env, 'JJ_MEMORY_INJECT_SLOTS', config.injection.slots) } : {}),
      ...(env.JJ_MEMORY_INJECT_MAX_CHARS !== undefined ? { max_chars: numberFromEnv(env, 'JJ_MEMORY_INJECT_MAX_CHARS', config.injection.max_chars) } : {}),
      ...(env.JJ_MEMORY_INJECT_MAX_ITEM_CHARS !== undefined ? { max_item_chars: numberFromEnv(env, 'JJ_MEMORY_INJECT_MAX_ITEM_CHARS', config.injection.max_item_chars) } : {}),
      ...(env.JJ_MEMORY_INJECT_COOLDOWN_MINUTES !== undefined ? { cooldown_minutes: numberFromEnv(env, 'JJ_MEMORY_INJECT_COOLDOWN_MINUTES', config.injection.cooldown_minutes) } : {}),
    },
  });
}

export function parseRetrievalConfig(text: string): RetrievalInjectionConfigV1 {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch { throw new RetrievalConfigError('Retrieval config is not valid JSON.'); }
  return validateRetrievalConfig(raw);
}

/** Precedence: frozen config file < JJ_MEMORY_* env overrides < explicit code overrides. */
export function resolveRetrievalConfig(options: ResolveRetrievalConfigOptions = {}): RetrievalInjectionConfigV1 {
  const env = options.env ?? process.env;
  const configured = env.JJ_MEMORY_RETRIEVAL_CONFIG?.trim();
  const configPath = options.configPath !== undefined ? path.resolve(options.configPath) : configured ? path.resolve(configured) : DEFAULT_RETRIEVAL_CONFIG_PATH;
  let text: string;
  try { text = readFileSync(configPath, 'utf8'); }
  catch { throw new RetrievalConfigError(`Retrieval config is unreadable: ${configPath}`); }
  const fromFile = applyEnvironment(parseRetrievalConfig(text), env);
  if (options.overrides === undefined) return fromFile;
  return validateRetrievalConfig({
    ...fromFile,
    retrieval: { ...fromFile.retrieval, ...(options.overrides.retrieval ?? {}) },
    injection: { ...fromFile.injection, ...(options.overrides.injection ?? {}) },
  });
}
