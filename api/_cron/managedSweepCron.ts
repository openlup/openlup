import { cronSecretMatches } from "@openlup/platform/scheduler";
import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import {
  readSupabaseDataGatewayEnv,
  type SupabaseDataGatewayEnv,
} from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { claimJobRun, finishJobRun } from "./platformJobRunner.js";
import { safeMessage as safeCronMessage } from "./safeMessage.js";

export type CronHttpResult = {
  status: number;
  body: Record<string, unknown>;
  headers?: { allow?: string };
};

export type CronRunOutcome = {
  status?: "success" | "failed";
  summary: {
    checked: number;
    updated: number;
    failures: number;
    skipped: boolean;
    reason?: string;
  };
  metadata?: Record<string, unknown>;
  response: CronHttpResult;
};

export type CronErrorOutcome = {
  reason: string;
  metadata?: Record<string, unknown>;
  response: CronHttpResult;
};

export function sendCronResult(res: VercelResponse, result: CronHttpResult): void {
  if (result.headers?.allow) res.setHeader("Allow", result.headers.allow);
  res.status(result.status).json(result.body);
}

export function rpcSweepError(
  error: unknown,
  metadata?: Record<string, unknown>,
): CronErrorOutcome {
  return {
    reason: safeCronMessage(error, { maxLength: 240 }),
    metadata,
    response: { status: 500, body: { ok: false, error: error instanceof Error ? "rpc_failed" : "unexpected_error" } },
  };
}

export async function runManagedSweepCron<TPrepared = undefined>(options: {
  req: VercelRequest;
  env: Record<string, string | undefined>;
  jobName: string;
  logTag?: string;
  driver: Parameters<typeof claimJobRun>[2];
  leaseSeconds?: number;
  allowedMethods?: readonly ("GET" | "POST")[];
  preGateway?: () => CronHttpResult | void | Promise<CronHttpResult | void>;
  prepare?: () => { ok: true; value: TPrepared } | { ok: false; result: CronHttpResult };
  runInService: (
    gatewayEnv: SupabaseDataGatewayEnv,
    work: (client: unknown) => Promise<CronHttpResult>,
  ) => Promise<CronHttpResult>;
  run: (client: unknown, runId: string, prepared: TPrepared) => Promise<CronRunOutcome>;
  onError: (error: unknown) => CronErrorOutcome;
}): Promise<CronHttpResult> {
  const allowedMethods = options.allowedMethods ?? ["GET", "POST"];
  if (!options.req.method || !allowedMethods.includes(options.req.method as "GET" | "POST")) {
    return { status: 405, headers: { allow: allowedMethods.join(", ") }, body: { ok: false, error: "method_not_allowed" } };
  }
  const expected = options.env.CRON_SECRET;
  if (!expected) return { status: 503, body: { ok: false, error: "cron_secret_required" } };
  const auth = typeof options.req.headers.authorization === "string" ? options.req.headers.authorization : null;
  if (!cronSecretMatches(auth, `Bearer ${expected}`)) return { status: 401, body: { ok: false, error: "unauthorized" } };

  const early = await options.preGateway?.();
  if (early) return early;

  const gatewayEnv = readSupabaseDataGatewayEnv(options.env);
  if (!gatewayEnv) return { status: 503, body: { ok: false, error: "supabase_env_missing" } };

  const prepared = options.prepare ? options.prepare() : ({ ok: true, value: undefined as TPrepared } as const);
  if (!prepared.ok) return prepared.result;

  return options.runInService(gatewayEnv, async (client) => {
    const lease = options.leaseSeconds !== undefined
      ? await claimJobRun(client as never, options.jobName, options.driver, options.leaseSeconds)
      : await claimJobRun(client as never, options.jobName, options.driver);
    if (!lease.acquired || !lease.runId) {
      return { status: 200, body: { ok: true, skipped: true, reason: lease.reason } };
    }
    try {
      const outcome = await options.run(client, lease.runId, prepared.value);
      await finishJobRun(client as never, options.jobName, lease.runId, outcome.status ?? "success", outcome.summary, outcome.metadata);
      return outcome.response;
    } catch (unexpected) {
      const errResult = options.onError(unexpected);
      console.error(`[cron/${options.logTag ?? options.jobName}] unexpected error`, { reason: errResult.reason });
      await finishJobRun(
        client as never,
        options.jobName,
        lease.runId,
        "failed",
        { checked: 0, updated: 0, failures: 1, skipped: false, reason: errResult.reason },
        errResult.metadata,
      );
      return errResult.response;
    }
  });
}
