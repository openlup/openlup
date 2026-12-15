import type { OutboxDispatchConfig } from "./contracts.js";
const CONFIG_BOUNDS = {
  batchSize: { env: "COMMERCE_OUTBOX_DISPATCH_BATCH_SIZE", def: 25, min: 1, max: 100 },
  maxAttempts: { env: "COMMERCE_OUTBOX_DISPATCH_MAX_ATTEMPTS", def: 8, min: 1, max: 20 },
  visibilitySeconds: {
    env: "COMMERCE_OUTBOX_DISPATCH_VISIBILITY_SECONDS",
    def: 300,
    min: 300,
    max: 3600,
  },
  backoffBaseSeconds: { env: "COMMERCE_OUTBOX_DISPATCH_BACKOFF_BASE_SECONDS", def: 60, min: 5, max: 3600 },
  backoffCapSeconds: { env: "COMMERCE_OUTBOX_DISPATCH_BACKOFF_CAP_SECONDS", def: 3600, min: 5, max: 86_400 },
  snoozeSeconds: { env: "COMMERCE_OUTBOX_DISPATCH_SNOOZE_SECONDS", def: 300, min: 60, max: 3600 },
  maxSnoozes: { env: "COMMERCE_OUTBOX_DISPATCH_MAX_SNOOZES", def: 48, min: 1, max: 1000 },
  // Max keeps a >= 15s tail under the cron's hard kill: drain stop + in-flight
  // handler + marks + queue stats + finishJobRun must all fit after the budget.
  softBudgetMs: {
    env: "COMMERCE_OUTBOX_DISPATCH_SOFT_BUDGET_MS",
    def: 40_000,
    min: 5000,
    max: 60 * 1000 - 15_000,
  },
} as const;

function readBoundedInt(
  env: Record<string, string | undefined>,
  bound: { env: string; def: number; min: number; max: number },
): number {
  const raw = env[bound.env];
  if (raw === undefined || raw.trim() === "") return bound.def;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    console.warn(`[outbox-dispatch] invalid ${bound.env}=${raw}; using default ${bound.def}`);
    return bound.def;
  }
  const clamped = Math.min(Math.max(parsed, bound.min), bound.max);
  if (clamped !== parsed) {
    console.warn(`[outbox-dispatch] ${bound.env}=${parsed} clamped to ${clamped}`);
  }
  return clamped;
}

/**
 * Read bounded dispatch settings from an environment-like record. Setting names
 * use `prefix` plus the per-setting suffix; the default prefix is
 * `COMMERCE_OUTBOX_DISPATCH_`. Missing or blank values use defaults; other
 * values use base-10 `parseInt`, non-finite parses use defaults, and parsed
 * values are clamped to their configured bounds. A backoff cap below the base
 * is raised to the base. `validateScheduledConfig` separately checks
 * host-dependent scheduled limits. See `src/config.ts` for setting suffixes,
 * numeric defaults and bounds.
 */
export function readOutboxDispatchConfig(
  env: Record<string, string | undefined>,
  prefix = "COMMERCE_OUTBOX_DISPATCH_",
): OutboxDispatchConfig {
  const bounds = Object.fromEntries(Object.entries(CONFIG_BOUNDS).map(([key, bound]) => [key, { ...bound, env: prefix + bound.env.slice("COMMERCE_OUTBOX_DISPATCH_".length) }])) as typeof CONFIG_BOUNDS;
  const config: OutboxDispatchConfig = {
    batchSize: readBoundedInt(env, bounds.batchSize),
    maxAttempts: readBoundedInt(env, bounds.maxAttempts),
    visibilitySeconds: readBoundedInt(env, bounds.visibilitySeconds),
    backoffBaseSeconds: readBoundedInt(env, bounds.backoffBaseSeconds),
    backoffCapSeconds: readBoundedInt(env, bounds.backoffCapSeconds),
    snoozeSeconds: readBoundedInt(env, bounds.snoozeSeconds),
    maxSnoozes: readBoundedInt(env, bounds.maxSnoozes),
    softBudgetMs: readBoundedInt(env, bounds.softBudgetMs),
  };
  if (config.backoffCapSeconds < config.backoffBaseSeconds) {
    console.warn(
      `[outbox-dispatch] backoff cap ${config.backoffCapSeconds}s below base ${config.backoffBaseSeconds}s; raising cap to base`,
    );
    config.backoffCapSeconds = config.backoffBaseSeconds;
  }
  return config;
}

const RUNTIME_OVERRIDE_KEYS = new Set([
  "batchSize",
  "maxEventsPerRun",
  "maxAttempts",
  "visibilitySeconds",
  "backoffBaseSeconds",
  "backoffCapSeconds",
  "snoozeSeconds",
  "maxSnoozes",
  "softBudgetMs",
  "snoozeScope",
]);

function mergeRuntimeConfig(
  base: OutboxDispatchConfig,
  runtimeConfig: Readonly<Record<string, unknown>> | undefined,
): OutboxDispatchConfig {
  if (runtimeConfig === undefined) return { ...base };
  if (typeof runtimeConfig !== "object" || runtimeConfig === null || Array.isArray(runtimeConfig)) {
    throw new Error("@openlup/outbox: runtimeConfig: expected plain object");
  }
  const merged: OutboxDispatchConfig = { ...base };
  for (const [key, value] of Object.entries(runtimeConfig)) {
    if (!RUNTIME_OVERRIDE_KEYS.has(key)) {
      throw new Error(`@openlup/outbox: runtimeConfig.${key}: unsupported runtime config override`);
    }
    if (value !== undefined) {
      (merged as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

function validateMaxEventsPerRun(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 10000)) {
    throw new Error("@openlup/outbox: maxEventsPerRun: use an integer in 1–10000");
  }
}

/** @experimental Resolve an immutable per-run dispatch config copy by validating runtime overrides before the first scheduled effect. */
export function resolveOutboxRunConfig(
  base: OutboxDispatchConfig,
  runtimeConfig: Readonly<Record<string, unknown>> | undefined,
  hostLimitSeconds: number,
  timeouts: readonly number[],
): Readonly<OutboxDispatchConfig> {
  const merged = mergeRuntimeConfig(base, runtimeConfig);
  validateScheduledConfig(merged, hostLimitSeconds, timeouts);
  return Object.freeze(merged);
}

/** @experimental Resolve an immutable per-run immediate drain config copy by validating runtime overrides before the first claim. */
export function resolveImmediateRunConfig(
  base: OutboxDispatchConfig,
  runtimeConfig: Readonly<Record<string, unknown>> | undefined,
): Readonly<OutboxDispatchConfig> {
  if (runtimeConfig === undefined) {
    validateMaxEventsPerRun(base.maxEventsPerRun);
    return Object.freeze({ ...base });
  }
  const merged = mergeRuntimeConfig(base, runtimeConfig);
  const fail = (key: string, fix: string): never => { throw new Error(`@openlup/outbox: ${key}: ${fix}`); };
  const immediateBounds: Record<keyof typeof CONFIG_BOUNDS, { min: number; max: number }> = {
    batchSize: { min: 1, max: 100 },
    maxAttempts: { min: 1, max: 20 },
    visibilitySeconds: { min: 1, max: 3600 },
    backoffBaseSeconds: { min: 1, max: 3600 },
    backoffCapSeconds: { min: 1, max: 86_400 },
    snoozeSeconds: { min: 1, max: 3600 },
    maxSnoozes: { min: 1, max: 1000 },
    softBudgetMs: { min: 0, max: 600_000 },
  };
  for (const [key, range] of Object.entries(immediateBounds)) {
    const value = merged[key as keyof typeof immediateBounds];
    if (!Number.isInteger(value) || value < range.min || value > range.max) {
      fail(key, `use an integer in ${range.min}–${range.max}`);
    }
  }
  validateMaxEventsPerRun(merged.maxEventsPerRun);
  if (merged.snoozeScope !== undefined && merged.snoozeScope !== "all" && merged.snoozeScope !== "event_type") {
    fail("snoozeScope", 'use "all" or "event_type"');
  }
  if (merged.backoffCapSeconds < merged.backoffBaseSeconds) fail("backoffCapSeconds", "keep cap at least the base delay");
  return Object.freeze(merged);
}

/** @beta Scheduled configuration is stricter than the bare immediate worker. */
export function validateScheduledConfig(config: OutboxDispatchConfig, hostLimitSeconds: number, timeouts: readonly number[]): void {
  const fail = (key: string, fix: string): never => { throw new Error(`@openlup/outbox: ${key}: ${fix}`); };
  if (!Number.isFinite(hostLimitSeconds) || hostLimitSeconds < 20 || hostLimitSeconds > 720) fail("hostLimitSeconds", "use 20–720 seconds");
  for (const [key, bound] of Object.entries(CONFIG_BOUNDS)) {
    const value = config[key as keyof typeof CONFIG_BOUNDS];
    const min = key === "visibilitySeconds" ? Math.min(5 * hostLimitSeconds, 3600) : bound.min;
    const max = key === "softBudgetMs" ? hostLimitSeconds * 1000 - 15000 : bound.max;
    if (!Number.isInteger(value) || value < min || value > max) fail(key, `use an integer in ${min}–${max}`);
  }
  validateMaxEventsPerRun(config.maxEventsPerRun);
  if (config.snoozeScope !== undefined && config.snoozeScope !== "all" && config.snoozeScope !== "event_type") {
    fail("snoozeScope", 'use "all" or "event_type"');
  }
  if (config.backoffCapSeconds < config.backoffBaseSeconds) fail("backoffCapSeconds", "keep cap at least the base delay");
  for (const timeout of timeouts) if (!Number.isFinite(timeout) || timeout <= 0 || timeout + 2000 > config.softBudgetMs) fail("handler.timeoutMs", "fit the effective timeout plus 2000 ms mark margin in the budget");
}
