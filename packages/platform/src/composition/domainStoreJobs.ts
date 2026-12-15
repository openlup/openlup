import type { ScheduledJob, ScheduledJobFencing } from "../scheduler/index.js";
import type {
  StoreJobConstraint,
  StoreJobDefinition,
  StoreJobEditability,
  StoreJobPolicyRef,
  StoreJobScheduleSpec,
} from "./storeJobs.js";

/** Persistence-neutral SQL query executor accepted by diagnostic/retention store jobs without requiring `pg`. @experimental */
export interface StoreJobSqlExecutor {
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }>;
}

/** Bounded retention options for `createJobRunsPruneStoreJob`. @experimental */
export interface StoreJobRunPruneOptions {
  readonly olderThanDays?: number;
  readonly batchLimit?: number;
  readonly protectedRunIds?: readonly string[];
}

/** Bounded retention batch counts returned to `createJobRunsPruneStoreJob`. @experimental */
export interface StoreJobRunPruneResult {
  readonly deletedCount: number;
  readonly remainingEligible: number;
}

// settings-candidate: excluded (runtime host safety margin invariant, not a merchant policy setting)
/** Default minimum headroom (ms) between job budget/timeout and host execution limit. @experimental */
export const DEFAULT_HOST_MARGIN_MS = 2000;

/** Inputs for `assertHostBudgetMargin`. @experimental */
export interface HostBudgetMarginInput {
  readonly budgetMs?: number;
  readonly timeoutMs?: number;
  readonly hostTimeoutMs?: number;
  readonly minMarginMs?: number;
  readonly jobId?: string;
}

/** Shared fields accepted by thin domain `StoreJobDefinition` builders. @experimental */
export interface DomainStoreJobCommonOptions {
  readonly instanceKey?: string;
  readonly scope?: string;
  readonly aliases?: readonly string[];
  readonly requiredEffects?: readonly string[];
  readonly editability?: StoreJobEditability;
  readonly sourcePointer?: string;
  readonly schedule?: StoreJobScheduleSpec;
  readonly httpPath?: string;
  readonly critical?: boolean;
  readonly constraints?: readonly StoreJobConstraint[];
  readonly policyRefs?: readonly StoreJobPolicyRef[];
  readonly runtimeDefaults?: Readonly<Record<string, unknown>>;
  readonly hostTimeoutMs?: number;
  readonly minMarginMs?: number;
}

/** Result summary accepted by subscription renewal/care domain job builders. @experimental */
export interface DomainJobRunSummaryInput {
  readonly checked?: number;
  readonly updated?: number;
  readonly failures?: number;
  readonly skipped?: boolean;
  readonly reason?: string;
}

/** Structural options for `createOutboxDispatchStoreJob`. @experimental */
export interface OutboxDispatchStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly requiredEffects: readonly string[];
  readonly budgetMs?: number;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly maxEventsPerRun?: number;
  readonly maxAttempts?: number;
  readonly visibilitySeconds?: number;
  readonly runDispatch: (context: { readonly instanceKey: string }) => Promise<DomainJobRunSummaryInput | void>;
}

/** Structural options for `createSubscriptionRenewalStoreJob`. @experimental */
export interface SubscriptionRenewalStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly population: string;
  readonly fencing?: ScheduledJobFencing;
  readonly leaseSeconds?: number;
  readonly batchLimit?: number;
  readonly timeoutMs?: number;
  readonly runRenewalGroup: (context: { readonly population: string }) => Promise<unknown>;
  readonly summarize?: (result: unknown) => DomainJobRunSummaryInput;
}

/** Structural options for `createSubscriptionCareStoreJob`. @experimental */
export interface SubscriptionCareStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly fencing?: ScheduledJobFencing;
  readonly leaseSeconds?: number;
  readonly batchLimit?: number;
  readonly timeoutMs?: number;
  readonly runCare: (context: { readonly scope: string }) => Promise<unknown>;
  readonly summarize?: (result: unknown) => DomainJobRunSummaryInput;
}

/** Structural options for `createCheckoutRecoveryStoreJob`. @experimental */
export interface CheckoutRecoveryStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly fencing?: ScheduledJobFencing;
  readonly leaseSeconds?: number;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
  readonly runRecovery: () => Promise<unknown>;
  readonly summarize?: (result: unknown) => DomainJobRunSummaryInput;
}

/** Structural options for `createPromotionClaimSweepStoreJob`. @experimental */
export interface PromotionClaimSweepStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly leaseSeconds?: number;
  readonly limit?: number;
  readonly claimLeaseMinutes?: number;
  readonly graceMinutes?: number;
  readonly now?: () => Promise<string> | string;
  readonly sweep: (input: {
    readonly now: string;
    readonly limit: number;
    readonly claimLeaseMinutes: number;
    readonly graceMinutes: number;
  }) => Promise<{ readonly checked: number; readonly cancelled?: number; readonly updated?: number }>;
}

/** Structural options for `createPlatformWatchdogStoreJob`. @experimental */
export interface PlatformWatchdogStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly now?: () => Promise<string> | string;
  readonly runWatchdog: (input: { readonly now: string }) => Promise<DomainJobRunSummaryInput | void>;
}

/** Structural options for `createJobRunsPruneStoreJob`. @experimental */
export interface JobRunsPruneStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly leaseSeconds?: number;
  readonly olderThanDays?: number;
  readonly batchLimit?: number;
  readonly maxBatches?: number;
  readonly protectedRunIds?: readonly string[];
  readonly executor?: StoreJobSqlExecutor;
  readonly prune?: (options: StoreJobRunPruneOptions) => Promise<StoreJobRunPruneResult>;
}

/** Structural options for `createCustomerDiagnosticPruneStoreJob`. @experimental */
export interface CustomerDiagnosticPruneStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly leaseSeconds?: number;
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly executor?: StoreJobSqlExecutor;
  readonly pruneBatch?: (batchSize: number) => Promise<Record<string, unknown>>;
}

/** Neutral email-health assessment snapshot consumed by `createEmailHealthWatchdogStoreJob`. @experimental */
export interface EmailHealthEvaluationResult {
  readonly healthy: boolean;
  readonly failureRatio?: number;
  readonly breaches: readonly { readonly code: string; readonly detail: string }[];
}

/** Neutral metrics + evaluation ports for `createEmailHealthWatchdogStoreJob`. @experimental */
export interface EmailHealthWatchdogStoreJobOptions extends DomainStoreJobCommonOptions {
  readonly leaseSeconds?: number;
  readonly timeoutMs?: number;
  readonly failOnBreach?: boolean;
  readonly readMetrics: () => Promise<{
    readonly attempted: number;
    readonly sent?: number;
    readonly failed?: number;
    readonly delayed?: number;
    readonly permanentFailures?: number;
    readonly stuckProcessing?: number;
    readonly stuckScheduled?: number;
  }>;
  readonly evaluate: (metrics: {
    readonly attempted: number;
    readonly sent: number;
    readonly failed: number;
    readonly delayed: number;
    readonly permanentFailures: number;
    readonly stuckProcessing: number;
    readonly stuckScheduled: number;
  }) => EmailHealthEvaluationResult | Promise<EmailHealthEvaluationResult>;
  readonly onAssessment?: (assessment: EmailHealthEvaluationResult) => Promise<void> | void;
}

function assertPositiveFinite(value: number | undefined, code: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
    throw new Error(code);
  }
}

function assertPositiveInt(value: number | undefined, fallback: number, code: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) throw new Error(code);
  return resolved;
}

function assertBoundedInt(value: number | undefined, fallback: number, min: number, max: number, code: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) throw new Error(code);
  return resolved;
}

/**
 * Enforce at least `minMarginMs` (default 2000 ms) between a job's configured work timeout/budget
 * and its hosting execution timeout budget.
 * @experimental
 */
export function assertHostBudgetMargin(input: HostBudgetMarginInput): void {
  const minMarginMs = input.minMarginMs ?? DEFAULT_HOST_MARGIN_MS;
  if (typeof minMarginMs !== "number" || !Number.isFinite(minMarginMs) || minMarginMs < 0) {
    throw new Error("store_job_host_margin_invalid");
  }
  assertPositiveFinite(input.budgetMs, "store_job_timeout_invalid");
  assertPositiveFinite(input.timeoutMs, "store_job_timeout_invalid");
  assertPositiveFinite(input.hostTimeoutMs, "store_job_timeout_invalid");
  if (input.hostTimeoutMs === undefined) return;
  const effectiveWorkMs = Math.max(input.budgetMs ?? 0, input.timeoutMs ?? 0);
  if (effectiveWorkMs > 0 && effectiveWorkMs + minMarginMs > input.hostTimeoutMs) {
    const label = input.jobId?.trim() || "job";
    throw new Error(
      `store_job_host_margin_exceeded:${label}:${effectiveWorkMs}+${minMarginMs}>${input.hostTimeoutMs}`,
    );
  }
}

function resolveSingleLeaseOwner(
  definitionId: string,
  fencing: ScheduledJobFencing,
  leaseSeconds: number | undefined,
  defaultOuterLeaseSeconds?: number,
): { readonly fencing: ScheduledJobFencing; readonly lease?: { readonly seconds: number } } {
  if (fencing === "self_fenced") {
    if (leaseSeconds !== undefined) {
      throw new Error(`store_job_double_lease_forbidden:${definitionId}`);
    }
    return { fencing: "self_fenced" };
  }
  const seconds = assertPositiveInt(leaseSeconds, defaultOuterLeaseSeconds ?? 0, `store_job_lease_required:${definitionId}`);
  return { fencing: "outer_lease", lease: { seconds } };
}

function toScheduledSummary(result: unknown): { checked: number; updated: number; failures: number; skipped: boolean; reason?: string } {
  if (!result || typeof result !== "object") return { checked: 0, updated: 0, failures: 0, skipped: false };
  const r = result as DomainJobRunSummaryInput;
  return {
    checked: typeof r.checked === "number" ? r.checked : 0,
    updated: typeof r.updated === "number" ? r.updated : 0,
    failures: typeof r.failures === "number" ? r.failures : 0,
    skipped: r.skipped === true,
    ...(typeof r.reason === "string" && r.reason.trim().length > 0 ? { reason: r.reason.trim() } : {}),
  };
}

function sumDiagnosticPruned(row: unknown): number {
  if (!row || typeof row !== "object") throw new Error("customer_diagnostic_prune_response_invalid");
  const r = row as Record<string, unknown>;
  const keys = ["eventsDeleted", "segmentsDeleted", "limitsDeleted", "accessDeleted"] as const;
  let total = 0;
  let sawKnown = false;
  for (const key of keys) {
    if (r[key] === undefined) continue;
    if (typeof r[key] !== "number" || !Number.isInteger(r[key]) || r[key] < 0) {
      throw new Error("customer_diagnostic_prune_response_invalid");
    }
    total += r[key];
    sawKnown = true;
  }
  if (!sawKnown) throw new Error("customer_diagnostic_prune_response_invalid");
  return total;
}

const SUBSCRIPTION_RENEWAL_POLICY_REFS: readonly StoreJobPolicyRef[] = Object.freeze([
  {
    key: "subscriptions.retrySchedule",
    author: "commerce/admin",
    consumer: "subscriptions/nativeRetryDriver",
    effectiveTiming: "next_retry_attempt",
    supportedRails: ["native", "managed"],
    frozenRecordImpact: "existing_scheduled_obligation_timestamps_retained_for_opened_rungs",
    deliveryMode: "database",
  },
  {
    key: "inventory_renewal_protection",
    author: "commerce/admin",
    consumer: "subscriptions/stockWaitStore",
    effectiveTiming: "next_renewal_admission",
    supportedRails: ["native"],
    frozenRecordImpact: "active_reservations_retained",
    deliveryMode: "database",
  },
  {
    key: "subscriptions.renewalTaxDeferralCapHours",
    author: "store/code",
    consumer: "subscriptions/nativeSubscriptionBinding",
    effectiveTiming: "next_net_fixed_deferral_check",
    supportedRails: ["native"],
    frozenRecordImpact: "existing_cycle_snapshots_unchanged",
    deliveryMode: "code",
  },
  {
    key: "subscriptions.renewalPriceChanges",
    author: "store/code",
    consumer: "subscriptions/packageEditor",
    effectiveTiming: "explicit_customer_edit_only",
    supportedRails: ["native"],
    frozenRecordImpact: "frozen_cycle_snapshot_locked",
    deliveryMode: "code",
  },
]);

const SUBSCRIPTION_CARE_POLICY_REFS: readonly StoreJobPolicyRef[] = Object.freeze([
  {
    key: "subscriber_winback_policy",
    author: "commerce/admin",
    consumer: "subscriptions/postgresWinback",
    effectiveTiming: "next_care_run",
    supportedRails: ["native", "managed"],
    frozenRecordImpact: "already_sent_delivery_receipts_preserved",
    deliveryMode: "database",
  },
  {
    key: "subscriptions.winbackEpisodeDeduplication",
    author: "store/code",
    consumer: "subscriptions/postgresWinback",
    effectiveTiming: "per_cancellation_episode",
    supportedRails: ["native", "managed"],
    frozenRecordImpact: "prior_winback_receipts_immutable",
    deliveryMode: "code",
  },
]);

const CHECKOUT_RECOVERY_POLICY_REFS: readonly StoreJobPolicyRef[] = Object.freeze([
  {
    key: "checkout_recovery_reminders",
    author: "commerce/admin",
    consumer: "commerce/checkoutRecoveryReminders",
    effectiveTiming: "next_reminder_episode",
    supportedRails: ["native"],
    frozenRecordImpact: "in_flight_episode_schedule_retained",
    deliveryMode: "database",
  },
  {
    key: "checkout.resumeWindowMinutes",
    author: "store/code",
    consumer: "commerce/checkoutDraftService",
    effectiveTiming: "next_checkout_session",
    supportedRails: ["native", "managed"],
    frozenRecordImpact: "open_unpaid_orders_keep_recorded_expiry",
    deliveryMode: "code",
  },
]);

const PROMOTION_CLAIM_SWEEP_POLICY_REFS: readonly StoreJobPolicyRef[] = Object.freeze([
  {
    key: "promotion_claim_hold_hours",
    author: "commerce/admin",
    consumer: "promotions/postgresPromotionClaimSweep",
    effectiveTiming: "next_claim_creation",
    supportedRails: ["native"],
    frozenRecordImpact: "existing_held_claims_keep_recorded_expires_at",
    deliveryMode: "database",
  },
]);

/**
 * Thin `StoreJobDefinition` builder for transactional outbox dispatch (`self_fenced`, non-empty `requiredEffects`).
 * @experimental
 */
export function createOutboxDispatchStoreJob(options: OutboxDispatchStoreJobOptions): StoreJobDefinition {
  const effects = options.requiredEffects.map((e) => e.trim()).filter((e) => e.length > 0);
  if (effects.length === 0) throw new Error("store_job_required_effects_empty:outbox-dispatch");
  if ((options as { lease?: unknown; leaseSeconds?: unknown }).lease !== undefined
    || (options as { leaseSeconds?: unknown }).leaseSeconds !== undefined) {
    throw new Error("store_job_double_lease_forbidden:outbox-dispatch");
  }
  const instanceKey = options.instanceKey?.trim() || "outbox-dispatch";
  assertHostBudgetMargin({
    budgetMs: options.budgetMs,
    timeoutMs: options.timeoutMs,
    hostTimeoutMs: options.hostTimeoutMs,
    minMarginMs: options.minMarginMs,
    jobId: instanceKey,
  });
  const marginSeconds = Math.ceil((options.minMarginMs ?? DEFAULT_HOST_MARGIN_MS) / 1000);
  const run: ScheduledJob["run"] = async () => toScheduledSummary(await options.runDispatch({ instanceKey }));
  return {
    definitionId: "outbox-dispatch",
    instanceKey,
    scope: options.scope?.trim() || "store",
    ...(options.aliases ? { aliases: options.aliases } : {}),
    requiredEffects: effects,
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createOutboxDispatchStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/2 * * * *" },
    fencing: "self_fenced",
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? true,
    constraints: options.constraints ?? [{
      kind: "min_host_margin_seconds",
      marginSeconds,
      reason: "Transactional outbox softBudgetMs must leave at least 2 seconds before host route timeout.",
    }],
    ...(options.policyRefs ? { policyRefs: options.policyRefs } : {}),
    runtimeDefaults: options.runtimeDefaults ?? {
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
      ...(options.maxEventsPerRun !== undefined ? { maxEventsPerRun: options.maxEventsPerRun } : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.visibilitySeconds !== undefined ? { visibilitySeconds: options.visibilitySeconds } : {}),
      ...(options.budgetMs !== undefined ? { softBudgetMs: options.budgetMs } : {}),
    },
    run,
  };
}

/**
 * Thin whole-process `StoreJobDefinition` builder for subscription renewals (`expire -> retry -> stock-wait -> due`).
 * @experimental
 */
export function createSubscriptionRenewalStoreJob(options: SubscriptionRenewalStoreJobOptions): StoreJobDefinition {
  const population = options.population.trim();
  if (!population) throw new Error("subscription_population_required");
  const instanceKey = options.instanceKey?.trim() || `subscription-renewal:${population}`;
  assertHostBudgetMargin({
    timeoutMs: options.timeoutMs,
    hostTimeoutMs: options.hostTimeoutMs,
    minMarginMs: options.minMarginMs,
    jobId: instanceKey,
  });
  const leaseBinding = resolveSingleLeaseOwner("subscription-renewal", options.fencing ?? "self_fenced", options.leaseSeconds);
  const run: ScheduledJob["run"] = async () => {
    const raw = await options.runRenewalGroup({ population });
    return toScheduledSummary(options.summarize ? options.summarize(raw) : raw);
  };
  return {
    definitionId: "subscription-renewal",
    instanceKey,
    scope: options.scope?.trim() || population,
    aliases: options.aliases ?? ["subscriptions-renewal"],
    ...(options.requiredEffects ? { requiredEffects: options.requiredEffects } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createSubscriptionRenewalStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/5 * * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? true,
    ...(options.constraints ? { constraints: options.constraints } : {}),
    policyRefs: options.policyRefs ?? SUBSCRIPTION_RENEWAL_POLICY_REFS,
    runtimeDefaults: options.runtimeDefaults ?? {
      ...(options.batchLimit !== undefined ? { batchLimit: options.batchLimit } : {}),
      population,
    },
    run,
  };
}

/**
 * Thin `StoreJobDefinition` builder for subscription care (`auto-resume`, lifecycle notices, winback).
 * @experimental
 */
export function createSubscriptionCareStoreJob(options: SubscriptionCareStoreJobOptions): StoreJobDefinition {
  const scope = options.scope?.trim() || "store";
  const instanceKey = options.instanceKey?.trim() || `subscription-care:${scope}`;
  assertHostBudgetMargin({
    timeoutMs: options.timeoutMs,
    hostTimeoutMs: options.hostTimeoutMs,
    minMarginMs: options.minMarginMs,
    jobId: instanceKey,
  });
  const leaseBinding = resolveSingleLeaseOwner("subscription-care", options.fencing ?? "self_fenced", options.leaseSeconds);
  const run: ScheduledJob["run"] = async () => {
    const raw = await options.runCare({ scope });
    return toScheduledSummary(options.summarize ? options.summarize(raw) : raw);
  };
  return {
    definitionId: "subscription-care",
    instanceKey,
    scope,
    ...(options.aliases ? { aliases: options.aliases } : {}),
    ...(options.requiredEffects ? { requiredEffects: options.requiredEffects } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createSubscriptionCareStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/15 * * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? false,
    ...(options.constraints ? { constraints: options.constraints } : {}),
    policyRefs: options.policyRefs ?? SUBSCRIPTION_CARE_POLICY_REFS,
    runtimeDefaults: options.runtimeDefaults ?? {
      ...(options.batchLimit !== undefined ? { batchLimit: options.batchLimit } : {}),
    },
    run,
  };
}

/**
 * Thin `StoreJobDefinition` builder for abandoned checkout / expired link recovery waves.
 * @experimental
 */
export function createCheckoutRecoveryStoreJob(options: CheckoutRecoveryStoreJobOptions): StoreJobDefinition {
  const scope = options.scope?.trim() || "store";
  const instanceKey = options.instanceKey?.trim() || `checkout-recovery:${scope}`;
  assertHostBudgetMargin({
    timeoutMs: options.timeoutMs,
    hostTimeoutMs: options.hostTimeoutMs,
    minMarginMs: options.minMarginMs,
    jobId: instanceKey,
  });
  const leaseBinding = resolveSingleLeaseOwner("checkout-recovery", options.fencing ?? "outer_lease", options.leaseSeconds, 300);
  const run: ScheduledJob["run"] = async () => {
    const raw = await options.runRecovery();
    return toScheduledSummary(options.summarize ? options.summarize(raw) : raw);
  };
  return {
    definitionId: "checkout-recovery",
    instanceKey,
    scope,
    ...(options.aliases ? { aliases: options.aliases } : {}),
    ...(options.requiredEffects ? { requiredEffects: options.requiredEffects } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createCheckoutRecoveryStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/15 * * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? false,
    ...(options.constraints ? { constraints: options.constraints } : {}),
    policyRefs: options.policyRefs ?? CHECKOUT_RECOVERY_POLICY_REFS,
    runtimeDefaults: options.runtimeDefaults ?? {
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    },
    run,
  };
}

/**
 * Thin `StoreJobDefinition` builder for `promotion-claim-sweep` (`outer_lease`, SQL <= 15 m readiness gap).
 * @experimental
 */
export function createPromotionClaimSweepStoreJob(options: PromotionClaimSweepStoreJobOptions): StoreJobDefinition {
  const limit = assertBoundedInt(options.limit, 50, 1, 1000, "promotion_claim_sweep_limit_invalid");
  const claimLeaseMinutes = assertPositiveInt(options.claimLeaseMinutes, 15, "promotion_claim_sweep_lease_minutes_invalid");
  const graceMinutes = assertBoundedInt(options.graceMinutes, 5, 0, 1440, "promotion_claim_sweep_grace_minutes_invalid");
  const leaseBinding = resolveSingleLeaseOwner("promotion-claim-sweep", "outer_lease", options.leaseSeconds, 300);
  const instanceKey = options.instanceKey?.trim() || "promotion-claim-sweep";
  return {
    definitionId: "promotion-claim-sweep",
    instanceKey,
    scope: options.scope?.trim() || "catalog",
    ...(options.aliases ? { aliases: options.aliases } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createPromotionClaimSweepStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/5 * * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? true,
    constraints: options.constraints ?? [{
      kind: "max_success_gap_seconds",
      maxSeconds: 900,
      source: "db/platform/migrations/20261128010000_catalog_order_checkout_protection.sql",
      reason: "Catalog promotion readiness requires promotion-claim-sweep success within the last 15 minutes.",
    }],
    policyRefs: options.policyRefs ?? PROMOTION_CLAIM_SWEEP_POLICY_REFS,
    runtimeDefaults: options.runtimeDefaults ?? { limit, claimLeaseMinutes, graceMinutes },
    run: async () => {
      const now = options.now ? await options.now() : new Date().toISOString();
      const counts = await options.sweep({ now, limit, claimLeaseMinutes, graceMinutes });
      return {
        checked: counts.checked,
        updated: counts.updated ?? counts.cancelled ?? 0,
        failures: 0,
        skipped: false,
      };
    },
  };
}

/**
 * Thin `StoreJobDefinition` builder for `platform-watchdog` (`self_fenced`, SQL <= 6 h `promotionReady` heartbeat).
 * @experimental
 */
export function createPlatformWatchdogStoreJob(options: PlatformWatchdogStoreJobOptions): StoreJobDefinition {
  if ((options as { leaseSeconds?: unknown }).leaseSeconds !== undefined) {
    throw new Error("store_job_double_lease_forbidden:platform-watchdog");
  }
  const instanceKey = options.instanceKey?.trim() || "platform-watchdog";
  return {
    definitionId: "platform-watchdog",
    instanceKey,
    scope: options.scope?.trim() || "platform",
    ...(options.aliases ? { aliases: options.aliases } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createPlatformWatchdogStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/5 * * * *" },
    fencing: "self_fenced",
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? true,
    constraints: options.constraints ?? [{
      kind: "max_success_gap_seconds",
      maxSeconds: 21_600,
      source: "db/platform/migrations/20261128010000_catalog_order_checkout_protection.sql",
      reason: "Catalog promotion readiness requires platform-watchdog promotionReady=true within the last 6 hours.",
    }],
    ...(options.policyRefs ? { policyRefs: options.policyRefs } : {}),
    runtimeDefaults: options.runtimeDefaults ?? {},
    run: async () => {
      const now = options.now ? await options.now() : new Date().toISOString();
      return toScheduledSummary(await options.runWatchdog({ now }));
    },
  };
}

function normalizeProtectedRunIds(ids: readonly string[] | undefined): string[] {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids ?? []) {
    const trimmed = raw.trim();
    if (!uuidPattern.test(trimmed)) throw new Error("platform_job_runs_prune_invalid_protected_run_id");
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(lower);
    }
  }
  return normalized;
}

/**
 * Thin `StoreJobDefinition` builder for bounded `platform_job_runs_prune` retention.
 * @experimental
 */
export function createJobRunsPruneStoreJob(options: JobRunsPruneStoreJobOptions): StoreJobDefinition {
  const olderThanDays = assertBoundedInt(options.olderThanDays, 30, 1, 3650, "platform_job_runs_prune_invalid_retention_days");
  const batchLimit = assertBoundedInt(options.batchLimit, 1000, 1, 10000, "platform_job_runs_prune_invalid_batch_limit");
  const maxBatches = assertBoundedInt(options.maxBatches, 1, 1, 100, "platform_job_runs_prune_invalid_max_batches");
  const protectedRunIds = options.protectedRunIds ? normalizeProtectedRunIds(options.protectedRunIds) : undefined;
  const pruneFn = options.prune ?? (options.executor
    ? async (pruneOptions: StoreJobRunPruneOptions): Promise<StoreJobRunPruneResult> => {
        const res = await options.executor!.query(
          "SELECT deleted_count, remaining_eligible FROM public.platform_job_runs_prune($1, $2, $3::uuid[])",
          [pruneOptions.olderThanDays ?? olderThanDays, pruneOptions.batchLimit ?? batchLimit, pruneOptions.protectedRunIds ?? []],
        );
        const row = res.rows[0];
        if (!row || typeof row.deleted_count !== "number" || !Number.isInteger(row.deleted_count) || row.deleted_count < 0
          || typeof row.remaining_eligible !== "number" || !Number.isInteger(row.remaining_eligible) || row.remaining_eligible < 0) {
          throw new Error("platform_job_runs_prune_invalid_response");
        }
        return { deletedCount: row.deleted_count, remainingEligible: row.remaining_eligible };
      }
    : undefined);
  if (!pruneFn) throw new Error("platform_job_runs_prune_executor_required");
  const leaseBinding = resolveSingleLeaseOwner("platform-job-runs-prune", "outer_lease", options.leaseSeconds, 300);
  return {
    definitionId: "platform-job-runs-prune",
    instanceKey: options.instanceKey?.trim() || "platform-job-runs-prune",
    scope: options.scope?.trim() || "operations",
    ...(options.aliases ? { aliases: options.aliases } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createJobRunsPruneStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "15 */6 * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? false,
    ...(options.constraints ? { constraints: options.constraints } : {}),
    ...(options.policyRefs ? { policyRefs: options.policyRefs } : {}),
    runtimeDefaults: options.runtimeDefaults ?? { olderThanDays, batchLimit, maxBatches },
    run: async () => {
      let deletedTotal = 0;
      let remaining = 0;
      for (let batch = 0; batch < maxBatches; batch++) {
        const res = await pruneFn({
          olderThanDays,
          batchLimit,
          ...(protectedRunIds ? { protectedRunIds } : {}),
        });
        deletedTotal += res.deletedCount;
        remaining = res.remainingEligible;
        if (res.deletedCount === 0 || res.remainingEligible === 0) break;
      }
      return { checked: deletedTotal + remaining, updated: deletedTotal, failures: 0, skipped: false };
    },
  };
}

/**
 * Thin `StoreJobDefinition` builder for bounded `public.customer_diagnostic_prune_v1` cleanup (`1..500` rows/batch).
 * @experimental
 */
export function createCustomerDiagnosticPruneStoreJob(options: CustomerDiagnosticPruneStoreJobOptions): StoreJobDefinition {
  const batchSize = assertBoundedInt(options.batchSize, 500, 1, 500, "customer_diagnostic_prune_batch_invalid");
  const maxBatches = assertBoundedInt(options.maxBatches, 1, 1, 100, "customer_diagnostic_prune_max_batches_invalid");
  const pruneBatch = options.pruneBatch ?? (options.executor
    ? async (size: number) => {
        const result = await options.executor!.query("SELECT public.customer_diagnostic_prune_v1($1::integer) AS result", [size]);
        return result.rows[0]?.result as Record<string, unknown>;
      }
    : undefined);
  if (!pruneBatch) throw new Error("customer_diagnostic_prune_executor_required");
  const leaseBinding = resolveSingleLeaseOwner("customer-diagnostic-prune", "outer_lease", options.leaseSeconds, 300);
  return {
    definitionId: "customer-diagnostic-prune",
    instanceKey: options.instanceKey?.trim() || "customer-diagnostic-prune",
    scope: options.scope?.trim() || "operations",
    ...(options.aliases ? { aliases: options.aliases } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createCustomerDiagnosticPruneStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "30 3 * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? false,
    ...(options.constraints ? { constraints: options.constraints } : {}),
    ...(options.policyRefs ? { policyRefs: options.policyRefs } : {}),
    runtimeDefaults: options.runtimeDefaults ?? { batchSize, maxBatches },
    run: async () => {
      let updated = 0;
      let batches = 0;
      for (let i = 0; i < maxBatches; i++) {
        batches += 1;
        const deleted = sumDiagnosticPruned(await pruneBatch(batchSize));
        updated += deleted;
        if (deleted === 0) break;
      }
      return { checked: batches * batchSize, updated, failures: 0, skipped: false };
    },
  };
}

/**
 * Port-neutral `StoreJobDefinition` builder for email-health monitoring (zero environment reads or provider imports).
 * @experimental
 */
export function createEmailHealthWatchdogStoreJob(options: EmailHealthWatchdogStoreJobOptions): StoreJobDefinition {
  const instanceKey = options.instanceKey?.trim() || "email-health-watchdog";
  assertHostBudgetMargin({
    timeoutMs: options.timeoutMs,
    hostTimeoutMs: options.hostTimeoutMs,
    minMarginMs: options.minMarginMs,
    jobId: instanceKey,
  });
  const marginSeconds = Math.ceil((options.minMarginMs ?? DEFAULT_HOST_MARGIN_MS) / 1000);
  const leaseBinding = resolveSingleLeaseOwner("email-health-watchdog", "outer_lease", options.leaseSeconds, 300);
  return {
    definitionId: "email-health-watchdog",
    instanceKey,
    scope: options.scope?.trim() || "communications",
    ...(options.aliases ? { aliases: options.aliases } : {}),
    owner: "platform",
    editability: options.editability ?? "editable",
    sourcePointer: options.sourcePointer?.trim() || "packages/platform/src/composition/domainStoreJobs.ts#createEmailHealthWatchdogStoreJob",
    schedule: options.schedule ?? { kind: "cron", expression: "*/5 * * * *" },
    ...leaseBinding,
    ...(options.httpPath ? { httpPath: options.httpPath } : {}),
    critical: options.critical ?? true,
    constraints: options.constraints ?? [{
      kind: "min_host_margin_seconds",
      marginSeconds,
      reason: "Email-health watchdog timeout must preserve at least 2 seconds margin before host route timeout.",
    }],
    ...(options.policyRefs ? { policyRefs: options.policyRefs } : {}),
    runtimeDefaults: options.runtimeDefaults ?? { failOnBreach: options.failOnBreach ?? true },
    run: async () => {
      const raw = await options.readMetrics();
      const metrics = {
        attempted: raw.attempted,
        sent: raw.sent ?? 0,
        failed: raw.failed ?? 0,
        delayed: raw.delayed ?? 0,
        permanentFailures: raw.permanentFailures ?? 0,
        stuckProcessing: raw.stuckProcessing ?? 0,
        stuckScheduled: raw.stuckScheduled ?? 0,
      };
      const assessment = await options.evaluate(metrics);
      await options.onAssessment?.(assessment);
      const failOnBreach = options.failOnBreach ?? true;
      if (!assessment.healthy && failOnBreach) {
        const codes = assessment.breaches.map((b) => b.code).filter(Boolean).join(",") || "unhealthy";
        throw new Error(`email_health_watchdog_breach:${codes}`);
      }
      const failures = !assessment.healthy ? Math.max(1, assessment.breaches.length) : 0;
      const reason = !assessment.healthy ? assessment.breaches[0]?.code : undefined;
      return {
        checked: metrics.attempted,
        updated: assessment.breaches.length,
        failures,
        skipped: false,
        ...(reason ? { reason } : {}),
      };
    },
  };
}
