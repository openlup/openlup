import { env as runtimeEnv } from "node:process";
import {
  DEFAULT_CARRIER_TRACKING_SWEEP_BATCH_LIMIT,
  runCarrierTrackingSweep,
  type CarrierTrackingPort,
  type CarrierTrackingSweepAnomaly,
} from "@openlup/platform/shipping";
import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { resolveSweepConfig } from "../../server/_lib/sweeps/sweepConfig.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import {
  createSupabaseCarrierTrackingSweepStore,
  type CarrierTrackingSweepSupabaseClient,
} from "../../server/adapters/supabase/carrierTrackingSweepStore.js";
import {
  rpcSweepError,
  runManagedSweepCron,
  sendCronResult,
  type CronHttpResult,
} from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const JOB_NAME = "carrier-tracking-sweep";
const BATCH_LIMIT = DEFAULT_CARRIER_TRACKING_SWEEP_BATCH_LIMIT;

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;
export type CarrierTrackingPortFactory = (env: Env) => CarrierTrackingPort | null;

function defaultCarrierTrackingPortFactory(_env: Env): CarrierTrackingPort | null {
  return null;
}

/**
 * Generic undelivered-parcel carrier tracking sweep cron entrypoint.
 *
 * - Authenticates via `Authorization: Bearer ${CRON_SECRET}` (required, fail-closed).
 * - Fail-closed behind `CARRIER_TRACKING_SWEEP_ENABLED === "true"`.
 * - Fail-closed when no `CarrierTrackingPort` implementation is configured.
 * - Claims a `platform_job_runs` lease via `runManagedSweepCron` before querying or polling.
 * - Records actual carrier-confirmed arrivals only; never triggers replacement attestation.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runCarrierTrackingSweepCron(req, runtimeEnv, createSupabaseDataGateway));
}

export async function runCarrierTrackingSweepCron(
  req: VercelRequest,
  env: Env = runtimeEnv,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
  trackingPortFactory: CarrierTrackingPortFactory = defaultCarrierTrackingPortFactory,
): Promise<CronHttpResult> {
  const sweep = resolveSweepConfig(env).carrierTracking;

  return runManagedSweepCron<{ trackingPort: CarrierTrackingPort }>({
    req,
    env,
    jobName: JOB_NAME,
    logTag: "carrier-tracking-sweep",
    driver: "vercel_cron",
    leaseSeconds: 10 * 60,
    preGateway: () => {
      if (!sweep.enabled) {
        return {
          status: 200,
          body: { ok: true, skipped: "sweep_disabled", examined: 0, deliveredRecorded: 0 },
        };
      }
    },
    prepare: () => {
      const trackingPort = trackingPortFactory(env);
      if (!trackingPort) {
        return {
          ok: false,
          result: { status: 503, body: { ok: false, error: "carrier_tracking_port_unconfigured" } },
        };
      }
      return { ok: true, value: { trackingPort } };
    },
    runInService: (gatewayEnv, work) => gatewayFactory(gatewayEnv).asService(work),
    run: async (client, _runId, prepared) => {
      const store = createSupabaseCarrierTrackingSweepStore(
        client as CarrierTrackingSweepSupabaseClient,
      );
      const initialCursor = await store.readScanCursor();
      const result = await runCarrierTrackingSweep({
        trackingPort: prepared.trackingPort,
        listCandidates: (query) => store.listCandidates(query, initialCursor),
        recordDelivery: store.recordDelivery,
        recordAnomaly: async (anomaly: CarrierTrackingSweepAnomaly) => {
          console.warn("[cron/carrier-tracking-sweep] parcel anomaly", {
            kind: anomaly.kind,
            fulfillmentId: anomaly.fulfillmentId,
            status: anomaly.status ?? null,
            failureReason: anomaly.failureReason ?? null,
          });
        },
        minTransitHours: sweep.minTransitHours,
        maxAgeDays: sweep.maxAgeDays,
        limit: BATCH_LIMIT,
      });
      const scanStats = store.getScanStats();
      const nextCursor = store.computeNextCursor(result.lastExamined);
      return {
        summary: {
          checked: result.examined,
          updated: result.deliveredRecorded,
          failures: result.errors,
          skipped: false,
        },
        metadata: {
          driver: "vercel_cron",
          minTransitHours: sweep.minTransitHours,
          maxAgeDays: sweep.maxAgeDays,
          returnToSenderObserved: result.returnToSenderObserved,
          exceptionObserved: result.exceptionObserved,
          stillInTransit: result.stillInTransit,
          skippedDelivered: result.skippedDelivered,
          skippedSuperseded: result.skippedSuperseded,
          filteredSuperseded: scanStats.filteredSuperseded,
          filteredUntracked: scanStats.filteredUntracked,
          pagesScanned: scanStats.pagesScanned,
          wrappedAround: scanStats.wrappedAround,
          windowCompleted: scanStats.windowCompleted,
          scanCursor: nextCursor,
          anomalyCount: result.anomalies.length,
        },
        response: {
          status: 200,
          body: {
            ok: true,
            minTransitHours: sweep.minTransitHours,
            maxAgeDays: sweep.maxAgeDays,
            ...result,
          },
        },
      };
    },
    onError: (unexpected) => rpcSweepError(unexpected, { driver: "vercel_cron" }),
  });
}
