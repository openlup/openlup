import type { StockWaitRecoveryBinding } from "./contracts/stockWait.js";
import { subscriptionRecord, type NativeRenewalCodec, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

export function readStockWaitRecoveryBinding(value: unknown): StockWaitRecoveryBinding {
  const r = subscriptionRecord(value);
  for (const key of ["caseId", "cycleId", "orderId", "paymentId", "engineIdempotencyKey"]) {
    if (r[key] !== null && typeof r[key] !== "string") throw new Error("stock_wait_binding_invalid");
  }
  return r as unknown as StockWaitRecoveryBinding;
}

/** Internal scheduler view. Candidate selection and stale-case cleanup each
 * complete before the job performs renewal work or calls a provider. */
export function createPostgresStockWaitScheduler(options: { executor: SubscriptionQueryExecutor; codec: NativeRenewalCodec }) {
  let available = false;
  let bounded = false;
  return {
    async supported() {
      if (!available) {
        const { rows } = await options.executor.query(`SELECT
          to_regprocedure('public.subscription_stock_wait_job_candidates(integer,timestamptz)') IS NOT NULL AND
          to_regprocedure('public.subscription_stock_wait_job_close_stale(integer,timestamptz)') IS NOT NULL AS available,
          to_regprocedure('public.subscription_stock_wait_job_candidates_bounded(integer,timestamptz)') IS NOT NULL AND
          to_regprocedure('public.subscription_stock_wait_job_close_stale_bounded(integer,timestamptz)') IS NOT NULL AS bounded`);
        available = rows[0]?.available === true || rows[0]?.bounded === true;
        bounded = rows[0]?.bounded === true;
      }
      return available;
    },
    async listCandidates(limit: number, asOf: string) {
      const fn = bounded ? "subscription_stock_wait_job_candidates_bounded" : "subscription_stock_wait_job_candidates";
      const { rows } = await options.executor.query(
        `SELECT public.${fn}($1::integer,$2::timestamptz) AS response`, [limit, asOf]);
      return rows.map(({ response }) => {
        const candidate = subscriptionRecord(response);
        const snapshot = options.codec.decode(subscriptionRecord(candidate.snapshot));
        return { subscriptionId: snapshot.subscriptionId, frozenSnapshot: snapshot, binding: readStockWaitRecoveryBinding(candidate.binding) };
      });
    },
    async closeStale(limit: number, asOf: string) {
      const fn = bounded ? "subscription_stock_wait_job_close_stale_bounded" : "subscription_stock_wait_job_close_stale";
      await options.executor.query(`SELECT public.${fn}($1::integer,$2::timestamptz)`, [limit, asOf]);
    },
  };
}
