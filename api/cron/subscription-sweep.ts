import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { createManagedSubscriptionSweepPort } from "../../server/adapters/managed/subscription/subscriptionSweepPort.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import { resolveSweepConfig } from "../../server/_lib/sweeps/sweepConfig.js";
import { runManagedSweepCron, sendCronResult, type CronHttpResult } from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const BATCH_LIMIT = 50;
const JOB_NAME = "subscription-activation-sweep-runtime";

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;

/**
 * Provisional-subscription abandonment sweeper (Model B A4).
 *
 * - Authenticates via `Authorization: Bearer ${CRON_SECRET}` (required, fail-closed).
 * - Fail-closed behind `COMMERCE_SUBSCRIPTION_SWEEP_ENABLED` so the schedule can be
 *   active while the wave is inert.
 * - Claims a `platform_job_runs` lease before any work; releases it `success`/`failed`
 *   with checked/updated counts so the observability evaluator detects missed runs.
 * - Delegates to `subscription_sweep_unpaid_provisional`, which atomically reaps each
 *   `pending_activation` subscription older than the on-session payment window:
 *   terminalizes the intent (closing the late-success race), releases the inventory
 *   hold, cancels the order/cycle, and sweeps the subscription to `cancelled`.
 * - Orders that already settled to paid (incl. awaiting_mandate) are never swept.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runSubscriptionSweepCron(req, process.env, createSupabaseDataGateway));
}

export async function runSubscriptionSweepCron(
  req: VercelRequest,
  env: Env = process.env,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
): Promise<CronHttpResult> {
  const sweep = resolveSweepConfig(env);

  return runManagedSweepCron({
    req,
    env,
    jobName: JOB_NAME,
    logTag: "subscription-sweep",
    driver: "vercel_cron",
    preGateway: () => {
      if (!sweep.subscriptionActivation.enabled) {
        return { status: 200, body: { ok: true, skipped: "sweep_disabled", scanned: 0, swept: 0 } };
      }
    },
    runInService: (gatewayEnv, work) => gatewayFactory(gatewayEnv).asService(work),
    run: async (client) => {
      const olderThan = new Date(Date.now() - sweep.subscriptionActivation.windowMinutes * 60_000).toISOString();
      const swept = await createManagedSubscriptionSweepPort(client as never).sweep({
        olderThan,
        limit: BATCH_LIMIT,
      });
      return {
        summary: { checked: swept.length, updated: swept.length, failures: 0, skipped: false },
        response: {
          status: 200,
          body: { ok: true, windowMinutes: sweep.subscriptionActivation.windowMinutes, swept: swept.length, subscriptions: swept },
        },
      };
    },
    onError: (unexpected) => {
      const reason = unexpected instanceof Error ? unexpected.message.slice(0, 240) : String(unexpected);
      return {
        reason,
        response: { status: 500, body: { ok: false, error: reason.startsWith("rpc_sweep:") ? "rpc_failed" : "unexpected_error" } },
      };
    },
  });
}
