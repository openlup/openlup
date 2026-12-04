import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { createSupabasePaymentEventSweepPort } from "../../server/adapters/supabase/commerce/paymentEventSweep.js";
import { resolveSweepConfig } from "../../server/_lib/sweeps/sweepConfig.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import {
  rpcSweepError,
  runManagedSweepCron,
  sendCronResult,
  type CronHttpResult,
} from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const BATCH_LIMIT = 200;
const JOB_NAME = "commerce-payment-event-sweep";

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runCommercePaymentEventSweepCron(req, process.env, createSupabaseDataGateway));
}

export async function runCommercePaymentEventSweepCron(
  req: VercelRequest,
  env: Env = process.env,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
): Promise<CronHttpResult> {
  const sweep = resolveSweepConfig(env);

  return runManagedSweepCron({
    req,
    env,
    jobName: JOB_NAME,
    driver: "vercel_cron",
    leaseSeconds: 10 * 60,
    preGateway: () => {
      if (!sweep.paymentEvent.enabled) {
        return { status: 200, body: { ok: true, skipped: "sweep_disabled", eventsIgnored: 0 } };
      }
    },
    runInService: (gatewayEnv, work) => gatewayFactory(gatewayEnv).asService(work),
    run: async (client) => {
      const now = new Date().toISOString();
      const grace = sweep.paymentEvent.graceMinutes;
      const { eventsIgnored, staleSetupReceived } = await createSupabasePaymentEventSweepPort(client as never).sweep({
        now,
        graceMinutes: grace,
        limit: BATCH_LIMIT,
      });
      if (staleSetupReceived > 0) {
        // Non-paging anomaly: an aged setup.* event whose webhook pipeline
        // never completed (see the Supabase payment-event sweep adapter).
        console.error("[cron/commerce-payment-event-sweep] stale received setup events", {
          staleSetupReceived,
          graceMinutes: grace,
        });
      }
      return {
        summary: { checked: eventsIgnored, updated: eventsIgnored, failures: 0, skipped: false },
        metadata: { driver: "vercel_cron", eventsIgnored, staleSetupReceived },
        response: { status: 200, body: { ok: true, graceMinutes: grace, eventsIgnored, staleSetupReceived } },
      };
    },
    onError: (unexpected) => rpcSweepError(unexpected, { driver: "vercel_cron" }),
  });
}
