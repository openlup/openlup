import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import {
  createManagedReservationSweepPort,
  type ReservationSweepCounts,
} from "../../server/adapters/managed/commerce/reservationSweepPort.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import { resolveSweepConfig } from "../../server/_lib/sweeps/sweepConfig.js";
import {
  rpcSweepError,
  runManagedSweepCron,
  sendCronResult,
  type CronHttpResult,
} from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const BATCH_LIMIT = 50;
const JOB_NAME = "commerce-reservation-sweep";
const MANUAL_REPAIR_DRIVER = "manual_admin";
const INVOCATION_SOURCE = "authenticated_manual_repair";

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runCommerceReservationSweepCron(req, process.env, createSupabaseDataGateway));
}

export async function runCommerceReservationSweepCron(
  req: VercelRequest,
  env: Env = process.env,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
): Promise<CronHttpResult> {
  const sweep = resolveSweepConfig(env);

  // This route is an operator repair surface. Vercel cron invokes routes with
  // GET, so POST-only makes the absence of an automatic scheduler enforceable.
  return runManagedSweepCron({
    req,
    env,
    jobName: JOB_NAME,
    driver: MANUAL_REPAIR_DRIVER,
    leaseSeconds: 10 * 60,
    allowedMethods: ["POST"],
    preGateway: () => {
      if (!sweep.reservation.enabled) {
        return { status: 200, body: { ok: true, skipped: "sweep_disabled", ...zeroCounts() } };
      }
    },
    runInService: (gatewayEnv, work) => gatewayFactory(gatewayEnv).asService(work),
    run: async (client) => {
      const now = new Date().toISOString();
      const port = createManagedReservationSweepPort(client as never);
      const counts = await port.sweep({ now, limit: BATCH_LIMIT });
      const retryCounts = await port.sweepRetryHolds({ now, limit: BATCH_LIMIT });
      return {
        summary: {
          checked: counts.ordersChecked + retryCounts.holdsChecked,
          updated: counts.ordersExpired + retryCounts.holdsReleased,
          failures: 0,
          skipped: false,
        },
        metadata: {
          driver: MANUAL_REPAIR_DRIVER,
          invocationSource: INVOCATION_SOURCE,
          reservationsReleased: counts.reservationsReleased,
          skippedPaid: counts.skippedPaid,
          skippedTerminal: counts.skippedTerminal,
          skippedSubscription: counts.skippedSubscription,
          retryHoldsReleased: retryCounts.holdsReleased,
          retryHoldsSkippedPaid: retryCounts.skippedPaid,
        },
        response: { status: 200, body: { ok: true, windowMinutes: sweep.reservation.windowMinutes, ...counts, retrySweep: retryCounts } },
      };
    },
    onError: (unexpected) => rpcSweepError(unexpected, { driver: MANUAL_REPAIR_DRIVER, invocationSource: INVOCATION_SOURCE }),
  });
}

function zeroCounts(): ReservationSweepCounts {
  return { ordersChecked: 0, ordersExpired: 0, reservationsReleased: 0, skippedPaid: 0, skippedTerminal: 0, skippedSubscription: 0 };
}
