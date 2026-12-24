import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** One renewal operation with its active payment attempt, as the database holds it. */
export interface RenewalPaymentRow {
  operationId: string; fingerprint: string; state: string; operationRef: string | null;
  /** The state of this renewal's retry. Null when no refusal is recorded. */
  retry: string | null;
  /** The references of all earlier payments, when the active attempt is the payment of the prepared retry. Else null. */
  earlier: (string | null)[] | null;
  attempts: number;
  subscriptionId: string; orderId: string;
  intentId: string; intentStatus: string; amountMinor: number; currency: string;
  attemptId: string | null; paymentId: string | null; provider: string | null; attemptStatus: string | null; attemptRef: string | null;
  /** Every name of the active attempt's payment: its reference, and the name that the provider's events use. */
  names: string[];
  providerKey: string | null; providerFingerprint: string | null;
  /** The provider account that this renewal was charged on, when its purchase fixed one. */
  accountRef: string | null;
  /** False when the order or its payment ended without money. A payment that arrives later goes back to the customer. */
  payable: boolean;
}

const text = (value: unknown) => value == null ? null : String(value);
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};

/** Every name of one saved attempt's payment, from `payment_provider_attempt_read`. */
export function renewalPaymentNames(saved: Record<string, unknown>): string[] {
  const attempt = record(saved.paymentAttempt);
  return [...new Set([attempt.providerAttemptId, attempt.providerSessionId, record(saved.responsePayload).providerAttemptId])]
    .filter((name): name is string => typeof name === "string" && name !== "");
}

/** The runtime role cannot read the attempt tables, so the attempt comes from the functions that the rail uses. */
export async function readRenewalPayment(db: SubscriptionQueryExecutor, by: { intentId: string } | { operationId: string }): Promise<RenewalPaymentRow | null> {
  const row = (await db.query(`SELECT op.id,op.subscription_id,op.operation_fingerprint,op.state,op.external_attempt_ref,
      retry.state AS retry,
      (SELECT jsonb_build_object('attempts',retry.attempt_sequence+1,'request',sent.input) FROM public.subscription_retry_receipts sent
        WHERE retry.state='prepared' AND sent.obligation_id=retry.id AND sent.kind='prepare' AND sent.attempt_sequence=retry.attempt_sequence) AS prepared,
      i.id AS intent_id,i.order_id,i.status AS intent_status,
      i.status<>'cancelled' AND (SELECT o.status NOT IN ('cancelled','expired') FROM public.commerce_orders o WHERE o.id=i.order_id) AS payable,i.amount_minor,i.currency_code,
      public.payment_provider_attempt_read(i.id,NULL) AS attempt,
      public.commerce_checkout_payment_guidance_snapshot(i.order_id,i.id,NULL::uuid) AS history
    FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
    LEFT JOIN public.subscription_retry_obligations retry ON retry.renewal_operation_id=op.id
    WHERE ${"intentId" in by ? "i.id" : "op.id"}=$1::uuid`, ["intentId" in by ? by.intentId : by.operationId])).rows[0];
  if (!row) return null;
  const read = record(row.attempt), history = record(row.history);
  const attempt = record(read.paymentAttempt), request = record(read.requestPayload);
  const prepared = record(row.prepared), sent = record(prepared.request);
  const attempts: unknown[] = Array.isArray(history.attempts) ? history.attempts : [];
  let earlier: RenewalPaymentRow["earlier"] = null;
  if (history.historyComplete === true && attempts.length === prepared.attempts && attempt.idempotencyKey === sent.idempotencyKey
    && request.providerIdempotencyKey === sent.providerIdempotencyKey) {
    earlier = [];
    for (const { id } of attempts.map(record)) if (id !== attempt.id) {
      const saved = record((await db.query("SELECT public.payment_provider_attempt_read($1::uuid,$2::uuid) AS saved", [row.intent_id, id])).rows[0]?.saved);
      // A decline in the provider's reply is kept without the attempt's own reference.
      const reply = record(saved.responsePayload);
      earlier.push(text(record(saved.paymentAttempt).providerAttemptId) ?? (reply.providerDeclined === true ? text(reply.providerAttemptId) : null));
    }
  }
  return { operationId: String(row.id), fingerprint: String(row.operation_fingerprint), state: String(row.state),
    operationRef: text(row.external_attempt_ref), retry: text(row.retry),
    subscriptionId: String(row.subscription_id), orderId: String(row.order_id),
    attempts: attempts.length, earlier,
    intentId: String(row.intent_id), intentStatus: String(row.intent_status), amountMinor: Number(row.amount_minor), currency: String(row.currency_code),
    attemptId: text(attempt.id), paymentId: text(attempt.paymentId), provider: text(attempt.provider), attemptStatus: text(attempt.status), attemptRef: text(attempt.providerAttemptId),
    names: renewalPaymentNames(read),
    providerKey: text(request.providerIdempotencyKey), providerFingerprint: text(request.providerRequestFingerprint),
    accountRef: text(record(request.paymentScope).accountRef), payable: row.payable === true };
}

/** The longest reference that `commerce_acknowledge_subscription_renewal_attempt` saves, in characters. */
export const RENEWAL_REFERENCE_MAX = 240;

/** True when the reference is saved on this renewal already, or can be saved on it. The provider names the renewal and not the
 * attempt. So the payment of a retry is known only when every earlier payment has its own saved reference. */
export function acceptsRenewalReference(row: RenewalPaymentRow, provider: string, reference: string): boolean {
  if (reference.trim() === "" || [...reference].length > RENEWAL_REFERENCE_MAX || row.attemptId === null || row.provider !== provider) return false;
  if (row.retry) return row.attempts > 1 && row.earlier?.length === row.attempts - 1 && row.earlier.every(known => known && known !== reference)
    && !row.attemptRef && row.attemptStatus === "created" && row.intentStatus === "failed";
  return row.state === "attempt_prepared" && row.attempts === 1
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
  // The first decline already closed the operation of a retry.
  if (!row.operationRef && !row.retry) {
    await input.acknowledge({ operationId: row.operationId, operationFingerprint: row.fingerprint,
      externalAttemptRef: input.reference, acknowledgedAt: input.at });
  }
}

/** Makes the payment that the provider names the active attempt of its renewal, before its result is applied. Without a
 * reference it takes, or adds, the attempt of the open charge. The caller holds the aggregate lock and the proof. */
export async function attachRenewalPayment(tx: SubscriptionQueryExecutor, row: RenewalPaymentRow, input: {
  provider: string; reference: string | null; account: { accountRef: string; mode: string } | undefined; at: string;
  acknowledge: Parameters<typeof saveRenewalReference>[2]["acknowledge"];
}): Promise<string> {
  const attempt = String((await tx.query("SELECT public.subscription_renewal_payment_attach($1::uuid,$2,$3,$4::jsonb) AS id",
    [row.operationId, input.provider, input.reference, input.account ? JSON.stringify({ accountRef: input.account.accountRef, mode: input.account.mode }) : null])).rows[0]?.id);
  if (row.state === "attempt_prepared" && !row.operationRef && !row.retry) {
    await input.acknowledge({ operationId: row.operationId, operationFingerprint: row.fingerprint, externalAttemptRef: input.reference ?? attempt, acknowledgedAt: input.at });
  }
  return attempt;
}

/** Keeps a collected payment that this renewal does not need, until its money went back to the customer. */
export async function reportSecondPayment(db: SubscriptionQueryExecutor, input: { subscriptionId: string; operationId: string; provider: string; reference: string; at: string }): Promise<void> {
  await db.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES($1::uuid,'subscription.renewal_payment_review',$2,$3::jsonb,$4::timestamptz) ON CONFLICT DO NOTHING`, [input.subscriptionId,
    `renewal-payment-review:${input.operationId}:${input.reference}`, JSON.stringify({ renewalOperationId: input.operationId, provider: input.provider,
      providerPaymentRef: input.reference, paymentAttemptId: null }), input.at]);
}

/** True for a payment that was reported as a second one and did not prove to be the booked one. */
export async function isSecondPayment(db: SubscriptionQueryExecutor, operationId: string, reference: string): Promise<boolean> {
  return (await db.query(`SELECT FROM public.subscription_events reported WHERE reported.idempotency_key='renewal-payment-review:'||$1
    AND NOT EXISTS(SELECT FROM public.subscription_events ended WHERE ended.idempotency_key='renewal-payment-returned:'||$1 AND ended.payload->>'booked'='true')`, [`${operationId}:${reference}`])).rows.length > 0;
}

/** Ends the case of a second payment, once. The amount is zero when the customer is owed nothing for it. `booked`: it is the renewal's own payment under another name. */
export async function recordReturnedPayment(db: SubscriptionQueryExecutor, input: { subscriptionId: string; operationId: string; provider: string; reference: string;
  amountMinor: number; currency: string; at: string; booked?: boolean }): Promise<boolean> {
  return (await db.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES($1::uuid,'subscription.renewal_payment_returned',$2,$3::jsonb,$4::timestamptz) ON CONFLICT DO NOTHING RETURNING id`, [input.subscriptionId,
    `renewal-payment-returned:${input.operationId}:${input.reference}`, JSON.stringify({ renewalOperationId: input.operationId, provider: input.provider,
      providerPaymentRef: input.reference, amountMinor: input.amountMinor, currency: input.currency, ...(input.booked ? { booked: true } : {}) }), input.at])).rows.length === 1;
}

/** Closes a renewal whose first payment the payment owner settled in this transaction. A recovered retry closes itself.
 * The operation keeps the reference that it was acknowledged with. */
export async function closePaidRenewal(tx: SubscriptionQueryExecutor, intentId: string, reference: string,
  recordTerminalOutcome: (outcome: { operationId: string; operationFingerprint: string; eventKey: string; outcome: "succeeded"; externalRef: string; occurredAt: string }) => Promise<unknown>): Promise<void> {
  const row = (await tx.query(`SELECT op.id,op.operation_fingerprint,op.external_attempt_ref,truth.ingest_idempotency_key,truth.occurred_at::text AS occurred_at
    FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
    JOIN public.payment_truth_events truth ON truth.settlement_intent_id=i.id AND truth.outcome='captured' AND truth.state='settled'
    WHERE i.id=$1::uuid AND op.state='attempt_prepared'
      AND NOT EXISTS(SELECT 1 FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=op.id)
    ORDER BY truth.created_at,truth.id LIMIT 1`, [intentId])).rows[0];
  if (row) await recordTerminalOutcome({ operationId: String(row.id), operationFingerprint: String(row.operation_fingerprint),
    eventKey: String(row.ingest_idempotency_key), outcome: "succeeded", externalRef: text(row.external_attempt_ref) ?? reference, occurredAt: String(row.occurred_at) });
}

/** The database allows one attempt per provider payment. The failed transaction saved nothing. */
export function referenceInUse(error: unknown): boolean {
  const { code, constraint } = record(error);
  return code === "23505" && constraint === "payment_provider_attempts_provider_attempt_key";
}
