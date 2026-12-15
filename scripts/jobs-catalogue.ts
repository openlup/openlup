import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { StoreJobPolicyRef } from "@openlup/platform/composition";

export const jobsCatalogVersion = 1 as const;

const storeJobPolicyRefSchema = z.object({
  key: z.string().min(1),
  author: z.string().min(1),
  consumer: z.string().min(1),
  effectiveTiming: z.string().min(1),
  supportedRails: z.array(z.string().min(1)).min(1).readonly(),
  frozenRecordImpact: z.string().min(1),
  deliveryMode: z.enum(["code", "database", "runtime_override"]),
}).strict();

const jobCatalogConstraintSchema = z.object({
  kind: z.enum(["max_success_gap_seconds", "min_host_margin_seconds", "custom"]),
  code: z.string().min(1).optional(),
  maxSeconds: z.number().int().positive().optional(),
  marginSeconds: z.number().int().nonnegative().optional(),
  summary: z.string().min(1),
}).strict();

export const jobCatalogEntrySchema = z.object({
  definitionId: z.string().min(1),
  builder: z.string().min(1),
  defaultInstanceKey: z.string().min(1),
  domain: z.string().min(1),
  owner: z.literal("platform"),
  scope: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  defaultSchedule: z.object({
    kind: z.literal("cron"),
    expression: z.string().min(1),
  }).strict(),
  defaultFencing: z.enum(["self_fenced", "outer_lease"]),
  defaultLeaseSeconds: z.number().int().positive().nullable(),
  critical: z.boolean(),
  summary: z.string().min(1),
  searchTerms: z.string().min(1),
  runtimeDefaults: z.record(z.string(), z.unknown()),
  constraints: z.array(jobCatalogConstraintSchema).readonly(),
  policyRefs: z.array(storeJobPolicyRefSchema).readonly(),
  cliInspect: z.string().min(1),
}).strict();

export type JobCatalogEntry = z.infer<typeof jobCatalogEntrySchema>;

export const jobsCatalogSchema = z.object({
  schemaVersion: z.literal(jobsCatalogVersion),
  entries: z.array(jobCatalogEntrySchema).min(1),
}).strict();

export type JobsCatalog = z.infer<typeof jobsCatalogSchema>;

const rawEntries: readonly JobCatalogEntry[] = [
  {
    definitionId: "checkout-recovery",
    builder: "createCheckoutRecoveryStoreJob",
    defaultInstanceKey: "checkout-recovery:<scope>",
    domain: "commerce",
    owner: "platform",
    scope: "store",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "*/15 * * * *" },
    defaultFencing: "outer_lease",
    defaultLeaseSeconds: 300,
    critical: false,
    summary: "Run bounded abandoned-checkout and expired payment-link reminder waves while honoring in-flight episode schedules.",
    searchTerms: "checkout recovery abandoned cart reminder link expiry",
    runtimeDefaults: {},
    constraints: [],
    policyRefs: [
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
    ] satisfies readonly StoreJobPolicyRef[],
    cliInspect: "openlup jobs show checkout-recovery --json",
  },
  {
    definitionId: "customer-diagnostic-prune",
    builder: "createCustomerDiagnosticPruneStoreJob",
    defaultInstanceKey: "customer-diagnostic-prune",
    domain: "operations",
    owner: "platform",
    scope: "operations",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "30 3 * * *" },
    defaultFencing: "outer_lease",
    defaultLeaseSeconds: 300,
    critical: false,
    summary: "Prune expired customer-diagnostic events, segments, limits, and access rows in bounded batches (1..500 rows per batch across up to 100 batches via customer_diagnostic_prune_v1).",
    searchTerms: "diagnostics retention prune cleanup gdpr logs",
    runtimeDefaults: { batchSize: 500, maxBatches: 1 },
    constraints: [],
    policyRefs: [],
    cliInspect: "openlup jobs show customer-diagnostic-prune --json",
  },
  {
    definitionId: "email-health-watchdog",
    builder: "createEmailHealthWatchdogStoreJob",
    defaultInstanceKey: "email-health-watchdog",
    domain: "communications",
    owner: "platform",
    scope: "communications",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "*/5 * * * *" },
    defaultFencing: "outer_lease",
    defaultLeaseSeconds: 300,
    critical: true,
    summary: "Evaluate transactional email failure ratios, delays, and stuck queues against breach thresholds using port-neutral metrics.",
    searchTerms: "email health watchdog communications bounce stuck queue alerts",
    runtimeDefaults: { failOnBreach: true },
    constraints: [
      {
        kind: "min_host_margin_seconds",
        marginSeconds: 2,
        summary: "Email-health watchdog timeout must preserve at least 2 seconds margin before host route timeout.",
      },
    ],
    policyRefs: [],
    cliInspect: "openlup jobs show email-health-watchdog --json",
  },
  {
    definitionId: "outbox-dispatch",
    builder: "createOutboxDispatchStoreJob",
    defaultInstanceKey: "outbox-dispatch",
    domain: "commerce",
    owner: "platform",
    scope: "store",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "*/2 * * * *" },
    defaultFencing: "self_fenced",
    defaultLeaseSeconds: null,
    critical: true,
    summary: "Drain transactional outbox events and guarantee declared required downstream side effects without overlapping outer leases.",
    searchTerms: "outbox dispatch transactional events queue delivery crm email",
    runtimeDefaults: {},
    constraints: [
      {
        kind: "min_host_margin_seconds",
        marginSeconds: 2,
        summary: "Transactional outbox softBudgetMs must leave at least 2 seconds before host route timeout.",
      },
    ],
    policyRefs: [],
    cliInspect: "openlup jobs show outbox-dispatch --json",
  },
  {
    definitionId: "platform-job-runs-prune",
    builder: "createJobRunsPruneStoreJob",
    defaultInstanceKey: "platform-job-runs-prune",
    domain: "operations",
    owner: "platform",
    scope: "operations",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "15 */6 * * *" },
    defaultFencing: "outer_lease",
    defaultLeaseSeconds: 300,
    critical: false,
    summary: "Prune aged execution rows from the platform job-run ledger while protecting pinned run identifiers.",
    searchTerms: "job runs prune ledger retention history cleanup",
    runtimeDefaults: { olderThanDays: 30, batchLimit: 1000, maxBatches: 1 },
    constraints: [],
    policyRefs: [],
    cliInspect: "openlup jobs show platform-job-runs-prune --json",
  },
  {
    definitionId: "platform-watchdog",
    builder: "createPlatformWatchdogStoreJob",
    defaultInstanceKey: "platform-watchdog",
    domain: "platform",
    owner: "platform",
    scope: "platform",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "*/5 * * * *" },
    defaultFencing: "self_fenced",
    defaultLeaseSeconds: null,
    critical: true,
    summary: "Emit the platform heartbeat and refresh the catalog promotion readiness signal within the required freshness window.",
    searchTerms: "platform watchdog heartbeat promotion ready readiness catalog publish",
    runtimeDefaults: {},
    constraints: [
      {
        kind: "max_success_gap_seconds",
        maxSeconds: 21_600,
        summary: "Catalog promotion readiness requires platform-watchdog promotionReady=true within the last 6 hours.",
      },
    ],
    policyRefs: [],
    cliInspect: "openlup jobs show platform-watchdog --json",
  },
  {
    definitionId: "promotion-claim-sweep",
    builder: "createPromotionClaimSweepStoreJob",
    defaultInstanceKey: "promotion-claim-sweep",
    domain: "promotions",
    owner: "platform",
    scope: "catalog",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "*/5 * * * *" },
    defaultFencing: "outer_lease",
    defaultLeaseSeconds: 300,
    critical: true,
    summary: "Release expired promotion reservation claims within the readiness freshness window so catalog promotions remain publishable.",
    searchTerms: "promotions claim sweep hold release reservation catalog readiness",
    runtimeDefaults: { limit: 50, claimLeaseMinutes: 15, graceMinutes: 5 },
    constraints: [
      {
        kind: "max_success_gap_seconds",
        maxSeconds: 900,
        summary: "Catalog promotion readiness requires promotion-claim-sweep success within the last 15 minutes.",
      },
    ],
    policyRefs: [
      {
        key: "promotion_claim_hold_hours",
        author: "commerce/admin",
        consumer: "promotions/postgresPromotionClaimSweep",
        effectiveTiming: "next_claim_creation",
        supportedRails: ["native"],
        frozenRecordImpact: "existing_held_claims_keep_recorded_expires_at",
        deliveryMode: "database",
      },
    ] satisfies readonly StoreJobPolicyRef[],
    cliInspect: "openlup jobs show promotion-claim-sweep --json",
  },
  {
    definitionId: "subscription-care",
    builder: "createSubscriptionCareStoreJob",
    defaultInstanceKey: "subscription-care:<scope>",
    domain: "subscriptions",
    owner: "platform",
    scope: "store",
    aliases: [],
    defaultSchedule: { kind: "cron", expression: "*/15 * * * *" },
    defaultFencing: "self_fenced",
    defaultLeaseSeconds: null,
    critical: false,
    summary: "Process post-purchase subscription care including auto-resume, lifecycle notices, and bounded win-back episodes.",
    searchTerms: "subscription care winback auto resume lifecycle notices",
    runtimeDefaults: {},
    constraints: [],
    policyRefs: [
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
    ] satisfies readonly StoreJobPolicyRef[],
    cliInspect: "openlup jobs show subscription-care --json",
  },
  {
    definitionId: "subscription-renewal",
    builder: "createSubscriptionRenewalStoreJob",
    defaultInstanceKey: "subscription-renewal:<population>",
    domain: "subscriptions",
    owner: "platform",
    scope: "<population>",
    aliases: ["subscriptions-renewal"],
    defaultSchedule: { kind: "cron", expression: "*/5 * * * *" },
    defaultFencing: "self_fenced",
    defaultLeaseSeconds: null,
    critical: true,
    summary: "Execute the whole-process subscription renewal pipeline (expire, retry, stock-wait, due billing) under a single domain lock.",
    searchTerms: "subscription renewal recurring billing dunning retry stock wait expire",
    runtimeDefaults: {},
    constraints: [],
    policyRefs: [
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
    ] satisfies readonly StoreJobPolicyRef[],
    cliInspect: "openlup jobs show subscription-renewal --json",
  },
];

const paths = {
  catalog: "packages/platform/jobs-catalog.json",
  guide: "packages/core/docs/guide/how-to/operate/jobs-catalogue.md",
} as const;

export function buildJobsCatalog(): JobsCatalog {
  const sorted = [...rawEntries].sort((left, right) =>
    left.definitionId < right.definitionId ? -1 : left.definitionId > right.definitionId ? 1 : 0);
  if (new Set(sorted.map(entry => entry.definitionId)).size !== sorted.length) {
    throw new Error("Duplicate job definitionId");
  }
  return jobsCatalogSchema.parse({ schemaVersion: jobsCatalogVersion, entries: sorted });
}

export function renderJobsCatalogue(_root = process.cwd()): Readonly<Record<string, string>> {
  const catalog = buildJobsCatalog();
  const guide = [
    "# Jobs catalogue",
    "",
    "<!-- Generated by scripts/jobs-catalogue.ts. Edit the catalogue generator or domain builders. -->",
    "",
    "Use this catalogue with [Background jobs](background-jobs.md). Inspect definitions offline or against a composed store application with `openlup jobs list|show|explain|doctor`.",
    "",
    ...catalog.entries.flatMap(entry => [
      `## ${entry.definitionId}`,
      "",
      entry.summary,
      `Search terms include ${entry.searchTerms}.`,
      "",
      `- Builder \`${entry.builder}\` · domain **${entry.domain}** · owner **${entry.owner}** · critical **${entry.critical ? "yes" : "no"}**`,
      `- Default instance key \`${entry.defaultInstanceKey}\` · default scope \`${entry.scope}\`${entry.aliases.length > 0 ? ` · aliases ${entry.aliases.map(a => `\`${a}\``).join(", ")}` : ""}`,
      `- Default schedule \`${entry.defaultSchedule.expression}\` (UTC) · fencing **${entry.defaultFencing}**${entry.defaultLeaseSeconds !== null ? ` (${entry.defaultLeaseSeconds}s lease)` : ""}`,
      ...(Object.keys(entry.runtimeDefaults).length > 0
        ? [`- Default runtime parameters: \`${JSON.stringify(entry.runtimeDefaults)}\``]
        : []),
      ...entry.constraints.map(constraint =>
        `- Constraint (${constraint.kind}): ${constraint.summary}`),
      ...(entry.policyRefs.length > 0
        ? [
            "- Linked policies:",
            ...entry.policyRefs.map(ref =>
              `  - \`${ref.key}\` (${ref.deliveryMode}, author \`${ref.author}\`, consumer \`${ref.consumer}\`, effective \`${ref.effectiveTiming}\`, rails ${ref.supportedRails.join("/")}, frozen impact \`${ref.frozenRecordImpact}\`)`),
          ]
        : []),
      "",
      `Inspect offline: \`${entry.cliInspect}\`.`,
      "",
    ]),
  ].join("\n");

  return {
    [paths.catalog]: JSON.stringify(catalog, null, 2) + "\n",
    [paths.guide]: guide,
  };
}

export function checkJobsCatalogue(root: string): void {
  for (const [relativePath, expected] of Object.entries(renderJobsCatalogue(root))) {
    const actual = readFileSync(join(root, relativePath), "utf8");
    if (actual !== expected) {
      throw new Error(`${relativePath} is stale. Run node scripts/jobs-catalogue.ts --write.`);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length === 3 && process.argv[2] === "--write") {
    for (const [relativePath, content] of Object.entries(renderJobsCatalogue())) {
      writeFileSync(relativePath, content);
    }
  } else if (process.argv.length === 2) {
    checkJobsCatalogue(process.cwd());
  } else {
    throw new Error("Use node scripts/jobs-catalogue.ts [--write]");
  }
}
