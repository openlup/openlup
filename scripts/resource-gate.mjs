// Shared ai-resource-gate broker discovery and invocation builder.
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { env as processEnvironment } from 'node:process';

export const DEFAULT_QUEUE_TIMEOUT_SECONDS = 300;
export const DEFAULT_EXECUTION_TIMEOUT_SECONDS = 900;
export const LOW_MEMORY_THRESHOLD_BYTES = 16 * 1024 ** 3;

/**
 * Total host memory in bytes, honouring an optional positive finite
 * `OPENLUP_VITEST_TOTAL_MEM_BYTES` override for deterministic testing.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {() => number} [readTotalMem]
 * @returns {number}
 */
export function resolveVitestTotalMemBytes(env = processEnvironment, readTotalMem = totalmem) {
  const raw = env.OPENLUP_VITEST_TOTAL_MEM_BYTES?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return readTotalMem();
}

/**
 * Single owner for local Vitest worker capping when `CI !== "true"` and no
 * explicit worker pin is set. Hosts at or below 16 GiB RAM are capped at
 * 2 plain workers (or 25%, max 2 for coverage) to avoid swap thrashing.
 * @param {{
 *   env?: NodeJS.ProcessEnv;
 *   cores?: number;
 *   isCoverageRun?: boolean;
 *   highLoad?: boolean;
 *   heavyLaneActive?: boolean;
 *   totalMemBytes?: number;
 *   preservePercentDefault?: boolean;
 * }} [options]
 * @returns {string | undefined}
 */
export function resolveLocalVitestMaxWorkers({
  env = processEnvironment,
  cores = Math.max(1, availableParallelism()),
  isCoverageRun = false,
  highLoad = false,
  heavyLaneActive = false,
  totalMemBytes = resolveVitestTotalMemBytes(env),
  preservePercentDefault = false,
} = {}) {
  const explicit = env.VITEST_MAX_WORKERS || env.OPENLUP_VITEST_MAX_WORKERS;
  if (explicit) return explicit;
  if (env.CI === 'true') return undefined;
  const safeCores = Math.max(1, cores);
  const lowMem = totalMemBytes <= LOW_MEMORY_THRESHOLD_BYTES;
  if (preservePercentDefault && !lowMem) return '37.5%';
  if (isCoverageRun) {
    if (lowMem) return String(Math.max(1, Math.min(2, safeCores, Math.round(safeCores * 0.25))));
    return highLoad || heavyLaneActive ? '40%' : '50%';
  }
  const ungatedCap = Math.max(1, Math.min(safeCores, 6, Math.max(2, Math.round(safeCores * 0.375))));
  const effective = lowMem || highLoad || heavyLaneActive ? Math.min(ungatedCap, 2) : ungatedCap;
  return String(Math.max(1, effective));
}

const RESOURCE_PROFILE = /^[a-z][a-z0-9:-]{0,127}$/u;
const RESOURCE_LANE = /^[a-z][a-z0-9-]{0,63}$/u;

/** @param {string} candidate */
export function isExecutableFile(candidate) {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(candidate: string) => boolean} [checkExecutable]
 * @returns {string | null}
 */
export function findResourceGateBinary(env = processEnvironment, checkExecutable = isExecutableFile) {
  return (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map(directory => join(directory, 'ai-resource-gate'))
    .find(checkExecutable) ?? null;
}

/**
 * Decimal uint64 suffix prevents lane-keyword collisions inside the broker key.
 * @param {string} cwd
 * @returns {string}
 */
export function worktreeGateSuffix(cwd) {
  return createHash('sha256').update(resolve(cwd)).digest().readBigUInt64BE().toString(10);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isResourceGateBypassed(env = processEnvironment) {
  return env.CI === 'true' || env.AI_RESOURCE_GATE_ACTIVE === '1' || env.OPENLUP_DISABLE_RESOURCE_GATE === '1';
}

/**
 * @param {{
 *   cwd: string;
 *   profile: string;
 *   command: string;
 *   args?: readonly string[];
 *   lane?: string;
 *   queueTimeout?: number | null;
 *   executionTimeout?: number | null;
 *   env?: NodeJS.ProcessEnv;
 *   checkExecutable?: (candidate: string) => boolean;
 *   requireBroker?: boolean;
 * }} options
 * @returns {{ command: string; args: string[]; key: string } | null}
 */
export function resolveResourceGateInvocation({
  cwd,
  profile,
  command,
  args = [],
  lane,
  queueTimeout = DEFAULT_QUEUE_TIMEOUT_SECONDS,
  executionTimeout = DEFAULT_EXECUTION_TIMEOUT_SECONDS,
  env = processEnvironment,
  checkExecutable = isExecutableFile,
  requireBroker = false,
}) {
  if (typeof profile !== 'string' || !RESOURCE_PROFILE.test(profile)) {
    throw new Error('resource profile is invalid');
  }
  if (lane !== undefined && (typeof lane !== 'string' || !RESOURCE_LANE.test(lane))) {
    throw new Error('resource lane is invalid');
  }
  if (queueTimeout != null && (!Number.isSafeInteger(queueTimeout) || queueTimeout <= 0)) {
    throw new Error('resource queueTimeout must be a positive safe integer');
  }
  if (executionTimeout != null && (!Number.isSafeInteger(executionTimeout) || executionTimeout <= 0)) {
    throw new Error('resource executionTimeout must be a positive safe integer');
  }
  if (!requireBroker && isResourceGateBypassed(env)) {
    return null;
  }
  const broker = findResourceGateBinary(env, checkExecutable);
  if (!broker) {
    if (requireBroker) throw new Error('ai-resource-gate is unavailable');
    return null;
  }
  const key = `${profile}:wt${worktreeGateSuffix(cwd)}`;
  return {
    command: broker,
    args: [
      'run',
      '--wait',
      ...(lane ? ['--lane', lane] : []),
      ...(queueTimeout != null ? ['--queue-timeout', String(queueTimeout)] : []),
      ...(executionTimeout != null ? ['--execution-timeout', String(executionTimeout)] : []),
      key,
      '--',
      command,
      ...args,
    ],
    key,
  };
}
