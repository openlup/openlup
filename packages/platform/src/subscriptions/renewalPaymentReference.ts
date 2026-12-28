import type { ProviderRenewalPaymentPorts } from "./postgresProviderRenewalBinding.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** One saved payment. `own`: the one of the open charge. `names`: everything that the store saved as its name.
 * `late`: the reference did not come with the reply to this charge, so it can belong to another charge of the renewal. */
export interface RenewalPaymentAttempt { id: string; own: boolean; reference: string | null; late: boolean; names: string[]; customerRef: string | null }
/** One renewal operation with its active payment attempt, as the database holds it. */
export interface RenewalPaymentRow {
  operationId: string; fingerprint: string; state: string; operationRef: string | null;
  /** The state of this renewal's retry. Null when no refusal is recorded. */
  retry: string | null;
  /** Every saved payment. A charge is saved before it is sent. `complete`: the store lost none of them. */
  attempts: RenewalPaymentAttempt[]; complete: boolean;
  subscriptionId: string; orderId: string;
  intentId: string; intentStatus: string; amountMinor: number; currency: string;
  attemptId: string | null; paymentId: string | null; provider: string | null; attemptStatus: string | null; attemptRef: string | null;
  providerKey: string | null; providerFingerprint: string | null;
  /** The provider account that this renewal was charged on, when its purchase fixed one. */
  accountRef: string | null;
  /** Tax comes on top of the price. A refusal then opens no case and has no retry. */
  netFixed: boolean;
  /** False when the order or its payment ended without money. A payment that arrives later goes back to the customer. */
  payable: boolean;
}

const text = (value: unknown) => value == null || value === "" ? null : String(value);
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};

/** No enrollment on older databases. Compare the rail to the original
 * account before asking a provider about any payment of an enrolled sale. */
export async function renewalSaleScope(db: SubscriptionQueryExecutor, intent: string, payments: ProviderRenewalPaymentPorts) {
  if ((await db.query("SELECT to_regprocedure('public.renewal_sale_retry(uuid,text,jsonb)') IS NOT NULL AS installed")).rows[0]?.installed !== true) return null;
  const sale = (await db.query("SELECT public.renewal_sale_retry($1,'read','{}')->'binding' AS binding", [intent])).rows[0]?.binding;
  if (sale == null) return null;
  const scope = record(record(sale).scope), adapter = payments.adapter.accountScope;
  const matches = scope.providerKey === payments.provider && scope.channelKey === payments.provider
    && scope.mode === "test" && payments.mode === "test" && adapter?.mode === "test"
    && scope.currency === "USD" && scope.methodKey === "card"
    && !!text(scope.accountRef) && scope.accountRef === adapter.accountRef;
  return { scope, matches };
}

/** Every name of one saved attempt's payment, from `payment_provider_attempt_read`. */
export function renewalPaymentNames(saved: Record<string, unknown>): string[] {
  const attempt = record(saved.paymentAttempt);
  return [...new Set([attempt.providerAttemptId, attempt.providerSessionId, record(saved.responsePayload).providerAttemptId])]
    .filter((name): name is string => typeof name === "string" && name !== "");
}

/** The runtime role cannot read the attempt tables, so the attempt comes from the functions that the rail uses. */
export async function readRenewalPayment(db: SubscriptionQueryExecutor, by: { intentId: string } | { operationId: string }): Promise<RenewalPaymentRow | null> {
  const row = (await db.query(`SELECT op.id,op.subscription_id,op.operation_fingerprint,op.state,op.external_attempt_ref,op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' AS net_fixed,
      retry.state AS retry,coalesce((SELECT sent.input->>'idempotencyKey' FROM public.subscription_retry_receipts sent
        WHERE sent.obligation_id=retry.id AND sent.kind='prepare' AND sent.attempt_sequence=retry.attempt_sequence),op.identity_key||':initial') AS own,
      i.id AS intent_id,i.order_id,i.status AS intent_status,
      i.status<>'cancelled' AND (SELECT o.status NOT IN ('cancelled','expired') FROM public.commerce_orders o WHERE o.id=i.order_id) AS payable,i.amount_minor,i.currency_code,
      public.payment_provider_attempt_read(i.id,NULL) AS attempt,
      history.saved->'historyComplete' AS complete,(SELECT jsonb_agg(public.payment_provider_attempt_read(i.id,(one->>'id')::uuid)) FROM jsonb_array_elements(history.saved->'attempts') one) AS attempts
    FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
    CROSS JOIN LATERAL (SELECT public.commerce_checkout_payment_guidance_snapshot(i.order_id,i.id,NULL::uuid) AS saved) history
    LEFT JOIN public.subscription_retry_obligations retry ON retry.renewal_operation_id=op.id
    WHERE ${"intentId" in by ? "i.id" : "op.id"}=$1::uuid`, ["intentId" in by ? by.intentId : by.operationId])).rows[0];
  if (!row) return null;
  const read = record(row.attempt), attempt = record(read.paymentAttempt), request = record(read.requestPayload);
  const attempts = (Array.isArray(row.attempts) ? row.attempts : []).map(record).map(saved => {
    const one = record(saved.paymentAttempt), reply = record(saved.responsePayload);
    return { id: String(one.id), own: one.idempotencyKey === row.own, names: renewalPaymentNames(saved), customerRef: text(record(saved.requestPayload).customerRef),
      // A decline in the provider's reply is kept without the attempt's own reference.
      reference: text(one.providerAttemptId) ?? (reply.providerDeclined === true ? text(reply.providerAttemptId) : null),
      late: reply.referenceSavedLate === true && reply.providerAttemptId !== one.providerAttemptId };
  });
  return { operationId: String(row.id), fingerprint: String(row.operation_fingerprint), state: String(row.state),
    operationRef: text(row.external_attempt_ref), retry: text(row.retry),
    subscriptionId: String(row.subscription_id), orderId: String(row.order_id),
    attempts, complete: row.complete === true,
    intentId: String(row.intent_id), intentStatus: String(row.intent_status), amountMinor: Number(row.amount_minor), currency: String(row.currency_code),
    attemptId: text(attempt.id), paymentId: text(attempt.paymentId), provider: text(attempt.provider), attemptStatus: text(attempt.status), attemptRef: text(attempt.providerAttemptId),
    providerKey: text(request.providerIdempotencyKey), providerFingerprint: text(request.providerRequestFingerprint),
    accountRef: text(record(request.paymentScope).accountRef), netFixed: row.net_fixed === true, payable: row.payable === true };
}

/** The longest reference that `commerce_acknowledge_subscription_renewal_attempt` saves, in characters. */
export const RENEWAL_REFERENCE_MAX = 240;

/** True when the reference is saved on this renewal's first payment already, or can be saved on it. */
export function acceptsRenewalReference(row: RenewalPaymentRow, provider: string, reference: string): boolean {
  if (reference.trim() === "" || [...reference].length > RENEWAL_REFERENCE_MAX || row.attemptId === null || row.provider !== provider) return false;
  return row.state === "attempt_prepared" && !row.retry && row.attempts.length === 1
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

type Rail = Pick<ProviderRenewalPaymentPorts, "provider" | "adapter">;
export type RenewalPaymentAnswer = Awaited<ReturnType<Rail["adapter"]["readbackPort"]["readPayment"]>>;

/** Asks the provider about one payment of this renewal. Null: it does not answer. */
export const askRenewalPayment = ({ provider, adapter }: Rail, row: RenewalPaymentRow, reference: string, attemptId = row.attemptId): Promise<RenewalPaymentAnswer | null> =>
  adapter.readbackPort.readPayment({ identity: { provider, intentRef: row.intentId, attemptRef: attemptId ?? row.intentId, providerPaymentRef: reference },
    expectedMoney: { amountMinor: row.amountMinor, currency: row.currency }, purpose: "recovery", includeDiagnostic: true }).catch(() => null);

/** Whether a known answer has the order, the account and the money of this renewal, and the proof of a paid one. Two renewals can
 * have the same price, so the provider's record names the renewal, or else `named`: a signed event or the store itself does. */
export function describesRenewal({ adapter }: Rail, row: RenewalPaymentRow, read: Extract<RenewalPaymentAnswer, { observedMoney: unknown }>, named: boolean): boolean {
  return (read.intentRef ? read.intentRef === row.intentId : named)
    && (read.providerAccountRef ? read.providerAccountRef === (row.accountRef ?? adapter.accountScope?.accountRef) : !row.accountRef || read.kind !== "succeeded")
    && (read.kind !== "succeeded" || (read.capturedAmountBasis === "provider_capture_v1" && !!read.providerOccurredAt))
    && read.observedMoney.currency === row.currency && read.observedMoney.amountMinor === row.amountMinor;
}

/** Which payment these names mean: the one that the renewal booked, a second one, or not known. Only proof makes it a second one:
 * the renewal ended unpaid, the provider's replies to two charges named the two payments, or the provider lists both. */
export async function identifyRenewalPayment(rail: Rail, row: RenewalPaymentRow, names: string[]): Promise<"booked" | "second" | "unknown"> {
  if (!row.payable && row.intentStatus !== "settled") return "second";
  const booked = row.attempts.find(({ id }) => id === row.attemptId);
  if (names.some(name => booked?.names.includes(name))) return "booked";
  if (booked?.reference && !booked.late && row.attempts.some(({ reference, late }) => reference && !late && names.includes(reference))) return "second";
  const listed = booked?.customerRef ? await rail.adapter.readbackPort.findPayments?.({ intentRef: row.intentId, customerRef: booked.customerRef }).catch(() => null) : null;
  return [booked?.names, names].every(one => one?.some(name => listed?.providerPaymentRefs.includes(name))) ? "second" : "unknown";
}

/** A collected payment beside the booked one. */
interface OtherPayment { provider: string; reference: string; at: string }
const addEvent = async (db: SubscriptionQueryExecutor, row: Pick<RenewalPaymentRow, "subscriptionId" | "operationId">, type: "review" | "returned", key: string, payload: Record<string, unknown>, at: string) =>
  (await db.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES($1::uuid,'subscription.renewal_payment_'||$2::text,'renewal-payment-'||$3::text,$4::jsonb,$5::timestamptz) ON CONFLICT DO NOTHING RETURNING id`,
  [row.subscriptionId, type, key, JSON.stringify({ renewalOperationId: row.operationId, ...payload }), at])).rows[0];

/** Keeps a collected payment that this renewal does not need, until its money went back to the customer. `proved` has every known
 * name of a second payment, so that its refunds and disputes are no evidence about the order. Without it, a person checks the payment. */
export async function reportSecondPayment(db: SubscriptionQueryExecutor, row: Pick<RenewalPaymentRow, "subscriptionId" | "operationId">,
  { provider, reference, at }: OtherPayment, proved?: string[]): Promise<void> {
  await addEvent(db, row, "review", `${proved ? "second" : "review"}:${row.operationId}:${reference}`, { provider, providerPaymentRef: reference, paymentAttemptId: null, ...(proved ? { proved } : {}) }, at);
}

type FindRefund = (request: { providerPaymentRef: string; providerIdempotencyKey: string }) => Promise<{ kind: "found"; status: "pending" | "succeeded" | "failed" } | { kind: "absent" | "unknown" }>;
/** What the provider holds of the store's own refund of a second payment. A refund that ended as failed sent no money, so a new one
 * follows under its own number, up to `followers` of them. `sent` answers for the last number. */
export async function readPaymentReturn(adapter: { findRefund?: FindRefund }, operationId: string, reference: string, followers: number) {
  for (let number = 0; ; number++) {
    const request = { providerPaymentRef: reference, providerIdempotencyKey: `renewal-payment-return:${operationId}:${reference}${number ? `:${number}` : ""}` };
    const sent = await adapter.findRefund!(request);
    if (sent.kind !== "found" || sent.status !== "failed" || number + 1 > followers) return { request, sent };
  }
}

/** Ends the case of another payment, once. The amount is zero when the customer is owed nothing for it. */
export async function recordReturnedPayment(db: SubscriptionQueryExecutor, row: RenewalPaymentRow, { provider, reference, at }: OtherPayment, amountMinor: number): Promise<boolean> {
  return !!await addEvent(db, row, "returned", `returned:${row.operationId}:${reference}`, { provider, providerPaymentRef: reference, amountMinor, currency: row.currency }, at);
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
