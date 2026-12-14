import type {
  ComposeStoreJobsOptions,
  StoreJobDefinition,
  StoreJobsComposition,
} from "../../src/composition/index.js";
import { composeStoreJobs } from "../../src/composition/index.js";

function uninvokedHandler(name: string): StoreJobDefinition["run"] {
  return () => {
    throw new Error(`handler_must_not_run_during_composition:${name}`);
  };
}

export function createBasePlatformStoreJobDefinitions(): readonly StoreJobDefinition[] {
  return [
    {
      definitionId: "outbox-dispatch",
      scope: "transactional-outbox",
      requiredEffects: ["email"],
      owner: "platform",
      editability: "editable",
      sourcePointer: "packages/platform/src/outbox",
      schedule: { kind: "cadence_seconds", seconds: 60 },
      fencing: "self_fenced",
      critical: true,
      constraints: [
        {
          kind: "min_host_margin_seconds",
          marginSeconds: 2,
          reason: "HTTP cron dispatcher must preserve at least 2s margin over handler timeout.",
        },
      ],
      runtimeDefaults: { batchSize: 25, maxEventsPerRun: 100 },
      run: uninvokedHandler("outbox-dispatch"),
    },
    {
      definitionId: "subscriptions-renewal",
      instanceKey: "subscription-renewal:default",
      scope: "subscriptions",
      aliases: ["subscriptions-renewal"],
      requiredEffects: ["billing-attempt", "order-renewal"],
      owner: "platform",
      editability: "editable",
      sourcePointer: "packages/platform/src/subscriptions",
      schedule: { kind: "cadence_seconds", seconds: 90 },
      fencing: "self_fenced",
      critical: true,
      policyRefs: [
        {
          key: "subscriptions.renewal.retryCadence",
          author: "platform",
          consumer: "subscription-renewal-engine",
          effectiveTiming: "next-attempt",
          supportedRails: ["native", "managed"],
          frozenRecordImpact: "Does not overwrite already-frozen cycle prices.",
          deliveryMode: "code",
        },
      ],
      runtimeDefaults: { batchSize: 50 },
      run: uninvokedHandler("subscription-renewal:default"),
    },
    {
      definitionId: "promotion-claim-sweep",
      scope: "catalog",
      requiredEffects: ["promotion-claim-expiry"],
      owner: "platform",
      editability: "editable",
      sourcePointer: "packages/platform/src/promotions",
      schedule: { kind: "cron", expression: "*/15 * * * *" },
      fencing: "outer_lease",
      lease: { seconds: 120 },
      constraints: [
        {
          kind: "max_success_gap_seconds",
          maxSeconds: 900,
          source: "sql:promotion_ready",
          reason: "Catalog readiness SQL requires promotion-claim-sweep success within 15 minutes.",
        },
      ],
      run: uninvokedHandler("promotion-claim-sweep"),
    },
    {
      definitionId: "platform-watchdog",
      scope: "observability",
      requiredEffects: ["watchdog-heartbeat"],
      owner: "platform",
      editability: "editable",
      sourcePointer: "packages/platform/src/observability",
      schedule: { kind: "cron", expression: "0 */6 * * *" },
      fencing: "self_fenced",
      constraints: [
        {
          kind: "max_success_gap_seconds",
          maxSeconds: 21_600,
          source: "sql:promotion_ready",
          reason: "Platform readiness requires watchdog completion at least every 6 hours.",
        },
      ],
      run: uninvokedHandler("platform-watchdog"),
    },
  ];
}

export function composeNewStoreFixture(
  overrides?: Partial<ComposeStoreJobsOptions>,
): StoreJobsComposition {
  return composeStoreJobs(createBasePlatformStoreJobDefinitions(), {
    storeId: "store-coffee-new",
    profile: "node-postgres",
    buildId: "build-001",
    artifactDigest: "sha256:aaa111",
    ...overrides,
  });
}

export function composeExistingStoreMigrationFixture(
  overrides?: Partial<ComposeStoreJobsOptions>,
): StoreJobsComposition {
  return composeStoreJobs(createBasePlatformStoreJobDefinitions(), {
    storeId: "store-hybrid-existing",
    profile: "node-postgres",
    buildId: "build-002",
    artifactDigest: "sha256:bbb222",
    overrides: {
      "outbox-dispatch": {
        addRequiredEffects: ["erp-order-sync"],
      },
      "subscription-renewal:default": {
        instanceKey: "subscription-renewal:primary",
        addAliases: ["legacy-renewal-cron"],
      },
    },
    custom: [
      {
        definitionId: "erp-reconciliation-sync",
        scope: "erp",
        requiredEffects: ["erp-reconciliation"],
        owner: "store",
        editability: "codeLocked",
        sourcePointer: "owned/jobs/erpReconciliation.ts",
        schedule: { kind: "cadence_seconds", seconds: 90 },
        fencing: "outer_lease",
        lease: { seconds: 180 },
        runtimeDefaults: { warehouseCode: "MAIN" },
        run: uninvokedHandler("erp-reconciliation-sync"),
      },
    ],
    ...overrides,
  });
}
