import { holdSkipped, type SkipSubscription } from "./skippedSubscriptions.js";
import { subscriptionRecord, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

function parseBlockReasons(raw: unknown): Record<string, number> {
  if (raw === undefined) return {};
  const record = subscriptionRecord(raw);
  const blockReasons: Record<string, number> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!Number.isInteger(value) || Number(value) < 0) {
      throw new Error("subscription_auto_resume_response_invalid");
    }
    blockReasons[key] = Number(value);
  }
  return blockReasons;
}

/** Trusted scheduled job. The host owns scheduling, enablement and run-ledger binding. */
export function createPostgresSubscriptionAutoResume(executor: SubscriptionQueryExecutor, options?: {
  /** Return true to leave a paused subscription for another worker. */
  skipSubscription?: SkipSubscription;
  /** A second session beside `executor`. It holds the skipped subscriptions while the others resume. */
  withSession<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T>;
}) {
  async function executeRun(limit = 100, now?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("subscription_auto_resume_limit_invalid");
    const resume = (places: number) => executor.query(`SELECT public.subscription_auto_resume_due($1::integer,COALESCE($2::timestamptz,now())) AS response`, [places, now ?? null]);
    const result = options ? await holdSkipped(options, `SELECT s.id,s.id AS subscription_id FROM public.subscriptions s
      JOIN public.subscription_pause_windows w ON w.subscription_id=s.id WHERE s.status='paused' AND w.resumed_at IS NULL
        AND w.ends_at IS NOT NULL AND public.subscription_pause_window_is_current(w) ORDER BY w.ends_at,w.id`,
    "SELECT id FROM public.subscriptions WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", limit, resume) : await resume(limit);
    if (!result) return { ok: true, scanned: 0, resumed: 0, skippedRows: 0, failed: 0, blockReasons: {} as Record<string, number> };
    const row = subscriptionRecord(result.rows[0]?.response);
    if (typeof row.ok !== "boolean" || [row.scanned, row.resumed, row.skippedRows, row.failed].some(value => !Number.isInteger(value) || Number(value) < 0)) {
      throw new Error("subscription_auto_resume_response_invalid");
    }
    return {
      ok: row.ok,
      scanned: Number(row.scanned),
      resumed: Number(row.resumed),
      skippedRows: Number(row.skippedRows),
      failed: Number(row.failed),
      blockReasons: parseBlockReasons(row.blockReasons),
    };
  }

  return {
    async run(limit = 100, now?: string): Promise<{ ok: boolean; scanned: number; resumed: number; skippedRows: number; failed: number }> {
      const { ok, scanned, resumed, skippedRows, failed } = await executeRun(limit, now);
      return { ok, scanned, resumed, skippedRows, failed };
    },
    runWithDiagnostics(limit = 100, now?: string): Promise<{ ok: boolean; scanned: number; resumed: number; skippedRows: number; failed: number; blockReasons: Record<string, number> }> {
      return executeRun(limit, now);
    },
  };
}
