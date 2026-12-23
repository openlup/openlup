import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** One renewal operation with its active payment attempt, as the database holds it. */
export interface RenewalPaymentRow {
  operationId: string; fingerprint: string; state: string; operationRef: string | null;
  /** The run that asked for the payment still holds its lease. */
  running: boolean;
  /** A payment retry of this renewal exists. */
  retried: boolean;
  attempts: number;
  /** The store holds the provider's signed success for this payment, applied or not, and it needs no review. */
  successStored: boolean;
  intentId: string; intentStatus: string; amountMinor: number; currency: string;
  attemptId: string | null; provider: string | null; attemptStatus: string | null; attemptRef: string | null;
  providerKey: string | null; providerFingerprint: string | null;
  /** The provider account that this renewal was charged on, when its purchase fixed one. */
  accountRef: string | null;
}

const text = (value: unknown) => value == null ? null : String(value);
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};

/** The runtime role cannot read the attempt tables, so the attempt comes from the functions that the rail uses. */
export async function readRenewalPayment(db: SubscriptionQueryExecutor, intentId: string): Promise<RenewalPaymentRow | null> {
  // A later run takes a new lease on an old attempt. It never charges, so only the lease of the asking run counts.
  const row = (await db.query(`SELECT op.id,op.operation_fingerprint,op.state,op.external_attempt_ref,
      coalesce(op.lease_expires_at>now() AND op.attempt_prepared_at>=op.claimed_at,false) AS running,
      EXISTS(SELECT 1 FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=op.id) AS retried,
      i.id AS intent_id,i.status AS intent_status,i.amount_minor,i.currency_code,
      public.payment_provider_attempt_read(i.id,NULL) AS attempt,
      public.commerce_checkout_payment_guidance_snapshot(i.order_id,i.id,NULL::uuid) AS history
    FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
    WHERE i.id=$1::uuid`, [intentId])).rows[0];
  if (!row) return null;
  const read = record(row.attempt), history = record(row.history);
  const attempt = record(read.paymentAttempt), request = record(read.requestPayload);
  return { operationId: String(row.id), fingerprint: String(row.operation_fingerprint), state: String(row.state),
    operationRef: text(row.external_attempt_ref), running: row.running === true, retried: row.retried === true,
    attempts: Array.isArray(history.attempts) ? history.attempts.length : 0,
    successStored: history.observedSuccess === true && read.captureReviewRequired !== true,
    intentId: String(row.intent_id), intentStatus: String(row.intent_status), amountMinor: Number(row.amount_minor), currency: String(row.currency_code),
    attemptId: text(attempt.id), provider: text(attempt.provider), attemptStatus: text(attempt.status), attemptRef: text(attempt.providerAttemptId),
    providerKey: text(request.providerIdempotencyKey), providerFingerprint: text(request.providerRequestFingerprint),
    accountRef: text(record(request.paymentScope).accountRef) };
}

/** True when the reference is saved on this renewal already, or can be saved on it. With several attempts nothing says
 * which of them the payment belongs to. */
export function acceptsRenewalReference(row: RenewalPaymentRow, provider: string, reference: string): boolean {
  return row.state === "attempt_prepared" && row.attempts === 1 && !row.retried && row.attemptId !== null && row.provider === provider
    && (row.attemptRef ? row.attemptRef === reference : row.attemptStatus === "created" && row.intentStatus === "created")
    && (!row.operationRef || row.operationRef === reference);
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
