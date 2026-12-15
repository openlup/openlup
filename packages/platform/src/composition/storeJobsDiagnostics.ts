import {
  computeUtcCronStats,
  parseUtcCron,
  safeCronExpressionFromCadenceSeconds,
} from "./cronSchedule.js";
import type { StoreJobProjectedEntry, StoreJobsComposition } from "./storeJobs.js";

/** Actionable diagnostic finding following OpenLup's `Observed -> Cause -> Fix -> Recheck` contract. @experimental */
export interface JobHealthFinding {
  readonly severity: "error" | "warning" | "info";
  readonly code:
    | "cron_cadence_quantized"
    | "cron_cadence_unsupported"
    | "job_constraint_max_gap_exceeded"
    | "job_constraint_host_margin_exceeded"
    | "job_runtime_identity_unseeded"
    | "job_runtime_identity_mismatch"
    | "job_runtime_identity_ambiguous"
    | "job_code_locked_override_detected"
    | "job_paused"
    | "job_binding_missing"
    | "job_proof_missing"
    | "job_last_run_failed"
    | (string & {});
  readonly instanceKey?: string;
  readonly observed: string;
  readonly cause: string;
  readonly fix: string;
  readonly recheck: string;
}

/** Single HTTP cron manifest row derived from composed store jobs. @experimental */
export interface CronManifestEntry {
  readonly instanceKey: string;
  readonly path: string;
  readonly schedule: string;
  readonly declaredIntervalSeconds: number;
  readonly effectiveIntervalSeconds: number;
  readonly quantizedFromSeconds: number | null;
}

/** Options controlling cron projection fidelity vs strict divisibility refusal. @experimental */
export interface ProjectCronManifestOptions {
  readonly tickGranularitySeconds?: number;
  readonly strictCron?: boolean;
}

/** Projected cron manifest paired with quantization and SQL-constraint findings. @experimental */
export interface CronManifestProjection {
  readonly ok: boolean;
  readonly tickGranularitySeconds: number;
  readonly crons: readonly CronManifestEntry[];
  readonly findings: readonly JobHealthFinding[];
}

/** Runtime and harness observation for one job instance passed to `evaluateJobHealth`. @experimental */
export interface StoreJobHealthObservation {
  readonly bound?: boolean;
  readonly proven?: boolean;
  readonly lastSuccessAt?: string | null;
  readonly lastStatus?: "success" | "failed" | "skipped" | "running" | "disabled" | "unknown";
  readonly isRunning?: boolean;
  readonly estimatedRunDurationSeconds?: number;
  readonly queueDelaySeconds?: number;
  readonly jobTimeoutSeconds?: number;
  readonly pausedUntil?: string | null;
  readonly hasActiveDbOverride?: boolean;
}

/** Inputs to `evaluateJobHealth`. @experimental */
export interface EvaluateJobHealthInput {
  readonly composition: StoreJobsComposition;
  readonly asOf: string;
  readonly runnerMode: "http-cron" | "worker" | "none";
  readonly tickGranularitySeconds?: number;
  readonly hostTimeoutBudgetSeconds?: number;
  readonly runtimeIdentityStatus?: "matched" | "unseeded" | "mismatch" | "ambiguous" | "unknown";
  readonly observations?: Readonly<Record<string, StoreJobHealthObservation>>;
}

/** Three honest readiness levels for one job instance. @experimental */
export interface JobHealthEntry {
  readonly instanceKey: string;
  readonly supported: "met" | "unmet";
  readonly bound: "met" | "unmet" | "unknown";
  readonly proven: "met" | "unmet" | "unknown";
  readonly effectiveIntervalSeconds: number;
  readonly projectedMaxGapSeconds: number;
  readonly observedGapSeconds: number | null;
  readonly paused: boolean;
  readonly running: boolean;
}

/** Aggregate health and readiness report across a composed store's background jobs. @experimental */
export interface JobHealthReport {
  readonly ok: boolean;
  readonly status: "healthy" | "degraded" | "unhealthy";
  readonly definitionDigest: string;
  readonly runnerMode: "http-cron" | "worker" | "none";
  readonly runtimeIdentityStatus: "matched" | "unseeded" | "mismatch" | "ambiguous" | "unknown";
  readonly jobs: readonly JobHealthEntry[];
  readonly findings: readonly JobHealthFinding[];
}

function effectiveScheduleGap(
  job: StoreJobProjectedEntry,
  runnerMode: "http-cron" | "worker" | "none",
  tickGranularitySeconds: number,
): {
  readonly schedule: string;
  readonly declaredIntervalSeconds: number;
  readonly effectiveIntervalSeconds: number;
  readonly quantizedFromSeconds: number | null;
  readonly exactCronSupported: boolean;
} {
  if (job.schedule.kind === "cron") {
    const parsed = parseUtcCron(job.schedule.expression);
    const stats = computeUtcCronStats(parsed);
    return {
      schedule: parsed.expression,
      declaredIntervalSeconds: stats.minimumIntervalSeconds,
      effectiveIntervalSeconds: stats.maximumGapSeconds,
      quantizedFromSeconds: null,
      exactCronSupported: true,
    };
  }
  const declared = job.schedule.seconds;
  if (runnerMode === "worker") {
    return {
      schedule: job.effectiveCronExpression,
      declaredIntervalSeconds: declared,
      effectiveIntervalSeconds: declared,
      quantizedFromSeconds: null,
      exactCronSupported: true,
    };
  }
  const quantized = Math.ceil(declared / tickGranularitySeconds) * tickGranularitySeconds;
  const exactCron = safeCronExpressionFromCadenceSeconds(quantized);
  const schedule = exactCron ?? "* * * * *";
  // With a 60s HTTP tick and a >60s min interval gate (e.g. 90s), the second tick at 60s skips and fires at 120s.
  return {
    schedule,
    declaredIntervalSeconds: declared,
    effectiveIntervalSeconds: quantized,
    quantizedFromSeconds: quantized !== declared ? declared : null,
    exactCronSupported: exactCron !== undefined,
  };
}

function assertNonNegativeFinite(value: number | undefined, fallback: number, errorCode: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(errorCode);
  return value;
}

function unsupportedCronFinding(job: StoreJobProjectedEntry, declared: number, quantized: number, tick: number, recheck: string): JobHealthFinding {
  return {
    severity: "error",
    code: "cron_cadence_unsupported",
    instanceKey: job.instanceKey,
    observed: `${job.instanceKey} cadence ${declared}s (quantized=${quantized}s under ${tick}s HTTP tick) has no exact 5-field UTC cron expression and fell back to "* * * * *".`,
    cause: "Standard 5-field UTC cron only expresses exact divisors of 60 minutes or 24 hours; non-divisor cadences >= 60s cannot be represented accurately by a crontab.",
    fix: `Replace ${job.instanceKey} cadence with an explicit cron expression or divisor of 60s/60m/24h, or switch runnerMode to worker.`,
    recheck: `Rerun \`${recheck}\` after updating the schedule or runnerMode.`,
  };
}

/**
 * Project declarative HTTP cron entries from a composed store's jobs, explicitly accounting
 * for tick quantization (such as a `90 s` starter interval reaching `120 s` on a `60 s` cron tick)
 * and SQL `max_success_gap_seconds` constraints.
 *
 * @experimental
 */
export function projectCronManifest(
  composition: StoreJobsComposition,
  options?: ProjectCronManifestOptions,
): CronManifestProjection {
  const tick = options?.tickGranularitySeconds ?? 60;
  if (!Number.isInteger(tick) || tick < 1) {
    throw new Error(`store_jobs_tick_granularity_invalid:${tick}`);
  }
  const findings: JobHealthFinding[] = [];
  const crons: CronManifestEntry[] = [];

  for (const job of composition.projection.jobs) {
    if (options?.strictCron && job.schedule.kind === "cadence_seconds" && !safeCronExpressionFromCadenceSeconds(job.schedule.seconds)) {
      throw new Error(`store_jobs_cron_cadence_unsupported:${job.instanceKey}:${job.schedule.seconds}`);
    }
    const gap = effectiveScheduleGap(job, "http-cron", tick);
    if (!gap.exactCronSupported) {
      findings.push(
        unsupportedCronFinding(job, gap.declaredIntervalSeconds, gap.effectiveIntervalSeconds, tick, "projectCronManifest"),
      );
    }
    if (gap.quantizedFromSeconds !== null) {
      findings.push({
        severity: "warning",
        code: "cron_cadence_quantized",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} declares a ${gap.quantizedFromSeconds}s interval under a ${tick}s HTTP cron tick, resulting in a ${gap.effectiveIntervalSeconds}s effective interval.`,
        cause: "Sub-minute or non-divisor cadences skip intermediate cron ticks when hosted on discrete minute-granularity HTTP cron clocks.",
        fix: `Keep the quantized ${gap.effectiveIntervalSeconds}s worst-case cadence in SLO checks, run a worker profile, or choose a cron divisor of 60s/60m.`,
        recheck: "Rerun `projectCronManifest` after adjusting cadence or switching runner mode.",
      });
    }
    for (const constraint of job.constraints) {
      if (constraint.kind === "max_success_gap_seconds" && gap.effectiveIntervalSeconds > constraint.maxSeconds) {
        findings.push({
          severity: "error",
          code: "job_constraint_max_gap_exceeded",
          instanceKey: job.instanceKey,
          observed: `${job.instanceKey} effective interval (${gap.effectiveIntervalSeconds}s) exceeds ${constraint.source} limit (${constraint.maxSeconds}s).`,
          cause: constraint.reason,
          fix: `Tighten ${job.instanceKey} schedule to <= ${constraint.maxSeconds}s so dependent checks remain green.`,
          recheck: "Rerun `projectCronManifest` and `evaluateJobHealth`.",
        });
      }
    }
    crons.push(Object.freeze({
      instanceKey: job.instanceKey,
      path: job.httpPath,
      schedule: gap.schedule,
      declaredIntervalSeconds: gap.declaredIntervalSeconds,
      effectiveIntervalSeconds: gap.effectiveIntervalSeconds,
      quantizedFromSeconds: gap.quantizedFromSeconds,
    }));
  }

  return Object.freeze({
    ok: findings.every((f) => f.severity !== "error"),
    tickGranularitySeconds: tick,
    crons: Object.freeze(crons),
    findings: Object.freeze(findings),
  });
}

/**
 * Evaluate runtime health, worst-case clock gaps (accounting for queue delay, execution duration,
 * and actively running jobs), host timeout margin, pause state, lock rules, and 3-level readiness
 * across all composed store jobs.
 *
 * @experimental
 */
export function evaluateJobHealth(input: EvaluateJobHealthInput): JobHealthReport {
  const asOfMs = Date.parse(input.asOf);
  if (typeof input.asOf !== "string" || !Number.isFinite(asOfMs)) {
    throw new Error(`store_jobs_invalid_timestamp:${input.asOf}`);
  }
  const tick = input.tickGranularitySeconds ?? 60;
  if (!Number.isInteger(tick) || tick < 1) {
    throw new Error(`store_jobs_tick_granularity_invalid:${tick}`);
  }
  const hostTimeoutBudgetSeconds = input.hostTimeoutBudgetSeconds !== undefined
    ? assertNonNegativeFinite(input.hostTimeoutBudgetSeconds, 0, "store_jobs_invalid_observation:hostTimeoutBudgetSeconds")
    : undefined;

  const identityStatus = input.runtimeIdentityStatus ?? "unknown";
  const findings: JobHealthFinding[] = [];

  if (identityStatus === "unseeded" || identityStatus === "mismatch" || identityStatus === "ambiguous") {
    findings.push({
      severity: "error",
      code: `job_runtime_identity_${identityStatus}`,
      observed: `Runtime identity status reported "${identityStatus}" before scheduling background work.`,
      cause: identityStatus === "unseeded"
        ? "Database runtime identity table has not been seeded for this environment."
        : identityStatus === "mismatch"
          ? "Database runtime identity does not match the current process/host identity (stale or cloned database)."
          : "Multiple active runtime identity rows matched unexpectedly.",
      fix: "Seed or re-arm `platform_runtime_identity` for this environment using the deployment bootstrap workflow.",
      recheck: "Re-verify `platform_runtime_identity_matches` and rerun `evaluateJobHealth`.",
    });
  }

  const jobs: JobHealthEntry[] = [];
  for (const job of input.composition.projection.jobs) {
    const obs = input.observations && Object.hasOwn(input.observations, job.instanceKey)
      ? input.observations[job.instanceKey]
      : undefined;
    const gap = effectiveScheduleGap(job, input.runnerMode, tick);
    if (input.runnerMode === "http-cron" && !gap.exactCronSupported) {
      findings.push(
        unsupportedCronFinding(job, gap.declaredIntervalSeconds, gap.effectiveIntervalSeconds, tick, "evaluateJobHealth"),
      );
    }
    if (input.runnerMode === "http-cron" && gap.quantizedFromSeconds !== null) {
      findings.push({
        severity: "warning",
        code: "cron_cadence_quantized",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} cadence ${gap.quantizedFromSeconds}s quantizes to ${gap.effectiveIntervalSeconds}s under a ${tick}s HTTP cron tick.`,
        cause: "Discrete cron ticks cannot fire mid-minute; minimum interval spacing advances execution to the next aligned tick.",
        fix: `Account for ${gap.effectiveIntervalSeconds}s worst-case cadence or run in worker mode.`,
        recheck: "Rerun `evaluateJobHealth`.",
      });
    }

    const queueDelay = assertNonNegativeFinite(obs?.queueDelaySeconds, 0, `store_jobs_invalid_observation:${job.instanceKey}:queueDelaySeconds`);
    const runDuration = assertNonNegativeFinite(obs?.estimatedRunDurationSeconds, 0, `store_jobs_invalid_observation:${job.instanceKey}:estimatedRunDurationSeconds`);
    const jobTimeoutSeconds = obs?.jobTimeoutSeconds !== undefined
      ? assertNonNegativeFinite(obs.jobTimeoutSeconds, 0, `store_jobs_invalid_observation:${job.instanceKey}:jobTimeoutSeconds`)
      : undefined;
    const isRunning = obs?.isRunning === true || obs?.lastStatus === "running";
    const projectedMaxGapSeconds = gap.effectiveIntervalSeconds + queueDelay + runDuration;

    const lastSuccessRaw = obs?.lastSuccessAt?.trim() || null;
    const lastSuccessMs = lastSuccessRaw ? Date.parse(lastSuccessRaw) : Number.NaN;
    if (lastSuccessRaw && !Number.isFinite(lastSuccessMs)) {
      throw new Error(`store_jobs_invalid_timestamp:${lastSuccessRaw}`);
    }
    const elapsedSinceSuccess = Number.isFinite(lastSuccessMs)
      ? Math.max(0, Math.round((asOfMs - lastSuccessMs) / 1_000))
      : null;
    const observedGapSeconds = elapsedSinceSuccess === null
      ? null
      : elapsedSinceSuccess + (isRunning ? runDuration : 0);

    const pausedUntilRaw = obs?.pausedUntil?.trim() || null;
    const pausedUntilMs = pausedUntilRaw ? Date.parse(pausedUntilRaw) : Number.NaN;
    if (pausedUntilRaw && !Number.isFinite(pausedUntilMs)) {
      throw new Error(`store_jobs_invalid_timestamp:${pausedUntilRaw}`);
    }
    const paused = Number.isFinite(pausedUntilMs) && pausedUntilMs > asOfMs;
    if (paused) {
      findings.push({
        severity: "warning",
        code: "job_paused",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} is paused until ${obs?.pausedUntil}.`,
        cause: "An operator or emergency control set `paused_until` in the future.",
        fix: "Wait for the pause window to expire or explicitly resume the job instance once the incident is resolved.",
        recheck: "Run `evaluateJobHealth` after `paused_until` passes or is cleared.",
      });
    }

    if (job.editability === "codeLocked" && obs?.hasActiveDbOverride) {
      findings.push({
        severity: "error",
        code: "job_code_locked_override_detected",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} is codeLocked in store composition yet has an active database override.`,
        cause: "Code-locked extensions forbid runtime database parameter overrides.",
        fix: "Clear the stale runtime override on this instanceKey in `platform_job_controls`.",
        recheck: "Rerun `evaluateJobHealth` to confirm zero active overrides on codeLocked jobs.",
      });
    }

    for (const constraint of job.constraints) {
      if (constraint.kind === "max_success_gap_seconds") {
        if (projectedMaxGapSeconds > constraint.maxSeconds || (observedGapSeconds !== null && observedGapSeconds > constraint.maxSeconds)) {
          findings.push({
            severity: "error",
            code: "job_constraint_max_gap_exceeded",
            instanceKey: job.instanceKey,
            observed: `${job.instanceKey} worst-case/observed success gap (projected=${projectedMaxGapSeconds}s, observed=${observedGapSeconds ?? "unknown"}s${isRunning ? ", running=true" : ""}) exceeds ${constraint.maxSeconds}s (${constraint.source}).`,
            cause: constraint.reason,
            fix: `Reduce effective schedule interval, queue delay, or execution duration so total gap stays <= ${constraint.maxSeconds}s.`,
            recheck: "Observe a fresh successful run and rerun `evaluateJobHealth`.",
          });
        }
      }
      if (constraint.kind === "min_host_margin_seconds" && hostTimeoutBudgetSeconds !== undefined && jobTimeoutSeconds !== undefined) {
        if (jobTimeoutSeconds + constraint.marginSeconds > hostTimeoutBudgetSeconds) {
          findings.push({
            severity: "error",
            code: "job_constraint_host_margin_exceeded",
            instanceKey: job.instanceKey,
            observed: `${job.instanceKey} timeout (${jobTimeoutSeconds}s) + required ${constraint.marginSeconds}s safety margin exceeds host budget (${hostTimeoutBudgetSeconds}s).`,
            cause: constraint.reason,
            fix: `Lower job timeout to <= ${Math.max(1, hostTimeoutBudgetSeconds - constraint.marginSeconds)}s or increase host timeout budget.`,
            recheck: "Rerun `evaluateJobHealth` with updated timeout budget.",
          });
        }
      }
    }

    if (obs?.lastStatus === "failed") {
      findings.push({
        severity: "error",
        code: "job_last_run_failed",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} latest recorded run ended with status="failed".`,
        cause: "The previous execution threw or returned an explicit failed outcome.",
        fix: "Inspect the run error in `platform_job_runs` and repair the failing handler or dependency.",
        recheck: "Execute one controlled run and verify `lastStatus=\"success\"`.",
      });
    }

    const bound: "met" | "unmet" | "unknown" = obs?.bound === true ? "met" : obs?.bound === false ? "unmet" : "unknown";
    const proven: "met" | "unmet" | "unknown" = obs?.proven === true ? "met" : obs?.proven === false ? "unmet" : "unknown";
    if (bound === "unmet") {
      findings.push({
        severity: "error",
        code: "job_binding_missing",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} is not bound in the target host runtime (${job.sourcePointer}).`,
        cause: "The store declares or inherits the job definition, but the runtime mount did not wire it.",
        fix: `Mount ${job.instanceKey} in the host composition entry point referenced at ${job.sourcePointer}.`,
        recheck: "Rebuild the host and rerun `evaluateJobHealth`.",
      });
    }
    if (proven === "unmet") {
      findings.push({
        severity: "warning",
        code: "job_proof_missing",
        instanceKey: job.instanceKey,
        observed: `${job.instanceKey} has not passed deterministic execution proof for build ${input.composition.projection.buildIdentity.buildId}.`,
        cause: "Missing or stale verification evidence for the current build identity.",
        fix: `Run the store verification proof suite covering ${job.instanceKey}.`,
        recheck: "Rerun `evaluateBackgroundWorkPublishGate` with fresh verdicts.",
      });
    }

    jobs.push(Object.freeze({
      instanceKey: job.instanceKey,
      supported: "met",
      bound,
      proven,
      effectiveIntervalSeconds: gap.effectiveIntervalSeconds,
      projectedMaxGapSeconds,
      observedGapSeconds,
      paused,
      running: isRunning,
    }));
  }

  const hasError = findings.some((f) => f.severity === "error");
  const hasWarning = findings.some((f) => f.severity === "warning");
  const status: JobHealthReport["status"] = hasError ? "unhealthy" : hasWarning ? "degraded" : "healthy";

  return Object.freeze({
    ok: !hasError,
    status,
    definitionDigest: input.composition.projection.definitionDigest,
    runnerMode: input.runnerMode,
    runtimeIdentityStatus: identityStatus,
    jobs: Object.freeze(jobs),
    findings: Object.freeze(findings),
  });
}
