import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** One renewal operation with its active payment attempt, as the database holds it. */
export interface RenewalPaymentRow {
  operationId: string; fingerprint: string; identityKey: string; state: string; operationRef: string | null;
  /** The run that asked for the payment still holds its lease. */
  running: boolean;
  /** Every pass that takes the renewal raises it. */
  generation: number;
  /** A payment retry of this renewal exists, and `retryOpen` when one was started and has no result. */
  retried: boolean; retryOpen: boolean;
  attempts: number;
  intentId: string | null; intentStatus: string | null; orderId: string | null; cycleId: string | null;
  amountMinor: number; currency: string | null;
  attemptId: string | null; provider: string | null; attemptStatus: string | null; attemptRef: string | null;
  providerKey: string | null; providerFingerprint: string | null;
  /** The provider account that this renewal was charged on, when its purchase fixed one. */
  accountRef: string | null;
}

export type RenewalReferenceRefusal = "operation_unknown" | "already_settled" | "payment_not_prepared" | "payment_ambiguous"
  | "provider_mismatch" | "another_reference_saved" | "reference_in_use" | "run_active";

const text = (value: unknown) => value == null ? null : String(value);
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};

/** The runtime role cannot read the attempt tables, so the attempt comes from the function that the rail uses. */
export async function readRenewalPayment(db: SubscriptionQueryExecutor, by: "operation" | "intent", id: string): Promise<RenewalPaymentRow | null> {
  // A later run takes a new lease on an old attempt. It never charges, so only the lease of the asking run counts.
  const row = (await db.query(`SELECT op.id,op.claim_generation,op.operation_fingerprint,op.identity_key,op.state,op.external_attempt_ref,
      coalesce(op.lease_expires_at>now() AND op.attempt_prepared_at>=op.claimed_at,false) AS running,
      EXISTS(SELECT 1 FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=op.id) AS retried,
      EXISTS(SELECT 1 FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=op.id AND retry.state='prepared') AS retry_open,
      i.id AS intent_id,i.status AS intent_status,i.order_id,o.subscription_cycle_id,i.amount_minor,i.currency_code
    FROM public.subscription_renewal_operations op
    LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
    LEFT JOIN public.commerce_orders o ON o.id=i.order_id
    WHERE ${by === "operation" ? "op.id" : "i.id"}=$1::uuid`, [id])).rows[0];
  if (!row) return null;
  const read = row.intent_id == null ? {} : record((await db.query("SELECT public.payment_provider_attempt_read($1::uuid,NULL) AS response",
    [row.intent_id])).rows[0]?.response);
  const history = row.intent_id == null ? {} : record((await db.query(
    "SELECT public.commerce_checkout_payment_guidance_snapshot($1::uuid,$2::uuid,NULL::uuid) AS response", [row.order_id, row.intent_id])).rows[0]?.response);
  const attempt = record(read.paymentAttempt), request = record(read.requestPayload);
  return { operationId: String(row.id), fingerprint: String(row.operation_fingerprint), identityKey: String(row.identity_key),
    state: String(row.state), operationRef: text(row.external_attempt_ref), running: row.running === true, generation: Number(row.claim_generation), retried: row.retried === true,
    retryOpen: row.retry_open === true, attempts: Array.isArray(history.attempts) ? history.attempts.length : 0,
    intentId: text(row.intent_id), intentStatus: text(row.intent_status), orderId: text(row.order_id), cycleId: text(row.subscription_cycle_id),
    amountMinor: Number(row.amount_minor), currency: text(row.currency_code), attemptId: text(attempt.id),
    provider: text(attempt.provider), attemptStatus: text(attempt.status), attemptRef: text(attempt.providerAttemptId),
    providerKey: text(request.providerIdempotencyKey), providerFingerprint: text(request.providerRequestFingerprint),
    accountRef: text(record(request.paymentScope).accountRef) };
}

/** Null when the reference is saved on this renewal already, or can be saved on it. */
export function refuseRenewalReference(row: RenewalPaymentRow | null, provider: string, reference: string): RenewalReferenceRefusal | null {
  if (!row) return "operation_unknown";
  // First: with several attempts nothing says which of them the payment belongs to, and money may have been taken.
  if (row.retryOpen || row.attempts > 1 || (row.retried && row.state === "attempt_prepared")) {
    return row.intentStatus === "settled" && row.attemptRef === reference ? "already_settled" : "payment_ambiguous";
  }
  if (row.state === "succeeded" || row.state === "refused") return "already_settled";
  if (row.state !== "attempt_prepared" || !row.intentId || !row.attemptId) return "payment_not_prepared";
  if (row.provider !== provider) return "provider_mismatch";
  if ((row.attemptRef && row.attemptRef !== reference) || (row.operationRef && row.operationRef !== reference)) return "another_reference_saved";
  if (!row.attemptRef && (row.attemptStatus !== "created" || row.intentStatus !== "created")) return "payment_not_prepared";
  return row.running ? "run_active" : null;
}

/** Saves the reference on the attempt and on the operation. The caller holds the aggregate lock and read `row` under it. */
export async function saveRenewalReference(tx: SubscriptionQueryExecutor, row: RenewalPaymentRow, input: {
  reference: string; at: string;
  acknowledge(request: { operationId: string; operationFingerprint: string; externalAttemptRef: string; acknowledgedAt: string }): Promise<unknown>;
}): Promise<void> {
  if (!row.attemptRef) {
    await tx.query("SELECT public.payment_provider_attempt_finalize($1,$2::uuid,$3::uuid,$4,$5,$6,NULL,'processing',NULL,'{}'::jsonb,$7::jsonb)",
      [`provider-late:${row.attemptId}:finalize`, row.intentId, row.attemptId, row.providerKey, row.providerFingerprint,
        input.reference, JSON.stringify({ referenceSavedLate: true })]);
  }
  if (!row.operationRef) {
    await input.acknowledge({ operationId: row.operationId, operationFingerprint: row.fingerprint,
      externalAttemptRef: input.reference, acknowledgedAt: input.at });
  }
}

/** The database allows one attempt per provider payment. The failed transaction saved nothing. */
export function referenceInUse(error: unknown): boolean {
  const { code, constraint } = record(error);
  return code === "23505" && constraint === "payment_provider_attempts_provider_attempt_key";
}
