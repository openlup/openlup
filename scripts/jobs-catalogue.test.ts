import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createCheckoutRecoveryStoreJob,
  createCustomerDiagnosticPruneStoreJob,
  createEmailHealthWatchdogStoreJob,
  createJobRunsPruneStoreJob,
  createOutboxDispatchStoreJob,
  createPlatformWatchdogStoreJob,
  createPromotionClaimSweepStoreJob,
  createSubscriptionCareStoreJob,
  createSubscriptionRenewalStoreJob,
  type StoreJobDefinition,
} from "@openlup/platform/composition";
import { buildJobsCatalog, renderJobsCatalogue } from "./jobs-catalogue.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function buildLiveDefinitions(): Record<string, StoreJobDefinition> {
  const noopRun = async () => ({ checked: 0, updated: 0, failures: 0, skipped: false });
  const defs = [
    createOutboxDispatchStoreJob({ requiredEffects: ["email"], runDispatch: noopRun }),
    createSubscriptionRenewalStoreJob({ population: "default", runRenewalGroup: noopRun }),
    createSubscriptionCareStoreJob({ runCare: noopRun }),
    createCheckoutRecoveryStoreJob({ runRecovery: noopRun }),
    createPromotionClaimSweepStoreJob({ sweep: async () => ({ checked: 0, updated: 0 }) }),
    createPlatformWatchdogStoreJob({ runWatchdog: noopRun }),
    createJobRunsPruneStoreJob({ prune: async () => ({ deletedCount: 0, remainingEligible: 0 }) }),
    createCustomerDiagnosticPruneStoreJob({ pruneBatch: async () => ({ eventsDeleted: 0 }) }),
    createEmailHealthWatchdogStoreJob({
      readMetrics: async () => ({ attempted: 0 }),
      evaluate: () => ({ healthy: true, breaches: [] }),
    }),
  ];
  return Object.fromEntries(defs.map(d => [d.definitionId, d]));
}

describe("jobs-catalogue generator and builder parity", () => {
  it("matches every platform domain builder definitionId, schedule, fencing, lease, constraints, and 6-fact policyRefs", () => {
    const catalog = buildJobsCatalog();
    const live = buildLiveDefinitions();

    expect(catalog.entries.map(e => e.definitionId).sort()).toEqual(Object.keys(live).sort());

    for (const entry of catalog.entries) {
      const def = live[entry.definitionId]!;
      expect(def.owner).toBe(entry.owner);
      expect(def.schedule).toEqual(entry.defaultSchedule);
      expect(def.fencing).toBe(entry.defaultFencing);
      expect(def.lease?.seconds ?? null).toBe(entry.defaultLeaseSeconds);
      expect(def.critical ?? false).toBe(entry.critical);
      expect(def.aliases ?? []).toEqual(entry.aliases);
      expect(def.policyRefs ?? []).toEqual(entry.policyRefs);
      expect((def.constraints ?? []).map(c => c.kind)).toEqual(entry.constraints.map(c => c.kind));
      if (entry.definitionId === "customer-diagnostic-prune"
        || entry.definitionId === "platform-job-runs-prune"
        || entry.definitionId === "promotion-claim-sweep"
        || entry.definitionId === "email-health-watchdog") {
        expect(def.runtimeDefaults).toEqual(entry.runtimeDefaults);
      }
    }
  });

  it("matches the checked-in jobs-catalog.json and jobs-catalogue.md outputs deterministically", () => {
    const rendered = renderJobsCatalogue(REPO_ROOT);
    for (const [relativePath, expected] of Object.entries(rendered)) {
      const actual = readFileSync(join(REPO_ROOT, relativePath), "utf8");
      expect(actual).toBe(expected);
    }
  });
});
