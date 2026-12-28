import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { JOBS_CONTROL_EXPLANATIONS, runJobsControlSubcommand } from "./jobsControl.mjs";

const JOBS_CATALOG_URL = new URL("../../../jobs-catalog.json", import.meta.url);

const JOBS_HELP = `openlup jobs (experimental)
Usage:
  openlup jobs list [--app <module>] [--domain <domain>] [--json]
  openlup jobs show <id-or-alias> [--app <module>] [--json]
  openlup jobs explain <code-or-job-id> [--app <module>] [--json]
  openlup jobs doctor [--app <module>] [--runner-mode <http-cron|worker|none>] [--tick-granularity-seconds <n>] [--host-timeout-seconds <n>] [--as-of <iso>] [--json]
  openlup jobs diff <id-or-alias> --app <module> (--database-url <url> | --database-url-file <path>) [--patch <json-or->] [--enable | --disable] [--pause-for <dur> | --paused-until <iso> | --clear-pause] [--min-interval-seconds <n> | --clear-min-interval] [--runtime-config <json-or-> (--ttl <dur> | --permanent-base) | --clear-override] [--allowed-triggers <csv>] [--code-locked] [--as-of <iso>] [--json]
  openlup jobs apply <id-or-alias> --app <module> --expected-head <rev> --approve-digest <sha256> --idempotency-key <key> --executor <id> --approved-by <ref> (--database-url <url> | --database-url-file <path> | --export-sql) [patch flags] [--force-critical] [--dry-run] [--as-of <iso>] [--json]
  openlup jobs receipt <id-or-alias> --key <idempotency-key> [--app <module>] (--database-url <url> | --database-url-file <path>) [--json]

Boundary:
  list/show/explain/doctor read packaged jobs-catalog.json offline by default;
  passing --app <module> imports trusted code exporting createJobsInput().
  diff/apply/receipt operate atomically on one job instance via versioned SQL v4.

Exit codes:
  0  completed / healthy (or degraded warnings only)
  1  unhealthy finding in doctor, unknown job id in show, or refused control operation
  2  missing --app in doctor, or unknown explain target
  64 invalid CLI syntax or option value
  74 failed to load --app, read catalog, or connect to PostgreSQL
`;

const DIAGNOSTIC_EXPLANATIONS = new Map([
  ["cron_cadence_quantized", {
    code: "cron_cadence_quantized",
    severity: "warning",
    summary: "Sub-minute or non-divisor cadence_seconds interval quantizes upward on minute-granularity HTTP cron ticks.",
    cause: "For example, a 90s cadence checked every 60s misses the 60s mark and executes at 120s.",
    fix: "Use a cron expression aligned to 60s/60m divisors, switch runnerMode to worker, or size downstream SLOs for the quantized gap.",
    recheck: "Run `openlup jobs doctor --app <module> --runner-mode http-cron --json`.",
  }],
  ["cron_cadence_unsupported", {
    code: "cron_cadence_unsupported",
    severity: "error",
    summary: "A cadence_seconds interval has no exact 5-field UTC cron expression after tick quantization and fell back to '* * * * *'.",
    cause: "Minute/hour cron fields cannot represent non-divisor cadences like 420s, 18000s, or 172800s without drifting from the declared interval.",
    fix: "Replace cadence_seconds with an explicit cron expression or divisor of 60s/60m/24h, or run in worker mode.",
    recheck: "Run `openlup jobs doctor --app <module> --runner-mode http-cron --json`.",
  }],
  ["job_constraint_max_gap_exceeded", {
    code: "job_constraint_max_gap_exceeded",
    severity: "error",
    summary: "Worst-case projected gap or observed last-success gap exceeds a SQL readiness freshness window.",
    cause: "For example, promotion-claim-sweep requires success within 900s (15m) and platform-watchdog requires promotionReady within 21600s (6h).",
    fix: "Tighten the job schedule, reduce queue delay or execution duration, and observe a fresh completed run.",
    recheck: "Run `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_constraint_host_margin_exceeded", {
    code: "job_constraint_host_margin_exceeded",
    severity: "error",
    summary: "Job budget or timeout plus safety margin exceeds the host execution timeout limit.",
    cause: "Handlers such as outbox-dispatch and email-health-watchdog require at least 2s (DEFAULT_HOST_MARGIN_MS = 2000) margin before host route abortion.",
    fix: "Lower softBudgetMs/timeoutMs or increase hostTimeoutBudgetSeconds so work finishes cleanly inside the host budget.",
    recheck: "Run `openlup jobs doctor --app <module> --host-timeout-seconds <n> --json`.",
  }],
  ["job_runtime_identity_unseeded", {
    code: "job_runtime_identity_unseeded",
    severity: "error",
    summary: "The database runtime identity fence has not been seeded yet.",
    cause: "A worker or cron route attempted to claim or inspect work before environment identity rows were initialized.",
    fix: "Run the environment runtime-identity seed step before enabling cron or worker dispatch.",
    recheck: "Verify `platform_runtime_identity_matches` and rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_runtime_identity_mismatch", {
    code: "job_runtime_identity_mismatch",
    severity: "error",
    summary: "Database runtime identity does not match the active environment.",
    cause: "Usually caused by booting against a restored staging/production snapshot whose seeded runtime identity belongs to another environment.",
    fix: "Re-seed or repair platform runtime identity intentionally for this target environment; leave cron paused until matched.",
    recheck: "Confirm identity match and rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_runtime_identity_ambiguous", {
    code: "job_runtime_identity_ambiguous",
    severity: "error",
    summary: "Multiple active runtime identity records matched unexpectedly.",
    cause: "Conflicting identity markers exist in database configuration.",
    fix: "Remove stale identity rows so exactly one environment identity resolves deterministically.",
    recheck: "Rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_code_locked_override_detected", {
    code: "job_code_locked_override_detected",
    severity: "error",
    summary: "A database runtime override exists for a job marked editability=\"codeLocked\".",
    cause: "Custom or protected extensions locked in store code forbid runtime parameter overrides from database controls.",
    fix: "Clear the runtime override in platform_job_controls for this instanceKey, or explicitly change editability in store code.",
    recheck: "Rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_paused", {
    code: "job_paused",
    severity: "warning",
    summary: "The job instance has an active future pausedUntil timestamp.",
    cause: "An operator or emergency control paused this job (note: outbox-dispatch admission gates both scheduled and immediate drains).",
    fix: "Wait for pausedUntil to expire or explicitly clear the pause once the incident is resolved.",
    recheck: "Rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_binding_missing", {
    code: "job_binding_missing",
    severity: "error",
    summary: "A job declared in composition is not bound in the target host runtime.",
    cause: "The job definition exists in composeStoreJobs(), but no matching route/timer mount was verified for the target host.",
    fix: "Mount the job handler at its declared sourcePointer/httpPath and re-verify.",
    recheck: "Rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_proof_missing", {
    code: "job_proof_missing",
    severity: "warning",
    summary: "Execution proof evidence is missing or stale for the current build identity.",
    cause: "Tests or proof runs have not yet attested this job instance for the composed buildId/artifactDigest.",
    fix: "Run the deterministic proof suite covering this job instance and record its verdict.",
    recheck: "Rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["job_last_run_failed", {
    code: "job_last_run_failed",
    severity: "error",
    summary: "The latest recorded execution in platform_job_runs ended with status=\"failed\".",
    cause: "The job handler threw an error or reported failed completion.",
    fix: "Inspect the run error detail in platform_job_runs, repair the underlying dependency or data issue, and run a controlled pass.",
    recheck: "Rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["scheduled_job_cadence_unsupported", {
    code: "scheduled_job_cadence_unsupported",
    severity: "error",
    summary: "A cadence_seconds value has no exact 5-field UTC cron representation.",
    cause: "scheduledJobsFromContribution requires an exact divisor of 60 seconds or 60 minutes (e.g. 60, 120, 300, 900); values such as 90s throw.",
    fix: "Either pick an exact cron divisor (e.g. 60 or 120) or project via composeStoreJobs() / projectCronManifest().",
    recheck: "Run `openlup jobs show <id> --app <module> --json`.",
  }],
  ["scheduled_job_duplicate", {
    code: "scheduled_job_duplicate",
    severity: "error",
    summary: "Two jobs in the same registry resolved to the same identifier.",
    cause: "Duplicate id or instanceKey entries were supplied without distinct scopes/instanceKeys or replace semantics.",
    fix: "Use distinct instanceKey/scope per population, or replace the base definition explicitly in composeStoreJobs({ replace }).",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["scheduled_job_finish_refused", {
    code: "scheduled_job_finish_refused",
    severity: "error",
    summary: "Completing a leased run failed because the lease token was lost, superseded, or not owned.",
    cause: "Work outlived its lease window or ran concurrently after losing fencing ownership.",
    fix: "Keep handler execution bounded inside lease duration and avoid manual un-fenced retries.",
    recheck: "Inspect run ledger state and rerun `openlup jobs doctor --app <module> --json`.",
  }],
  ["store_job_double_lease_forbidden", {
    code: "store_job_double_lease_forbidden",
    severity: "error",
    summary: "A self_fenced job was also configured with an outer scheduler lease.",
    cause: "Self-fenced domain engines (such as outbox-dispatch and native renewal/care bindings) own their own SQL locks; stacking an outer job lease risks self-deadlock or mismatched fencing.",
    fix: "Omit outer lease/leaseSeconds on self_fenced jobs, or switch fencing to outer_lease only when the handler has no internal SQL lock.",
    recheck: "Re-compose store jobs and run `openlup jobs doctor --app <module> --json`.",
  }],
  ["store_job_host_margin_exceeded", {
    code: "store_job_host_margin_exceeded",
    severity: "error",
    summary: "Configured budgetMs/timeoutMs exceeds hostTimeoutMs minus the required minimum safety margin.",
    cause: "Insufficient safety headroom risks abrupt serverless/HTTP termination mid-batch.",
    fix: "Reduce softBudgetMs/timeoutMs or increase hostTimeoutMs by at least minMarginMs (default 2000ms).",
    recheck: "Run `openlup jobs doctor --app <module> --json`.",
  }],
  ["store_job_required_effects_empty", {
    code: "store_job_required_effects_empty",
    severity: "error",
    summary: "createOutboxDispatchStoreJob requires at least one declared downstream requiredEffects entry.",
    cause: "Declaring explicit required effects prevents one transport/handler path from closing an outbox row before sibling effects execute.",
    fix: "Pass non-empty requiredEffects (for example [\"email\"] or [\"email\", \"crm-export\"]) when defining outbox-dispatch.",
    recheck: "Run `openlup jobs show outbox-dispatch --app <module> --json`.",
  }],
  ["store_job_lease_required", {
    code: "store_job_lease_required",
    severity: "error",
    summary: "An outer_lease job was configured without a positive integer lease duration.",
    cause: "Jobs without internal SQL locks rely on an explicit outer scheduler lease to prevent overlapping runs.",
    fix: "Supply lease: { seconds: <positiveInt> } (or leaseSeconds in the domain builder).",
    recheck: "Run `openlup jobs doctor --app <module> --json`.",
  }],
  ["store_jobs_locked_cannot_unlock", {
    code: "store_jobs_locked_cannot_unlock",
    severity: "error",
    summary: "An override attempted to relax a job marked editability=\"codeLocked\" to \"editable\".",
    cause: "composeStoreJobs preserves code ownership by forbidding overrides that unlock codeLocked jobs.",
    fix: "Remove editability: \"editable\" from overrides targeting this job, or unlock it in its store definition.",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["store_jobs_locked_effects_immutable", {
    code: "store_jobs_locked_effects_immutable",
    severity: "error",
    summary: "An override attempted to remove a declared requiredEffects entry from a codeLocked job.",
    cause: "composeStoreJobs rejects overrides whose requiredEffects drop an effect pinned by a codeLocked definition (use addRequiredEffects to append).",
    fix: "Keep all base requiredEffects intact or use addRequiredEffects in store overrides.",
    recheck: "Run `openlup jobs show <id> --app <module> --json`.",
  }],
  ["store_jobs_duplicate_identity", {
    code: "store_jobs_duplicate_identity",
    severity: "error",
    summary: "Job definitions or aliases resolved to a colliding instanceKey or alias identity.",
    cause: "Two jobs in composeStoreJobs produced duplicate definition/instanceKey or alias identifiers across base/replace/custom sets.",
    fix: "Give multi-population or custom jobs unique instanceKey, scope, and non-colliding aliases.",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["scheduled_job_self_fenced_forbids_lease", {
    code: "scheduled_job_self_fenced_forbids_lease",
    severity: "error",
    summary: "A store job definition declared both fencing=\"self_fenced\" and an outer scheduler lease.",
    cause: "composeStoreJobs forbids attaching an outer lease to self_fenced jobs to avoid stacked or self-blocking locks.",
    fix: "Remove `lease` from self_fenced definitions (pass `lease: null` in an override if switching a base job to self_fenced).",
    recheck: "Run `openlup jobs doctor --app <module> --json`.",
  }],
  ["scheduled_job_outer_lease_required", {
    code: "scheduled_job_outer_lease_required",
    severity: "error",
    summary: "A store job definition declared fencing=\"outer_lease\" without a positive integer lease duration.",
    cause: "composeStoreJobs requires `{ seconds: <positiveInt> }` on outer_lease jobs that do not manage internal SQL locks.",
    fix: "Add `lease: { seconds: <positiveInt> }` on the definition or override.",
    recheck: "Run `openlup jobs doctor --app <module> --json`.",
  }],
  ["scheduled_job_lease_port_required", {
    code: "scheduled_job_lease_port_required",
    severity: "error",
    summary: "An outer_lease job was executed via runScheduledJob without a lease port.",
    cause: "Scheduler execution for outer_lease jobs requires a durable JobLeasePort to prevent overlapping runs.",
    fix: "Pass `lease` (e.g. createPostgresJobLeasePort) when invoking `runScheduledJob`.",
    recheck: "Bind `jobLease` on the host/runner and rerun the scheduled job test.",
  }],
  ["store_jobs_cron_cadence_unsupported", {
    code: "store_jobs_cron_cadence_unsupported",
    severity: "error",
    summary: "A cadence_seconds schedule has no exact 5-field UTC cron divisor under strictCron.",
    cause: "Intervals such as 90s cannot be represented exactly in 5-field minute-granularity cron syntax.",
    fix: "Pick a divisor of 60s/60m, omit `strictCron` to quantize upward, or run in worker mode.",
    recheck: "Run `openlup jobs doctor --app <module> --runner-mode http-cron --json`.",
  }],
  ["store_jobs_cron_invalid", {
    code: "store_jobs_cron_invalid",
    severity: "error",
    summary: "A 5-field UTC cron expression failed syntax or field-range validation.",
    cause: "The expression is missing fields, uses unsupported tokens/steps, or specifies out-of-range values.",
    fix: "Supply a valid 5-field UTC cron expression (minute hour dom month dow).",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["store_jobs_cron_never_fires", {
    code: "store_jobs_cron_never_fires",
    severity: "error",
    summary: "A syntactically valid 5-field UTC cron expression matches zero calendar dates within the evaluation horizon.",
    cause: "Impossible calendar combinations (such as February 30 or 31, or April 31) pass field-range syntax checks but never fire.",
    fix: "Update the cron day-of-month and month fields to a valid recurring calendar schedule.",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["store_jobs_invalid_timestamp", {
    code: "store_jobs_invalid_timestamp",
    severity: "error",
    summary: "An asOf, lastSuccessAt, pausedUntil, or overrideExpiresAt timestamp is not a valid ISO-8601 UTC date-time string.",
    cause: "composeStoreJobs deployment projection or evaluateJobHealth received a non-string or unparseable timestamp (for example in --as-of or observation records).",
    fix: "Supply a valid ISO-8601 timestamp string (e.g. 2099-01-01T00:00:00.000Z) in observations and --as-of.",
    recheck: "Run `openlup jobs doctor --app <module> --json`.",
  }],
  ["store_jobs_tick_granularity_invalid", {
    code: "store_jobs_tick_granularity_invalid",
    severity: "error",
    summary: "The configured tickGranularitySeconds is not a positive integer.",
    cause: "projectCronManifest and evaluateJobHealth require tickGranularitySeconds to be a positive integer >= 1 (default 60).",
    fix: "Pass a positive integer >= 1 to tickGranularitySeconds or --tick-granularity-seconds (e.g. 60).",
    recheck: "Run `openlup jobs doctor --app <module> --tick-granularity-seconds 60 --json`.",
  }],
  ["store_jobs_conflict_include_exclude", {
    code: "store_jobs_conflict_include_exclude",
    severity: "error",
    summary: "The same job id appeared in both composeStoreJobs `include` and `exclude` lists.",
    cause: "A composition cannot both require and omit the same job definition.",
    fix: "Remove the job id from either `include` or `exclude` in `composeStoreJobs`.",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["store_jobs_conflict_excluded_modified", {
    code: "store_jobs_conflict_excluded_modified",
    severity: "error",
    summary: "An excluded job id was also referenced in `overrides`, `replace`, or `locked`.",
    cause: "Modifying or locking a job that is excluded from composition is ambiguous.",
    fix: "Remove the excluded job id from `overrides`, `replace`, and `locked`, or stop excluding it.",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["store_jobs_conflict_override_and_replace", {
    code: "store_jobs_conflict_override_and_replace",
    severity: "error",
    summary: "The same job id was targeted by both `overrides` and `replace` in composeStoreJobs.",
    cause: "A base job cannot be simultaneously patched via `overrides` and replaced via `replace`.",
    fix: "Keep the customization in either `overrides` or `replace`, not both.",
    recheck: "Run `openlup jobs list --app <module> --json`.",
  }],
  ["email_health_watchdog_breach", {
    code: "email_health_watchdog_breach",
    severity: "error",
    summary: "The email-health watchdog detected delivery breaches exceeding configured thresholds.",
    cause: "Evaluated email metrics breached failure, delay, or stuck-message thresholds while `failOnBreach` is true.",
    fix: "Inspect email delivery queue/transport health and resolve the reported breach codes.",
    recheck: "Rerun `email-health-watchdog` after delivery metrics recover.",
  }],
  ["background_work_gate_verdict_invalid", {
    code: "background_work_gate_verdict_invalid",
    severity: "error",
    summary: "A background-work publish-gate verdict failed formatVersion 1 schema validation.",
    cause: "The verdict payload was malformed JSON, missing required fields, or failed build/type checks.",
    fix: "Regenerate the background-work verification verdict using the trusted runner.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
  }],
  ["background_work_gate_provenance_untrusted", {
    code: "background_work_gate_provenance_untrusted",
    severity: "error",
    summary: "A background-work verdict did not originate from trusted CI provenance.",
    cause: "The verdict recorded a non-CI provenance (such as `local`) for a release gate.",
    fix: "Collect verdicts from the trusted CI verification runner.",
    recheck: "Rerun the background-work publish gate in CI.",
  }],
  ["background_work_gate_store_mismatch", {
    code: "background_work_gate_store_mismatch",
    severity: "error",
    summary: "A background-work verdict belongs to a different storeId than expected.",
    cause: "Verification evidence was collected against another store identifier.",
    fix: "Regenerate verification verdicts targeting the expected `storeId`.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate` with store-matched verdicts.",
  }],
  ["background_work_gate_build_mismatch", {
    code: "background_work_gate_build_mismatch",
    severity: "error",
    summary: "A background-work verdict does not match the expected buildId or storefront build identity.",
    cause: "Code or artifact identity changed after the verdict was collected, or storefront build metadata is missing.",
    fix: "Re-verify the current build and align background-work and storefront build identities.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate` against the current buildId.",
  }],
  ["background_work_gate_config_digest_mismatch", {
    code: "background_work_gate_config_digest_mismatch",
    severity: "error",
    summary: "A background-work verdict configDigest differs from the composed store digest.",
    cause: "Store job projection or runtime configuration changed since proof collection.",
    fix: "Re-run verification against the current `definitionDigest` / `configDigest`.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
  }],
  ["background_work_gate_observer_untrusted", {
    code: "background_work_gate_observer_untrusted",
    severity: "error",
    summary: "A background-work verdict used an untrusted observer for its verification tier.",
    cause: "Each publish-gate tier admits only its package-controlled observer (`fixture` or `package`).",
    fix: "Run `fixture_preview` with observer `fixture` and `postgres_sandbox` with observer `package`.",
    recheck: "Rerun the tier verification with the expected observer.",
  }],
  ["background_work_gate_scenario_unmet", {
    code: "background_work_gate_scenario_unmet",
    severity: "error",
    summary: "A required background-work scenario proof is missing, failed, or lacked required tiers/scenarios.",
    cause: "The scenario did not pass, was absent, or failed trust/digest checks in the selected tier.",
    fix: "Provide non-empty tiers/scenarios and execute a passing trusted run for the scenario.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
  }],
  ["background_work_gate_negative_control_unmet", {
    code: "background_work_gate_negative_control_unmet",
    severity: "error",
    summary: "A passing background-work scenario verdict lacked a passing negative control.",
    cause: "Without `negativeControlPassed: true`, a passing scenario proof could pass vacuously.",
    fix: "Run and record `negativeControlPassed=true` for the required scenario.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
  }],
  ["background_work_gate_effect_unproven", {
    code: "background_work_gate_effect_unproven",
    severity: "error",
    summary: "A required downstream effect was not verified by any passing trusted verdict.",
    cause: "Shared-event or store-declared `requiredEffects` must be verified in `requiredEffectsVerified`.",
    fix: "Include the missing effect in `requiredEffectsVerified` of a passing trusted verdict.",
    recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
  }],
  ["background_work_gate_duration_budget_exceeded", {
    code: "background_work_gate_duration_budget_exceeded",
    severity: "error",
    summary: "Measured verification duration for a tier exceeded or violated its latency budget.",
    cause: "Summed `durationMs` exceeded `maxDurationMsByTier[tier]` or the budget was invalid.",
    fix: "Keep the tier loop within a finite non-negative budget and measure heavier sandbox tiers separately.",
    recheck: "Rerun timed verification for the tier.",
  }],
  ["OPENLUP_JOBS_NOT_MOUNTED", {
    code: "OPENLUP_JOBS_NOT_MOUNTED",
    severity: "warning",
    summary: "The application does not mount storeJobs in owned/host-mount.ts (starter_store_jobs_not_mounted).",
    cause: "Background jobs are optional and disabled by default on freshly extracted stores.",
    fix: "Export storeJobs from owned/host-mount.ts to enable /api/cron/* routes and background job checks.",
    recheck: "Run `openlup jobs doctor --app ./host/store-jobs.ts --json`.",
  }],
  ["OPENLUP_E_JOBS_APP_UNKNOWN", {
    code: "OPENLUP_E_JOBS_APP_UNKNOWN",
    severity: "warning",
    summary: "openlup jobs doctor requires --app <module> to evaluate a composed store.",
    cause: "The CLI never guesses or boots application entrypoints implicitly.",
    fix: "Pass --app <module> exporting createJobsInput() returning { composition, runnerMode?, runtimeIdentityStatus?, observations? }.",
    recheck: "Run `openlup jobs doctor --app ./jobs-observations.mjs --json`.",
  }],
  ["OPENLUP_E_JOB_UNKNOWN", {
    code: "OPENLUP_E_JOB_UNKNOWN",
    severity: "error",
    summary: "Requested job identifier or alias was not found.",
    cause: "No definitionId, instanceKey, or alias matched in jobs-catalog.json or the supplied --app composition.",
    fix: "Run `openlup jobs list` (optionally with `--app <module>`) to list valid identifiers and aliases.",
    recheck: "Run `openlup jobs show <known-id> --json`.",
  }],
  ["OPENLUP_E_JOB_EXPLAIN_UNKNOWN", {
    code: "OPENLUP_E_JOB_EXPLAIN_UNKNOWN",
    severity: "warning",
    summary: "No diagnostic code or job definition matched the explain target.",
    cause: "The supplied argument is neither a documented job finding/error code nor a catalogued/composed job id.",
    fix: "Pass a known code (e.g. cron_cadence_quantized) or job definitionId/alias from `openlup jobs list`.",
    recheck: "Run `openlup jobs explain cron_cadence_quantized --json`.",
  }],
  ...JOBS_CONTROL_EXPLANATIONS,
]);

function readCatalog() {
  const raw = JSON.parse(readFileSync(JOBS_CATALOG_URL, "utf8"));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) {
    throw new Error("jobs_catalog_invalid");
  }
  return raw;
}

function makeFinding(code, observed, cause, fix, recheck) {
  return {
    code,
    observed,
    cause,
    fix,
    recheck,
    evidence: {
      declared: "Established offline catalog",
      bound: "Not loaded",
      checked: "Command input or catalog lookup",
      unknown: ["Application composition unless --app is supplied"],
    },
  };
}

function emitResult(json, payload, text) {
  process.stdout.write(json ? `${JSON.stringify({ formatVersion: 1, ...payload })}\n` : `${text}\n`);
  return payload.exitCode;
}

function parsePositiveIntOption(raw, flag) {
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]*$/u.test(raw)) {
    throw new TypeError(`invalid_int:${flag}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`invalid_int:${flag}`);
  }
  return value;
}

async function loadAppJobsInput(appPath) {
  if (!appPath || !appPath.trim()) {
    throw new TypeError("empty_app_path");
  }
  let mod;
  try {
    mod = await import(pathToFileURL(resolve(appPath)).href);
  } catch {
    return { ok: false, reason: "import_failed" };
  }
  if (typeof mod.createJobsInput !== "function") {
    return { ok: false, reason: "missing_export" };
  }
  let raw;
  try {
    raw = await mod.createJobsInput();
  } catch (error) {
    if (error instanceof Error && error.message === "starter_store_jobs_not_mounted") {
      return { ok: false, reason: "not_mounted" };
    }
    return { ok: false, reason: "exec_failed" };
  }
  const normalized = raw && typeof raw === "object" && "projection" in raw && "jobs" in raw
    ? { composition: raw }
    : raw;
  if (!normalized || typeof normalized !== "object" || !Array.isArray(normalized.composition?.projection?.jobs)) {
    return { ok: false, reason: "invalid_shape" };
  }
  return { ok: true, input: normalized };
}

function resolveCatalogEntry(catalog, target) {
  return catalog.entries.find(e => e.definitionId === target || e.aliases.includes(target));
}

function resolveComposedJob(composition, target) {
  if (typeof composition.resolveInstanceKey === "function") {
    const resolved = composition.resolveInstanceKey(target);
    if (resolved && composition.byInstanceKey?.[resolved]) {
      return composition.byInstanceKey[resolved];
    }
  }
  const jobs = composition.projection?.jobs ?? [];
  return jobs.find(j => j.instanceKey === target || j.definitionId === target || (j.aliases ?? []).includes(target));
}

function formatCatalogLine(entry) {
  const aliases = entry.aliases.length > 0 ? ` (aliases: ${entry.aliases.join(", ")})` : "";
  const criticalTag = entry.critical ? "critical" : "non-critical";
  return `- ${entry.definitionId} [${entry.domain}/${entry.defaultFencing}] ${entry.defaultSchedule.expression} (${criticalTag})${aliases}: ${entry.summary}`;
}

const DIFF_FLAGS = [
  "app", "as-of", "database-url", "database-url-file", "patch", "enable", "disable",
  "pause-for", "paused-until", "clear-pause", "min-interval-seconds", "clear-min-interval",
  "runtime-config", "ttl", "permanent-base", "clear-override", "allowed-triggers", "code-locked",
  "json", "help",
];

const SUBCOMMAND_FLAGS = new Map([
  ["list", new Set(["app", "domain", "json", "help"])],
  ["show", new Set(["app", "json", "help"])],
  ["explain", new Set(["app", "json", "help"])],
  ["doctor", new Set(["app", "runner-mode", "tick-granularity-seconds", "host-timeout-seconds", "as-of", "json", "help"])],
  ["diff", new Set(DIFF_FLAGS)],
  ["apply", new Set([...DIFF_FLAGS, "expected-head", "approve-digest", "idempotency-key", "executor", "approved-by", "force-critical", "dry-run", "export-sql"])],
  ["receipt", new Set(["app", "database-url", "database-url-file", "key", "json", "help"])],
  ["help", new Set(["json", "help"])],
]);

export async function runJobsCommand(args) {
  const preJson = args.includes("--json");
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        app: { type: "string" },
        domain: { type: "string" },
        "runner-mode": { type: "string" },
        "tick-granularity-seconds": { type: "string" },
        "host-timeout-seconds": { type: "string" },
        "as-of": { type: "string" },
        "database-url": { type: "string" },
        "database-url-file": { type: "string" },
        patch: { type: "string" },
        enable: { type: "boolean" },
        disable: { type: "boolean" },
        "pause-for": { type: "string" },
        "paused-until": { type: "string" },
        "clear-pause": { type: "boolean" },
        "min-interval-seconds": { type: "string" },
        "clear-min-interval": { type: "boolean" },
        "runtime-config": { type: "string" },
        ttl: { type: "string" },
        "permanent-base": { type: "boolean" },
        "clear-override": { type: "boolean" },
        "allowed-triggers": { type: "string" },
        "code-locked": { type: "boolean" },
        "expected-head": { type: "string" },
        "approve-digest": { type: "string" },
        "idempotency-key": { type: "string" },
        executor: { type: "string" },
        "approved-by": { type: "string" },
        "force-critical": { type: "boolean" },
        "dry-run": { type: "boolean" },
        "export-sql": { type: "boolean" },
        key: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch {
    const finding = makeFinding(
      "OPENLUP_E_CLI_INPUT",
      "Invalid option or argument syntax in `openlup jobs`.",
      "Unsupported flag or missing option value.",
      "Run `openlup jobs --help` to inspect supported subcommands and flags.",
      "openlup jobs --help",
    );
    return emitResult(preJson, {
      command: "jobs",
      state: "refused",
      exitCode: 64,
      findings: [finding],
    }, `${finding.code}: ${finding.observed}\n${JOBS_HELP.trimEnd()}`);
  }

  const { values, positionals } = parsed;
  const json = values.json === true;
  if (values.help) {
    return emitResult(json, {
      command: "jobs help",
      state: "complete",
      exitCode: 0,
      help: JOBS_HELP.trimEnd(),
    }, JOBS_HELP.trimEnd());
  }
  const targetSub = positionals.length === 0 ? "help" : positionals[0];
  const allowedFlags = SUBCOMMAND_FLAGS.get(targetSub);
  if (!allowedFlags) {
    const finding = makeFinding(
      "OPENLUP_E_CLI_INPUT",
      `Unknown \`openlup jobs\` subcommand "${targetSub}".`,
      "Supported subcommands are list, show, explain, doctor, diff, apply, and receipt.",
      "Run `openlup jobs --help` to inspect the command syntax.",
      "openlup jobs --help",
    );
    return emitResult(json, {
      command: "jobs",
      state: "refused",
      exitCode: 64,
      findings: [finding],
    }, `${finding.code}: ${finding.observed}\n${JOBS_HELP.trimEnd()}`);
  }
  const disallowed = Object.keys(values).filter((flag) => values[flag] !== undefined && !allowedFlags.has(flag));
  if (disallowed.length > 0) {
    const flagsList = disallowed.map((flag) => `--${flag}`).join(", ");
    const finding = makeFinding(
      "OPENLUP_E_CLI_INPUT",
      `Flag ${flagsList} is not supported on \`openlup jobs ${targetSub}\`.`,
      `\`openlup jobs ${targetSub}\` accepts only: ${[...allowedFlags].map((flag) => `--${flag}`).join(", ")}.`,
      "Remove unsupported flags or run `openlup jobs --help`.",
      "openlup jobs --help",
    );
    return emitResult(json, {
      command: targetSub === "help" ? "jobs" : `jobs ${targetSub}`,
      state: "refused",
      exitCode: 64,
      findings: [finding],
    }, `${finding.code}: ${finding.observed}\n${JOBS_HELP.trimEnd()}`);
  }
  if (targetSub === "help") {
    return emitResult(json, {
      command: "jobs help",
      state: "complete",
      exitCode: 0,
      help: JOBS_HELP.trimEnd(),
    }, JOBS_HELP.trimEnd());
  }

  const subcommand = targetSub;
  let catalog;
  try {
    catalog = readCatalog();
  } catch {
    const finding = makeFinding(
      "OPENLUP_E_CLI_FAILURE",
      "Packaged jobs-catalog.json could not be loaded.",
      "The packaged catalog asset is missing or invalid.",
      "Reinstall @openlup/platform cleanly or rebuild workspace package artifacts.",
      "openlup jobs list --json",
    );
    return emitResult(json, {
      command: `jobs ${subcommand}`,
      state: "failed",
      exitCode: 74,
      findings: [finding],
    }, `${finding.code}: ${finding.observed}`);
  }

  let loadedApp = null;
  let appNotMounted = false;
  if (values.app !== undefined) {
    if (!values.app.trim()) {
      const finding = makeFinding(
        "OPENLUP_E_CLI_INPUT",
        "Empty --app path passed to `openlup jobs`.",
        "--app requires a non-empty ESM module path.",
        "Pass `--app ./path/to/jobs-input.mjs` exporting `createJobsInput()`.",
        "openlup jobs --help",
      );
      return emitResult(json, {
        command: `jobs ${subcommand}`,
        state: "refused",
        exitCode: 64,
        findings: [finding],
      }, `${finding.code}: ${finding.observed}`);
    }
    const appResult = await loadAppJobsInput(values.app);
    if (!appResult.ok) {
      if (appResult.reason === "not_mounted" && subcommand === "doctor") {
        appNotMounted = true;
      } else {
        const messages = {
          import_failed: ["The --app module could not be loaded; raw application errors are withheld.", "Verify the --app file exists and evaluates without top-level errors."],
          missing_export: ["The loaded --app module does not export createJobsInput().", "Export createJobsInput() returning a StoreJobsComposition or { composition, ... }."],
          not_mounted: ["The application does not mount storeJobs (starter_store_jobs_not_mounted).", "Export storeJobs from owned/host-mount.ts before running job inspection or control commands."],
          exec_failed: ["Executing createJobsInput() in --app threw an error; raw details are withheld.", "Ensure createJobsInput() stays read-only and does not require a running server."],
          invalid_shape: ["createJobsInput() returned an invalid shape.", "Return a composeStoreJobs() result directly or { composition } with projection.jobs."],
        };
        const [observed, fix] = messages[appResult.reason];
        const finding = makeFinding(
          "OPENLUP_E_CLI_FAILURE",
          observed,
          "Trusted application inspection failed cleanly without executing side effects.",
          fix,
          `openlup jobs ${subcommand} --app ${values.app}${json ? " --json" : ""}`,
        );
        return emitResult(json, {
          command: `jobs ${subcommand}`,
          state: "failed",
          exitCode: 74,
          findings: [finding],
        }, `${finding.code}: ${finding.observed}`);
      }
    } else {
      loadedApp = appResult.input;
    }
  }

  if (subcommand === "diff" || subcommand === "apply" || subcommand === "receipt") {
    return runJobsControlSubcommand(
      subcommand,
      { values, positionals, loadedApp, appRaw: values.app },
      { makeFinding, emitResult, resolveComposedJob, diagnosticExplanations: DIAGNOSTIC_EXPLANATIONS },
    );
  }

  const controlFlag = [
    "database-url", "database-url-file", "patch", "enable", "disable", "pause-for", "paused-until",
    "clear-pause", "min-interval-seconds", "clear-min-interval", "runtime-config", "ttl", "permanent-base",
    "clear-override", "allowed-triggers", "code-locked", "expected-head", "approve-digest", "idempotency-key",
    "executor", "approved-by", "force-critical", "dry-run", "export-sql", "key",
  ].find(flag => values[flag] !== undefined && values[flag] !== false);
  if (controlFlag) {
    const finding = makeFinding("OPENLUP_E_CLI_INPUT", `Option --${controlFlag} is only valid with \`openlup jobs diff|apply|receipt\`.`, "Read-only inspection subcommands reject mutation flags.", "Run `openlup jobs --help`.", "openlup jobs --help");
    return emitResult(json, { command: `jobs ${subcommand}`, state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
  }

  if (subcommand === "list") {
    if (positionals.length !== 1) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", "Unexpected positional arguments for `openlup jobs list`.", "list accepts only flags.", "Run `openlup jobs list [--app <module>] [--domain <domain>] [--json]`.", "openlup jobs list --help");
      return emitResult(json, { command: "jobs list", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }
    const domainFilter = values.domain?.trim();
    if (loadedApp) {
      const { projection } = loadedApp.composition;
      const entries = domainFilter
        ? projection.jobs.filter(j => {
            const cat = resolveCatalogEntry(catalog, j.definitionId);
            return cat?.domain === domainFilter || j.scope === domainFilter;
          })
        : projection.jobs;
      const lines = [
        `jobs list (store=${projection.storeId}, profile=${projection.profile}, digest=${projection.definitionDigest}):`,
        ...entries.map(j => `- ${j.instanceKey} [${j.definitionId}/${j.owner}/${j.editability}] ${j.effectiveCronExpression} (${j.fencing})`),
      ];
      return emitResult(json, {
        command: "jobs list",
        state: "complete",
        exitCode: 0,
        mode: "app",
        schemaVersion: catalog.schemaVersion,
        storeId: projection.storeId,
        profile: projection.profile,
        definitionDigest: projection.definitionDigest,
        buildIdentity: projection.buildIdentity,
        entries,
      }, lines.join("\n"));
    }
    const entries = domainFilter
      ? catalog.entries.filter(e => e.domain === domainFilter)
      : catalog.entries;
    const lines = [
      `jobs list (catalog schemaVersion=${catalog.schemaVersion}, ${entries.length} entries):`,
      ...entries.map(formatCatalogLine),
    ];
    return emitResult(json, {
      command: "jobs list",
      state: "complete",
      exitCode: 0,
      mode: "catalog",
      schemaVersion: catalog.schemaVersion,
      entries,
    }, lines.join("\n"));
  }

  if (subcommand === "show") {
    if (positionals.length !== 2 || !positionals[1]?.trim()) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", "`openlup jobs show` requires exactly one <id-or-alias>.", "Missing or extra positional argument.", "Run `openlup jobs show <id-or-alias> [--app <module>] [--json]`.", "openlup jobs list");
      return emitResult(json, { command: "jobs show", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }
    const target = positionals[1].trim();
    const composed = loadedApp ? resolveComposedJob(loadedApp.composition, target) : undefined;
    const catEntry = resolveCatalogEntry(catalog, composed?.definitionId ?? target);

    if (loadedApp && !composed) {
      const info = DIAGNOSTIC_EXPLANATIONS.get("OPENLUP_E_JOB_UNKNOWN");
      const finding = makeFinding("OPENLUP_E_JOB_UNKNOWN", `Job "${target}" is not registered in the supplied --app store composition.`, info.cause, info.fix, `openlup jobs list --app ${values.app}`);
      return emitResult(json, { command: "jobs show", state: "failed", exitCode: 1, target, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }
    if (!loadedApp && !catEntry) {
      const info = DIAGNOSTIC_EXPLANATIONS.get("OPENLUP_E_JOB_UNKNOWN");
      const finding = makeFinding("OPENLUP_E_JOB_UNKNOWN", `Job "${target}" is not in jobs-catalog.json.`, info.cause, info.fix, "openlup jobs list");
      return emitResult(json, { command: "jobs show", state: "failed", exitCode: 1, target, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }

    const lines = composed
      ? [
          `${composed.instanceKey} (definition=${composed.definitionId}, owner=${composed.owner}, editability=${composed.editability})`,
          `Schedule: ${composed.effectiveCronExpression} (fencing=${composed.fencing}${composed.leaseSeconds ? `, leaseSeconds=${composed.leaseSeconds}` : ""})`,
          `Scope: ${composed.scope} · critical: ${composed.critical} · source: ${composed.sourcePointer}`,
          `Constraints: ${composed.constraints.length} · policyRefs: ${composed.policyRefs.length}`,
        ]
      : [
          `${catEntry.definitionId} (builder=${catEntry.builder}, domain=${catEntry.domain}, critical=${catEntry.critical})`,
          catEntry.summary,
          `Schedule: ${catEntry.defaultSchedule.expression} (fencing=${catEntry.defaultFencing}${catEntry.defaultLeaseSeconds ? `, defaultLeaseSeconds=${catEntry.defaultLeaseSeconds}` : ""})`,
          `Default instanceKey: ${catEntry.defaultInstanceKey} · constraints: ${catEntry.constraints.length} · policyRefs: ${catEntry.policyRefs.length}`,
        ];
    return emitResult(json, {
      command: "jobs show",
      state: "complete",
      exitCode: 0,
      mode: loadedApp ? "app" : "catalog",
      target,
      ...(composed ? { job: composed } : {}),
      ...(catEntry ? { catalogEntry: catEntry } : {}),
    }, lines.join("\n"));
  }

  if (subcommand === "explain") {
    if (positionals.length !== 2 || !positionals[1]?.trim()) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", "`openlup jobs explain` requires exactly one <code-or-job-id>.", "Missing or extra positional argument.", "Run `openlup jobs explain <code-or-job-id> [--app <module>] [--json]`.", "openlup jobs list");
      return emitResult(json, { command: "jobs explain", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }
    const target = positionals[1].trim();
    const diag = DIAGNOSTIC_EXPLANATIONS.get(target) ?? DIAGNOSTIC_EXPLANATIONS.get(target.split(":")[0]);
    if (diag) {
      const text = `${diag.code} (${diag.severity})\nSummary: ${diag.summary}\nCause: ${diag.cause}\nFix: ${diag.fix}\nRecheck: ${diag.recheck}`;
      return emitResult(json, {
        command: "jobs explain",
        state: "complete",
        exitCode: 0,
        kind: "diagnostic_code",
        explanation: diag,
      }, text);
    }
    const composed = loadedApp ? resolveComposedJob(loadedApp.composition, target) : undefined;
    const catEntry = resolveCatalogEntry(catalog, composed?.definitionId ?? target);
    if (composed || catEntry) {
      const entry = composed ?? catEntry;
      const policyLines = (entry.policyRefs ?? []).map(p =>
        `  - ${p.key} [${p.deliveryMode}] author=${p.author} consumer=${p.consumer} effective=${p.effectiveTiming} rails=${p.supportedRails.join("/")} frozen=${p.frozenRecordImpact}`);
      const constraintLines = (entry.constraints ?? []).map(c =>
        `  - ${c.kind}: ${c.summary ?? c.reason}`);
      const text = [
        `${composed ? composed.instanceKey : catEntry.definitionId} (definition)`,
        catEntry ? catEntry.summary : `Custom/store job (${composed.sourcePointer})`,
        `Fencing: ${composed ? composed.fencing : catEntry.defaultFencing}`,
        ...(constraintLines.length > 0 ? ["Constraints:", ...constraintLines] : ["Constraints: none"]),
        ...(policyLines.length > 0 ? ["Policy refs (6 commercial facts):", ...policyLines] : ["Policy refs: none"]),
      ].join("\n");
      return emitResult(json, {
        command: "jobs explain",
        state: "complete",
        exitCode: 0,
        kind: "job_definition",
        target,
        ...(composed ? { job: composed } : {}),
        ...(catEntry ? { catalogEntry: catEntry } : {}),
      }, text);
    }

    const unknownInfo = DIAGNOSTIC_EXPLANATIONS.get("OPENLUP_E_JOB_EXPLAIN_UNKNOWN");
    const finding = makeFinding("OPENLUP_E_JOB_EXPLAIN_UNKNOWN", `Unknown diagnostic code or job id "${target}".`, unknownInfo.cause, unknownInfo.fix, unknownInfo.recheck);
    return emitResult(json, {
      command: "jobs explain",
      state: "unknown",
      exitCode: 2,
      target,
      findings: [finding],
    }, `${finding.code}: ${finding.observed}\nFix: ${finding.fix}`);
  }

  if (subcommand === "doctor") {
    if (positionals.length !== 1) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", "Unexpected positional arguments for `openlup jobs doctor`.", "doctor accepts only flags.", "Run `openlup jobs doctor --app <module> [--json]`.", "openlup jobs --help");
      return emitResult(json, { command: "jobs doctor", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }
    const runnerMode = values["runner-mode"] ?? loadedApp?.runnerMode ?? "http-cron";
    if (!["http-cron", "worker", "none"].includes(runnerMode)) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", `Unsupported --runner-mode "${runnerMode}".`, "runnerMode must be http-cron, worker, or none.", "Pass `--runner-mode http-cron|worker|none`.", "openlup jobs --help");
      return emitResult(json, { command: "jobs doctor", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }
    let tickGranularitySeconds;
    let hostTimeoutBudgetSeconds;
    try {
      tickGranularitySeconds = parsePositiveIntOption(values["tick-granularity-seconds"], "--tick-granularity-seconds");
      hostTimeoutBudgetSeconds = parsePositiveIntOption(values["host-timeout-seconds"], "--host-timeout-seconds");
    } catch {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", "Invalid positive integer flag in `openlup jobs doctor`.", "--tick-granularity-seconds and --host-timeout-seconds require positive integers.", "Pass positive integer seconds.", "openlup jobs --help");
      return emitResult(json, { command: "jobs doctor", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }

    if (values["as-of"] !== undefined && !Number.isFinite(Date.parse(values["as-of"]))) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", `Invalid --as-of timestamp "${values["as-of"]}".`, "asOf must be a valid ISO-8601 date-time string.", "Pass e.g. `--as-of 2099-01-01T00:00:00.000Z` or omit it.", "openlup jobs --help");
      return emitResult(json, { command: "jobs doctor", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }

    if (appNotMounted) {
      const info = DIAGNOSTIC_EXPLANATIONS.get("OPENLUP_JOBS_NOT_MOUNTED");
      const finding = makeFinding(
        "OPENLUP_JOBS_NOT_MOUNTED",
        info.summary,
        info.cause,
        info.fix,
        `openlup jobs doctor --app ${values.app}${json ? " --json" : ""}`,
      );
      return emitResult(json, {
        command: "jobs doctor",
        state: "skipped",
        reason: "not_configured",
        exitCode: 0,
        findings: [finding],
      }, `jobs doctor: skipped (not_configured)\n${finding.observed}\nFix: ${finding.fix}`);
    }

    if (!loadedApp) {
      const info = DIAGNOSTIC_EXPLANATIONS.get("OPENLUP_E_JOBS_APP_UNKNOWN");
      const finding = makeFinding(
        "OPENLUP_E_JOBS_APP_UNKNOWN",
        "No application jobs composition was loaded.",
        info.cause,
        info.fix,
        info.recheck,
      );
      return emitResult(json, {
        command: "jobs doctor",
        state: "unknown",
        exitCode: 2,
        findings: [finding],
      }, `jobs doctor: unknown\n${finding.code}: ${finding.observed}\nFix: ${finding.fix}`);
    }

    const asOf = values["as-of"] ?? loadedApp.asOf ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(asOf))) {
      const finding = makeFinding("OPENLUP_E_CLI_INPUT", `Invalid --as-of timestamp "${asOf}".`, "asOf must be a valid ISO-8601 date-time string.", "Pass e.g. `--as-of 2099-01-01T00:00:00.000Z` or omit it.", "openlup jobs --help");
      return emitResult(json, { command: "jobs doctor", state: "refused", exitCode: 64, findings: [finding] }, `${finding.code}: ${finding.observed}`);
    }

    let report;
    let cronManifest;
    try {
      // eslint-disable-next-line openlup/import-boundaries -- tool entry inspects installed composition contracts only under explicit --app
      const { evaluateJobHealth, projectCronManifest } = await import("@openlup/platform/composition");
      const effectiveTick = tickGranularitySeconds ?? loadedApp.tickGranularitySeconds ?? 60;
      const effectiveHostTimeout = hostTimeoutBudgetSeconds ?? loadedApp.hostTimeoutBudgetSeconds;
      report = evaluateJobHealth({
        composition: loadedApp.composition,
        asOf,
        runnerMode,
        tickGranularitySeconds: effectiveTick,
        ...(effectiveHostTimeout !== undefined ? { hostTimeoutBudgetSeconds: effectiveHostTimeout } : {}),
        ...(loadedApp.runtimeIdentityStatus ? { runtimeIdentityStatus: loadedApp.runtimeIdentityStatus } : {}),
        ...(loadedApp.observations ? { observations: loadedApp.observations } : {}),
      });
      cronManifest = runnerMode === "http-cron"
        ? projectCronManifest(loadedApp.composition, { tickGranularitySeconds: effectiveTick })
        : null;
    } catch (error) {
      const rawCode = error instanceof Error ? error.message.split(":")[0] : "";
      const known = DIAGNOSTIC_EXPLANATIONS.get(rawCode);
      const finding = makeFinding(
        "OPENLUP_E_CLI_FAILURE",
        known
          ? `Job health evaluation failed (${known.code}).`
          : "Evaluating job health or cron manifest failed cleanly.",
        known ? known.cause : "The supplied composition or observations triggered an internal evaluation error.",
        known ? known.fix : "Verify the --app composition, schedules, and observation timestamps, then rerun `openlup jobs doctor`.",
        `openlup jobs doctor --app ${values.app}${json ? " --json" : ""}`,
      );
      return emitResult(json, {
        command: "jobs doctor",
        state: "failed",
        exitCode: 74,
        findings: [finding],
      }, `${finding.code}: ${finding.observed}`);
    }

    const exitCode = report.ok ? 0 : 1;
    const lines = [
      `jobs doctor: ${report.status} (store=${loadedApp.composition.projection.storeId}, runnerMode=${report.runnerMode}, digest=${report.definitionDigest})`,
      ...report.jobs.map(j =>
        `- ${j.instanceKey}: supported=${j.supported} bound=${j.bound} proven=${j.proven} interval=${j.effectiveIntervalSeconds}s gap=${j.projectedMaxGapSeconds}s paused=${j.paused} running=${j.running}`),
      ...report.findings.map(f =>
        `[${f.severity}] ${f.code}${f.instanceKey ? ` (${f.instanceKey})` : ""}: ${f.observed}\n  Cause: ${f.cause}\n  Fix: ${f.fix}\n  Recheck: ${f.recheck}`),
    ];
    return emitResult(json, {
      command: "jobs doctor",
      state: report.status,
      exitCode,
      report,
      ...(cronManifest ? { cronManifest } : {}),
    }, lines.join("\n"));
  }
}
