import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { resolveSweepConfig } from "../../server/_lib/sweeps/sweepConfig.js";
import {
  createManagedReservationSweepPort,
  type ReservationSweepCounts,
  type RetryHoldSweepCounts,
} from "../../server/adapters/managed/commerce/reservationSweepPort.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import {
  rpcSweepError,
  runManagedSweepCron,
  sendCronResult,
  type CronHttpResult,
} from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const BATCH_LIMIT = 50;
const JOB_NAME = "commerce-reservation-auto-expiry";
const DRIVER = "vercel_cron";
const INVOCATION_SOURCE = "scheduled_abandoned_checkout_expiry";

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runCommerceReservationAutoExpiryCron(req, process.env, createSupabaseDataGateway));
}

export async function runCommerceReservationAutoExpiryCron(
  req: VercelRequest,
  env: Env = process.env,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
): Promise<CronHttpResult> {
  const sweep = resolveSweepConfig(env).reservationAutoExpiry;

  return runManagedSweepCron({
    req,
    env,
    jobName: JOB_NAME,
    driver: DRIVER,
    leaseSeconds: 10 * 60,
    preGateway: () => {
      if (!sweep.enabled) {
        return {
          status: 200,
          body: { ok: true, skipped: "reservation_auto_expiry_disabled", ...zeroCheckoutCounts(), retrySweep: zeroRetryCounts() },
        };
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
          driver: DRIVER,
          invocationSource: INVOCATION_SOURCE,
          windowMinutes: sweep.windowMinutes,
          reservationsReleased: counts.reservationsReleased,
          skippedPaid: counts.skippedPaid,
          skippedTerminal: counts.skippedTerminal,
          skippedSubscription: counts.skippedSubscription,
          retryHoldsReleased: retryCounts.holdsReleased,
          retryHoldsSkippedPaid: retryCounts.skippedPaid,
        },
        response: { status: 200, body: { ok: true, windowMinutes: sweep.windowMinutes, ...counts, retrySweep: retryCounts } },
      };
    },
    onError: (unexpected) => rpcSweepError(unexpected, { driver: DRIVER, invocationSource: INVOCATION_SOURCE }),
  });
}

function zeroCheckoutCounts(): ReservationSweepCounts {
  return { ordersChecked: 0, ordersExpired: 0, reservationsReleased: 0, skippedPaid: 0, skippedTerminal: 0, skippedSubscription: 0 };
}

function zeroRetryCounts(): RetryHoldSweepCounts {
  return { holdsChecked: 0, holdsReleased: 0, skippedPaid: 0 };
}
