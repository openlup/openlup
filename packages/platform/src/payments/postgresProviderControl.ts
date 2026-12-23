import { z } from "zod";
import type { PostgresPaymentTruthOptions } from "./contracts/truth.js";
import { createPostgresPreparedAttemptPersistencePort, decodeProviderAttempt, finalizeAttemptArgs, type PaymentProviderExecutor } from "./postgresPreparedAttempt.js";
import type { PreparedAttemptPersistencePort } from "./contracts/preparedAttempt.js";

export interface ProviderPaymentIntentInput {
  idempotencyKey: string;
  targetKind: "one_time_order" | "subscription_cycle";
  orderId: string;
  subscriptionId?: string | null;
  subscriptionCycleId?: string | null;
  amountMinor: number;
  currency: string;
  metadata: Record<string, unknown>;
  channelKey: string;
  at: string;
}
export interface ProviderPaymentAttemptInput {
  idempotencyKey: string;
  paymentIntentId: string;
  provider: string;
  providerAttemptId: string | null;
  providerSessionId: string | null;
  attemptStatus: "blocked_preflight" | "sent_to_provider" | "requires_action" | "processing";
  nextActionKind: string | null;
  requestPayload: Record<string, unknown>;
  responsePayload: Record<string, unknown>;
}
export interface ProviderPaymentResultInput {
  idempotencyKey: string;
  paymentIntentId: string;
  paymentEventId: string | null;
  resultStatus: "succeeded" | "failed" | "expired" | "refunded" | "partially_refunded" | "disputed";
  occurredAt: string;
  failureReason: string | null;
  failureClass?: string | null;
  failureClassDecidedBy?: string | null;
}

function serializeRetryCadence(cadence: PostgresPaymentTruthOptions["retryCadence"]): string | null {
  if (!cadence) return null;
  const hours = cadence.backoffHours;
  if (!Array.isArray(hours) || hours.length !== 3 || !hours.every((value) => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647)) {
    throw new Error("subscription_retry_cadence_invalid");
  }
  return JSON.stringify({ backoffHours: [...hours] });
}

/** Explicit lifecycle admission; historical native intents are never backfilled. */
export function createPostgresProviderPaymentControlPort(db: PaymentProviderExecutor, options: PostgresPaymentTruthOptions) {
  const cadenceJson = serializeRetryCadence(options.retryCadence);
  return {
    ...createPostgresPreparedAttemptPersistencePort(db),
    async createIntent(input: ProviderPaymentIntentInput) {
      const parsed = z.object({ paymentIntent: z.object({ id: z.guid(), paymentId: z.guid(), orderId: z.guid(),
        status: z.string(), amountMinor: z.number().int().positive(), currency: z.string(), replayed: z.boolean() }) }).safeParse(
        (await db.query("SELECT public.payment_provider_intent_create($1,$2,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7,$8::jsonb,$9,$10::timestamptz) AS response",
          [input.idempotencyKey, input.targetKind, input.orderId, input.subscriptionId ?? null, input.subscriptionCycleId ?? null,
            input.amountMinor, input.currency, JSON.stringify(input.metadata), input.channelKey, input.at])).rows[0]?.response);
      if (!parsed.success) throw new Error("payment_provider_intent_readback_invalid");
      return parsed.data.paymentIntent;
    },
    async recordAttempt(input: ProviderPaymentAttemptInput) {
      const parsed = z.object({ paymentAttempt: z.object({ id: z.guid(), paymentIntentId: z.guid(),
        status: z.enum(["blocked_preflight", "sent_to_provider", "requires_action", "processing"]), provider: z.string(),
        idempotencyKey: z.string(), replayed: z.boolean() }) }).safeParse((await db.query(
        "SELECT public.payment_provider_attempt_record($1,$2::uuid,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) AS response",
        [input.idempotencyKey, input.paymentIntentId, input.provider, input.providerAttemptId, input.providerSessionId,
          input.attemptStatus, input.nextActionKind, JSON.stringify(input.requestPayload), JSON.stringify(input.responsePayload)],
      )).rows[0]?.response);
      if (!parsed.success) throw new Error("payment_provider_attempt_record_readback_invalid");
      return parsed.data.paymentAttempt;
    },
    async applyPaymentResult(input: ProviderPaymentResultInput) {
      const baseArgs = [
        input.idempotencyKey, input.paymentIntentId, input.paymentEventId, input.resultStatus, input.occurredAt,
        input.failureReason, input.failureClass ?? null, input.failureClassDecidedBy ?? null,
        options.dunningTemplateSlug, options.recoveryUrlPath, options.recoveryTemplateSlug,
      ];
      const sql = cadenceJson === null
        ? "SELECT public.payment_provider_result_apply($1,$2::uuid,$3::uuid,$4,$5::timestamptz,$6,$7,$8,$9,$10,$11) AS response"
        : "SELECT public.payment_provider_result_apply($1,$2::uuid,$3::uuid,$4,$5::timestamptz,$6,$7,$8,$9,$10,$11,$12::jsonb) AS response";
      const parsed = z.object({ paymentResult: z.object({ replayed: z.boolean(), paymentIntentId: z.guid(),
        paymentAttemptId: z.guid(), paymentId: z.guid(), orderId: z.guid(), status: z.string(), kind: z.string() }) }).safeParse(
        (await db.query(sql, cadenceJson === null ? baseArgs : [...baseArgs, cadenceJson])).rows[0]?.response);
      if (!parsed.success) throw new Error("payment_provider_result_readback_invalid");
      return parsed.data.paymentResult;
    },
  };
}

/** The provider certainly received nothing. One statement finalizes the attempt and expires it with its one-time order,
 * which releases the stock. Nothing is saved when either part is refused, so the attempt then counts as unknown.
 * `orderExpired` is what the database holds afterwards: an order that closed in the meantime keeps its own end. */
export async function expireUnsentAttempt(db: PaymentProviderExecutor, options: PostgresPaymentTruthOptions,
  input: Parameters<PreparedAttemptPersistencePort["finalizeProviderAttempt"]>[0] & { failureClass: string }) {
  const row = (await db.query(
    `WITH finalized AS MATERIALIZED (
       SELECT public.payment_provider_attempt_finalize($1,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb) AS response)
     SELECT response, public.payment_provider_result_apply($12,$2::uuid,NULL::uuid,'expired',now(),'payment_not_sent',$13,'execution',$14,$15,$16) AS applied
       FROM finalized`,
    [...finalizeAttemptArgs(input), `${input.idempotencyKey}:unsent`, input.failureClass,
      options.dunningTemplateSlug, options.recoveryUrlPath, options.recoveryTemplateSlug])).rows[0];
  const saved = decodeProviderAttempt(row?.response);
  const applied = z.object({ paymentResult: z.object({ kind: z.string(), orderId: z.guid() }) }).safeParse(row?.applied);
  if (!applied.success || applied.data.paymentResult.kind !== "state_changed") return { attempt: saved, orderExpired: false };
  const order = (await db.query("SELECT status FROM public.commerce_orders WHERE id = $1::uuid", [applied.data.paymentResult.orderId])).rows[0];
  return { attempt: { ...saved, status: "expired" as const }, orderExpired: order?.status === "expired" };
}
