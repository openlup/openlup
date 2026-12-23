import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** One renewal operation with its active payment attempt, as the database holds it. */
export interface RenewalPaymentRow {
  operationId: string; fingerprint: string; identityKey: string; state: string; operationRef: string | null;
  /** The run that asked for the payment still holds its lease. */
  running: boolean;
  /** The payment retries of this renewal have started, so it can have more than one attempt. */
  retried: boolean;
  intentId: string | null; intentStatus: string | null; orderId: string | null; cycleId: string | null;
  amountMinor: number; currency: string | null;
  attemptId: string | null; provider: string | null; attemptStatus: string | null; attemptRef: string | null;
  providerKey: string | null; providerFingerprint: string | null;
}

export type RenewalReferenceRefusal = "operation_unknown" | "already_settled" | "payment_not_prepared" | "payment_ambiguous"
  | "provider_mismatch" | "another_reference_saved" | "reference_in_use" | "run_active";

const text = (value: unknown) => value == null ? null : String(value);
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};

/** The runtime role cannot read the attempt tables, so the attempt comes from the function that the rail uses. */
export async function readRenewalPayment(db: SubscriptionQueryExecutor, by: "operation" | "intent", id: string): Promise<RenewalPaymentRow | null> {
  // A later run takes a new lease on an old attempt. It never charges, so only the lease of the asking run counts.
  const row = (await db.query(`SELECT op.id,op.operation_fingerprint,op.identity_key,op.state,op.external_attempt_ref,
      coalesce(op.lease_expires_at>now() AND op.attempt_prepared_at>=op.claimed_at,false) AS running,
      EXISTS(SELECT 1 FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=op.id) AS retried,
      i.id AS intent_id,i.status AS intent_status,i.order_id,o.subscription_cycle_id,i.amount_minor,i.currency_code
    FROM public.subscription_renewal_operations op
    LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
    LEFT JOIN public.commerce_orders o ON o.id=i.order_id
    WHERE ${by === "operation" ? "op.id" : "i.id"}=$1::uuid`, [id])).rows[0];
  if (!row) return null;
  const read = row.intent_id == null ? {} : record((await db.query("SELECT public.payment_provider_attempt_read($1::uuid,NULL) AS response",
    [row.intent_id])).rows[0]?.response);
  const attempt = record(read.paymentAttempt), request = record(read.requestPayload);
  return { operationId: String(row.id), fingerprint: String(row.operation_fingerprint), identityKey: String(row.identity_key),
    state: String(row.state), operationRef: text(row.external_attempt_ref), running: row.running === true, retried: row.retried === true,
    intentId: text(row.intent_id), intentStatus: text(row.intent_status), orderId: text(row.order_id), cycleId: text(row.subscription_cycle_id),
    amountMinor: Number(row.amount_minor), currency: text(row.currency_code), attemptId: text(attempt.id),
    provider: text(attempt.provider), attemptStatus: text(attempt.status), attemptRef: text(attempt.providerAttemptId),
    providerKey: text(request.providerIdempotencyKey), providerFingerprint: text(request.providerRequestFingerprint) };
}

/** Null when the reference is saved on this renewal already, or can be saved on it. */
export function refuseRenewalReference(row: RenewalPaymentRow | null, provider: string, reference: string): RenewalReferenceRefusal | null {
  if (!row) return "operation_unknown";
  if (row.state === "succeeded" || row.state === "refused") return "already_settled";
  if (row.state !== "attempt_prepared" || !row.intentId || !row.attemptId) return "payment_not_prepared";
  if (row.retried) return "payment_ambiguous";
  if (row.provider !== provider) return "provider_mismatch";
  if ((row.attemptRef && row.attemptRef !== reference) || (row.operationRef && row.operationRef !== reference)) return "another_reference_saved";
  if (!row.attemptRef && (row.attemptStatus !== "created" || row.intentStatus !== "created")) return "payment_not_prepared";
  return row.running ? "run_active" : null;
}

/**
 * Saves the reference on the attempt and on the operation in the caller's transaction. The aggregate lock comes first,
 * as in the finalize call of a live run, so a run and this save cannot both write. The checks repeat under that lock.
 */
export async function saveRenewalReference(tx: SubscriptionQueryExecutor, input: {
  intentId: string; provider: string; reference: string; at: string;
  /** A signed success has the final result, so it need not wait for the run that asked for the payment. */
  whileRunning?: boolean;
  acknowledge(request: { operationId: string; operationFingerprint: string; externalAttemptRef: string; acknowledgedAt: string }): Promise<unknown>;
}): Promise<{ row: RenewalPaymentRow; refusal: null } | { row: null; refusal: RenewalReferenceRefusal }> {
  await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [input.intentId]);
  const row = await readRenewalPayment(tx, "intent", input.intentId);
  const refusal = refuseRenewalReference(row, input.provider, input.reference);
  if (!row || (refusal && !(refusal === "run_active" && input.whileRunning))) return { row: null, refusal: refusal ?? "operation_unknown" };
  if (!row.attemptRef) {
    await tx.query("SELECT public.payment_provider_attempt_finalize($1,$2::uuid,$3::uuid,$4,$5,$6,NULL,'processing',NULL,'{}'::jsonb,$7::jsonb)",
      [`provider-late:${row.attemptId}:finalize`, row.intentId, row.attemptId, row.providerKey, row.providerFingerprint,
        input.reference, JSON.stringify({ referenceSavedLate: true })]);
  }
  if (!row.operationRef) {
    await input.acknowledge({ operationId: row.operationId, operationFingerprint: row.fingerprint,
      externalAttemptRef: input.reference, acknowledgedAt: input.at });
  }
  return { row, refusal: null };
}

/** The database allows one attempt per provider payment. The failed transaction saved nothing. */
export function referenceInUse(error: unknown): boolean {
  const { code, constraint } = record(error);
  return code === "23505" && constraint === "payment_provider_attempts_provider_attempt_key";
}
