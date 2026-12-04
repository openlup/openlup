import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { runResendDeliveryReconciliation } from "../../server/domains/communications/resendDeliveryReconciliationWorker.js";
import { getResendEmail } from "../../server/infra/resend/resendEmailClient.js";
import { resolveResendApiKey } from "../../server/infra/resend/resendApiKey.js";
import { createSupabaseResendDeliveryReconciliationPort } from "../../server/adapters/supabase/communications/resendDeliveryReconciliation.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import { runNativeDeliveryReconciliationJob } from "../_cron/communicationDeliveryReconciliationJob.js";
import { runManagedSweepCron, sendCronResult, type CronHttpResult } from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const BATCH_LIMIT = 50;
// Match the email_webhook_gap detector's 30min grace, plus margin so the
// poller never races a slow-but-arriving webhook.
const GRACE_MINUTES = 45;
const JOB_NAME = "resend-delivery-reconciliation";

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runResendDeliveryReconciliationCron(req, process.env, createSupabaseDataGateway));
}

export async function runResendDeliveryReconciliationCron(
  req: VercelRequest,
  env: Env = process.env,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
): Promise<CronHttpResult> {
  let apiKey = "";

  return runManagedSweepCron({
    req,
    env,
    jobName: JOB_NAME,
    driver: "vercel_cron",
    leaseSeconds: 10 * 60,
    preGateway: () => {
      if (env.COMMERCE_RESEND_DELIVERY_RECONCILIATION_ENABLED !== "true") {
        return { status: 200, body: { ok: true, skipped: "resend_delivery_reconciliation_disabled" } };
      }
      // Resolve the key per provider mode so staging (RESEND_PROVIDER_MODE=sandbox +
      // RESEND_SANDBOX_API_KEY; RESEND_API_KEY forbidden by hiddenSandboxPreviewGuard)
      // polls with the SAME account the message was sent with.
      const resolved = resolveResendApiKey(env);
      if (!resolved.apiKey) {
        return { status: 503, body: { ok: false, error: "resend_api_key_required" } };
      }
      apiKey = resolved.apiKey;
      if (env.PLATFORM_BUNDLE === "node-postgres") {
        return runNativeDeliveryReconciliationJob(env, JOB_NAME, (resendId) => getResendEmail({ apiKey, resendId }));
      }
    },
    runInService: (gatewayEnv, work) => gatewayFactory(gatewayEnv).asService(work),
    run: async (client) => {
      const result = await runResendDeliveryReconciliation({
        port: createSupabaseResendDeliveryReconciliationPort(client as never),
        readEmail: (resendId) => getResendEmail({ apiKey, resendId }),
        now: new Date().toISOString(),
        graceMinutes: GRACE_MINUTES,
        limit: BATCH_LIMIT,
      });
      return {
        summary: { checked: result.checked, updated: result.reconciled, failures: result.failures, skipped: false },
        metadata: {
          driver: "vercel_cron",
          stillPending: result.stillPending,
          terminalPolled: result.terminalPolled,
          failureBreakdown: result.failureBreakdown,
          abandoned: result.abandoned,
        },
        response: { status: 200, body: { ok: true, graceMinutes: GRACE_MINUTES, ...result } },
      };
    },
    onError: (unexpected) => ({
      reason: unexpected instanceof Error ? unexpected.message.slice(0, 200) : "unexpected_error",
      metadata: { driver: "vercel_cron" },
      response: { status: 500, body: { ok: false, error: "reconciliation_failed" } },
    }),
  });
}
