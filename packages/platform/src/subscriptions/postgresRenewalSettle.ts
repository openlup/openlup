import { randomUUID } from "node:crypto";
import type { PaymentFailureClass } from "@openlup/core/payment";
import { nativeInstant } from "./nativeInstant.js";
import type { ProviderRenewalPaymentRecorderOptions } from "./postgresProviderRenewalPayment.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { attachRenewalPayment, closePaidRenewal, readRenewalPayment, recordReturnedPayment, renewalPaymentNames, reportSecondPayment, type RenewalPaymentRow } from "./renewalPaymentReference.js";

export interface ProviderRenewalSettleResult {
  /** Renewals that the provider was asked about in this call. */
  asked: number;
  /** Renewals that the provider's answer made paid, also after a recorded refusal. */
  paid: number;
  /** Renewals that the provider's answer made refused. Each has its case, its one message and its retry date. */
  refused: number;
  /** Second payments of a renewal that went back to the customer. */
  returned: number;
  /** Asked, and still without a final result. A later call asks again. */
  open: number;
  /** One renewal could not be read or written. The others are not affected, and a later call tries again. */
  failures: { operationId: string; error: unknown }[];
}
export interface ProviderRenewalSettle {
  /** Asks the provider about the renewal payments that are due for a question and records its answers. It starts no charge. */
  settlePayments(input?: {
    /** A held store: ask again every payment that was not asked since this time, record the answers and return no money. */
    heldAt?: string;
    /** At most this many renewals. The default is 100. */
    limit?: number;
    /** Begin no further renewal after this many milliseconds. The default is one minute. */
    budgetMs?: number;
    /** True for a renewal that this provider connection must not read, such as one of another store in the same database. */
    skip?(renewal: { operationId: string; subscriptionId: string; intentId: string }): Promise<boolean>;
  }): Promise<ProviderRenewalSettleResult>;
}

type Options = ProviderRenewalPaymentRecorderOptions;
type Read = Awaited<ReturnType<Options["paymentRail"]["adapter"]["readbackPort"]["readPayment"]>>;
/** `closed`: ended with nothing collected. `unclear`: the provider's record does not match this renewal. `unnamed`: this connection cannot read the payment at all. */
type State = "paid" | "processing" | "unfinished" | "refused" | "closed" | "unclear" | "unnamed" | "unreachable";
interface Payment { reference: string; state: State; named: boolean; names: string[]; read: Read | null; refusal?: PaymentFailureClass }
/** A payment that a signed event named for the renewal, and the refusal when its last event was one. */
interface SignedPayment { reference: string; refusal: PaymentFailureClass | null }
interface Attempt { id: string; own: boolean; status: string; reference: string | null; names: string[]; customerRef: string | null }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};
const text = (value: unknown) => typeof value === "string" && value !== "" ? value : null;
/** A process that still runs can send a payment or save it. Nothing is missing or unfinished before this time. */
const QUIET_MS = 10 * 60_000;
/** Without a complete list, a payment whose reference is lost can only be named by its own signed event. */
const UNCONFIRMED_MS = 72 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const collected = ["succeeded", "refunded", "partially_refunded", "disputed"];

/**
 * Ends the renewal payments that have no final result, beside the binding of the same input. A host runs it under the lease
 * of its renewal job, before the retries. The provider's own answers decide everything: paid, refused, still under way, or
 * never received. Only a refusal lets the ordinary retry charge again.
 */
export function createPostgresProviderRenewalSettle(input: Options): ProviderRenewalSettle {
  const { executor: db, paymentRail: payments } = input, { adapter, provider } = payments;
  const at = () => nativeInstant(input.now());

  /** The saved payments of one renewal. A charge is saved before it is sent. */
  async function readAttempts(row: RenewalPaymentRow): Promise<{ complete: boolean; attempts: Attempt[] }> {
    const found = record((await db.query(`SELECT history->'historyComplete' AS complete,
        coalesce((SELECT jsonb_agg(public.payment_provider_attempt_read($2::uuid,(saved->>'id')::uuid)) FROM jsonb_array_elements(history->'attempts') saved),'[]') AS attempts,
        (SELECT coalesce((SELECT sent.input->>'idempotencyKey' FROM public.subscription_retry_receipts sent JOIN public.subscription_retry_obligations retry
            ON retry.id=sent.obligation_id AND retry.attempt_sequence=sent.attempt_sequence
          WHERE retry.renewal_operation_id=op.id AND sent.kind='prepare'),op.identity_key||':initial') FROM public.subscription_renewal_operations op WHERE op.id=$3::uuid) AS own
      FROM (SELECT public.commerce_checkout_payment_guidance_snapshot($1::uuid,$2::uuid,NULL::uuid) AS history) snapshot`,
    [row.orderId, row.intentId, row.operationId])).rows[0]);
    return { complete: found.complete === true, attempts: (Array.isArray(found.attempts) ? found.attempts : []).map(record).map(saved => {
      const attempt = record(saved.paymentAttempt), reply = record(saved.responsePayload);
      return { id: String(attempt.id), own: attempt.idempotencyKey === found.own, status: String(attempt.status),
        // A decline in the provider's reply is kept without the attempt's own reference.
        reference: text(attempt.providerAttemptId) ?? (reply.providerDeclined === true ? text(reply.providerAttemptId) : null),
        names: renewalPaymentNames(saved), customerRef: text(record(saved.requestPayload).customerRef) };
    }) };
  }

  /** Every payment that the provider holds for this renewal. `complete`: the provider has no other one. */
  async function find(row: RenewalPaymentRow, saved: { complete: boolean; attempts: Attempt[] }, events: SignedPayment[]) {
    const { attempts } = saved, references = new Set(attempts.flatMap(attempt => attempt.reference ?? []));
    if (row.operationRef && !attempts.some(attempt => attempt.id === row.operationRef)) references.add(row.operationRef);
    const reviewed = (await db.query(`SELECT payload->>'providerPaymentRef' AS reference FROM public.subscription_events
      WHERE subscription_id=$1::uuid AND event_type='subscription.renewal_payment_review' AND payload->>'renewalOperationId'=$2 AND payload->>'providerPaymentRef' IS NOT NULL`,
    [row.subscriptionId, row.operationId])).rows.map(event => String(event.reference));
    for (const reference of reviewed) references.add(reference);
    let complete = saved.complete && attempts.length > 0 && attempts.every(attempt => attempt.customerRef);
    const customers = new Set(attempts.flatMap(attempt => attempt.customerRef ?? []));
    if (adapter.readbackPort.findPayments) for (const customerRef of customers) {
      const listed = await adapter.readbackPort.findPayments({ intentRef: row.intentId, customerRef });
      for (const reference of listed.providerPaymentRefs) references.add(reference);
      complete &&= listed.complete;
    } else {
      complete = false;
      for (const { reference } of events) if (!attempts.some(attempt => attempt.names.includes(reference))) references.add(reference);
      if (attempts.some(attempt => !attempt.reference)) for (const reference of await input.search({ localIntentId: row.intentId, limit: 2 })) references.add(reference);
    }
    return { complete, references, reviewed };
  }

  async function ask(row: RenewalPaymentRow, attempts: Attempt[], events: SignedPayment[], reference: string): Promise<Payment> {
    const attempt = attempts.find(({ names }) => names.includes(reference)), signed = events.find(event => event.reference === reference);
    const answer = (state: State, read: Read | null = null, named = false): Payment => ({ reference, state, named, read,
      names: [...new Set([reference, ...attempt?.names ?? [], ...read && "observedMoney" in read && read.eventPaymentRef ? [read.eventPaymentRef] : []])] });
    const read = await adapter.readbackPort.readPayment({ identity: { provider, intentRef: row.intentId, attemptRef: attempt?.id ?? row.attemptId ?? row.intentId,
      providerPaymentRef: reference }, expectedMoney: { amountMinor: row.amountMinor, currency: row.currency }, purpose: "recovery", includeDiagnostic: true }).catch(() => null);
    if (!read || !("observedMoney" in read)) {
      // A connection that can neither list nor read this payment has only the signed event, which names the renewal too.
      if (signed && !attempt && !adapter.readbackPort.findPayments) return { ...answer(signed.refusal ? "refused" : "unnamed", read), ...(signed.refusal ? { refusal: signed.refusal } : {}) };
      return answer(read?.kind === "absent" ? "closed" : read?.kind === "unsupported" ? "unnamed" : read?.diagnostic ? "unclear" : "unreachable", read);
    }
    // Two renewals can have the same price. The provider must name this renewal in its record or in a signed event, or the store saved this reference itself.
    const named = read.intentRef ? read.intentRef === row.intentId : signed !== undefined, account = row.accountRef ?? adapter.accountScope?.accountRef;
    if ((read.intentRef ? !named : !signed && attempt?.reference !== reference) || (read.providerAccountRef ? read.providerAccountRef !== account : row.accountRef && read.kind === "succeeded")
      || read.observedMoney.currency !== row.currency || read.observedMoney.amountMinor !== row.amountMinor) return answer("unclear", read, named);
    if (read.kind === "succeeded") return answer(read.capturedAmountBasis === "provider_capture_v1" && read.providerOccurredAt ? "paid" : "unclear", read, named);
    return { ...answer(read.kind === "pending" ? "processing" : read.unfinished ? "unfinished" : read.refusal ? "refused" : "closed", read, named),
      ...(read.refusal ? { refusal: read.refusal.code } : {}) };
  }

  /** Runs on one transaction, only when the renewal is still as it was before the provider was asked. */
  const unchanged = (row: RenewalPaymentRow, work: (tx: SubscriptionQueryExecutor) => Promise<void>) => input.withTransaction(async tx => {
    await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [row.intentId]);
    if (JSON.stringify(await readRenewalPayment(tx, { operationId: row.operationId })) !== JSON.stringify(row)) return false;
    await work(tx);
    return true;
  });
  const attach = (tx: SubscriptionQueryExecutor, row: RenewalPaymentRow, reference: string | null) => attachRenewalPayment(tx, row, { provider, reference,
    account: adapter.accountScope, at: at(), acknowledge: ack => input.settlement(tx).acknowledgeExternalAttempt(ack) });
  /** Applies one final result with the payment owner. For a refusal it also opens the case and queues the one message. */
  async function apply(tx: SubscriptionQueryExecutor, row: RenewalPaymentRow, attempt: string, reference: string,
    result: { resultStatus: "succeeded" | "failed"; providerStatus: string; occurredAt: string; failureReason: string | null; failureClass?: PaymentFailureClass; payload: Record<string, unknown> }) {
    const { failureClass, payload, ...facts } = result, now = (await readRenewalPayment(tx, { operationId: row.operationId }))!;
    await input.reconciliationFor(tx).applyTerminalResult({ ...facts, idempotencyKey: `renewal-settle:${attempt}:${reference}:${result.resultStatus}`,
      expectedOrderId: row.orderId, expectedPaymentIntentId: row.intentId, expectedPaymentAttemptId: attempt, expectedPaymentId: now.paymentId!,
      provider, providerPaymentId: reference, localStatus: now.attemptStatus!, checkedAt: at(),
      ...(failureClass ? { failureClassification: { failureClass, decidedBy: "reconciliation" } } : {}), payload: { ...payload, source: "renewal_payment_settle" } });
    return (await readRenewalPayment(tx, { operationId: row.operationId }))!;
  }
  const unsettled = new Error("subscription_renewal_payment_not_applied");

  const book = (row: RenewalPaymentRow, { reference, read }: Payment) => unchanged(row, async tx => {
    if (!read || !("observedMoney" in read)) throw unsettled;
    const occurredAt = nativeInstant(read.providerOccurredAt!);
    await apply(tx, row, await attach(tx, row, reference), reference, { resultStatus: "succeeded", providerStatus: "succeeded", occurredAt, failureReason: null,
      payload: { observedMoney: read.observedMoney, providerOccurredAt: occurredAt, capturedAmountBasis: "provider_capture_v1",
        ...(read.providerAccountRef ? { providerAccountRef: read.providerAccountRef } : {}) } });
    await closePaidRenewal(tx, row.intentId, reference, outcome => input.settlement(tx).recordTerminalOutcome(outcome));
    const stored = await readRenewalPayment(tx, { operationId: row.operationId });
    if (stored?.intentStatus !== "settled" || (stored.state !== "succeeded" && stored.retry !== "recovered")) throw unsettled;
  });

  const refuse = (row: RenewalPaymentRow, reference: string | null, providerStatus: string, failureReason: string, failureClass: PaymentFailureClass) => unchanged(row, async tx => {
    const attempt = await attach(tx, row, reference);
    const stored = await apply(tx, row, attempt, reference ?? attempt, { resultStatus: "failed", providerStatus, occurredAt: at(), failureReason, failureClass,
      payload: { providerPaymentRef: reference } });
    if (stored.retry !== "waiting") throw unsettled;
  });

  const endReturn = (row: RenewalPaymentRow, reference: string, amountMinor: number, booked = false) => recordReturnedPayment(db, {
    subscriptionId: row.subscriptionId, operationId: row.operationId, provider, reference, amountMinor, currency: row.currency, at: at(), booked });
  /** Sends collected money back that this renewal does not need, once per payment, and only with the provider's own proof. */
  async function giveBack(row: RenewalPaymentRow, payment: Payment, held: boolean, age: number): Promise<boolean> {
    const { reference } = payment;
    const reported = { subscriptionId: row.subscriptionId, operationId: row.operationId, provider, reference, at: at() };
    if (!await unchanged(row, tx => reportSecondPayment(tx, reported))) return false;
    if (held || !payment.named || !adapter.createRefund || !adapter.findRefund) return false;
    let refund = { providerPaymentRef: reference, providerIdempotencyKey: `renewal-payment-return:${row.operationId}:${reference}` };
    // The provider can forget a key, and a run can end after the refund. So its own list of refunds is read before each call.
    let sent = await adapter.findRefund(refund);
    // A refund that ended as failed sent no money. A new one follows under its own number, at most one a day for 30 days.
    for (let again = 1; again <= Math.min(30, age / DAY_MS) && sent.kind === "found" && sent.status === "failed"; again++) {
      refund = { ...refund, providerIdempotencyKey: `renewal-payment-return:${row.operationId}:${reference}:${again}` };
      sent = await adapter.findRefund(refund);
    }
    // A refund that the provider refuses or still works on ends nothing. Its signed event or the next answer does.
    const answer = sent.kind === "absent" ? await adapter.createRefund({ ...refund, money: { amountMinor: row.amountMinor, currency: row.currency }, reason: "duplicate" }) : sent;
    return "status" in answer && answer.status === "succeeded" && endReturn(row, reference, row.amountMinor);
  }

  async function settle(operationId: string, since: number, events: SignedPayment[], held: boolean, count: ProviderRenewalSettleResult): Promise<void> {
    let row = await readRenewalPayment(db, { operationId });
    if (!row) return;
    const open = () => row!.payable && row!.intentStatus !== "settled" && (row!.retry === "prepared" || (row!.state === "attempt_prepared" && !row!.retry));
    const age = Date.parse(input.now()) - since;
    let saved = await readAttempts(row);
    if (open() && !saved.attempts.some(attempt => attempt.own)) {
      // A process that still runs saves its payment before it sends it.
      if (age < QUIET_MS) return;
      await unchanged(row, async tx => {
        const { rows: [renewal] } = await tx.query(`SELECT op.identity_key,op.subscription_id,o.subscription_cycle_id,op.cycle_snapshot->>'scheduledAt' AS at
          FROM public.subscription_renewal_operations op JOIN public.commerce_orders o ON o.id=$2::uuid WHERE op.id=$1::uuid`, [operationId, row!.orderId]);
        await payments.controlFor(tx).createIntent({ idempotencyKey: `${String(renewal!.identity_key)}:provider-intent`, targetKind: "subscription_cycle",
          orderId: row!.orderId, subscriptionId: String(renewal!.subscription_id), subscriptionCycleId: String(renewal!.subscription_cycle_id),
          amountMinor: row!.amountMinor, currency: row!.currency, metadata: {}, channelKey: input.channelKey, at: String(renewal!.at) });
        await tx.query("SELECT public.subscription_renewal_payment_attach($1::uuid,$2)", [operationId, provider]);
      });
      row = (await readRenewalPayment(db, { operationId }))!;
      saved = await readAttempts(row);
    }
    count.asked++;
    const { attempts } = saved, own = attempts.find(attempt => attempt.own);
    const found = await find(row, saved, events).catch(() => null);
    const answers: Payment[] = [];
    for (const reference of found?.references ?? []) answers.push(await ask(row, attempts, events, reference));
    const paid = answers.filter(answer => answer.state === "paid");
    /** The question is recorded, so that the pause before the next one grows. */
    const asked = async (providerStatus: string) => {
      if (open()) count.open++;
      if (row!.attemptId) await input.reconciliationFor(db).recordEvidence({ idempotencyKey: `renewal-settle:${operationId}:${randomUUID()}`, provider, providerPaymentId: null,
        paymentIntentId: row!.intentId, paymentAttemptId: row!.attemptId, localStatus: row!.attemptStatus!, providerStatus, correctionStatus: "observed", checkedAt: at(),
        payload: { source: "renewal_payment_settle", payments: answers.map(({ reference, state }) => ({ reference, state })) } });
    };
    const unreachable = !found || answers.some(answer => answer.state === "unreachable");
    const giveBackOthers = async (booked: string[]) => {
      // The same bank payment can have two names. It is a second one only when no name is shared.
      for (const payment of paid) if (!payment.names.some(name => booked.includes(name)) && await giveBack(row!, payment, held, age)) count.returned++;
    };

    if (row.intentStatus === "settled" || !row.payable) {
      const booked = attempts.filter(attempt => collected.includes(attempt.status)).flatMap(attempt => attempt.names);
      const proved = answers.find(answer => answer.state === "paid" && answer.names.some(name => booked.includes(name)));
      await asked(unreachable ? "unreachable" : "closed");
      // A second payment goes back only beside a first one that the provider proves too. A renewal that ended unpaid needs none.
      if (row.intentStatus === "settled" ? proved : !booked.length) await giveBackOthers(proved?.names ?? []);
      // A reported payment is no second one when it is the booked one, when it ended with nothing collected, or when its money already went back.
      for (const { reference, state, names, read } of answers) if (!held && found?.reviewed.includes(reference)) {
        const same = proved?.names.some(name => names.includes(name)) === true;
        if (same || state === "closed" || state === "refused" || (!adapter.createRefund && read && "diagnostic" in read && read.diagnostic === "capture_review")) await endReturn(row, reference, 0, same);
      }
      return;
    }
    if (paid.length) {
      const first = paid.find(answer => own && answer.names.some(name => own.names.includes(name))) ?? paid[0]!;
      if (!await book(row, first)) return;
      count.paid++;
      row = (await readRenewalPayment(db, { operationId }))!;
      await giveBackOthers(first.names);
      return;
    }
    if (unreachable) return asked("unreachable");
    const waiting = answers.find(answer => answer.state === "processing" || answer.state === "unclear");
    if (waiting || !open()) return asked(waiting?.state ?? "refused");

    // Nothing was collected and nothing is under way. The answer about this charge's own payment ends it.
    const unassigned = answers.filter(answer => !attempts.some(attempt => attempt.reference === answer.reference));
    const payment = answers.find(answer => own?.reference === answer.reference) ?? (own?.reference ? undefined : unassigned[0]);
    let result: Parameters<typeof refuse> | null = null;
    if (payment?.state === "refused" || payment?.state === "closed") {
      result = [row, payment.reference, "failed", payment.state === "refused" ? "provider_failed" : "provider_payment_closed", payment.refusal ?? "indeterminate"];
    } else if (payment?.state === "unfinished") {
      if (age >= QUIET_MS) result = [row, payment.reference, "unfinished", "off_session_sca_required", "sca_required"];
    } else if (found.complete && !payment) {
      if (age >= QUIET_MS) result = [row, null, "not_found", "provider_never_received", "soft_retryable"];
    } else if (age >= UNCONFIRMED_MS) result = [row, null, "not_found", "provider_payment_unconfirmed", "indeterminate"];
    if (!result) return asked(payment?.state ?? "not_found");
    if (await refuse(...result)) count.refused++;
  }

  return { async settlePayments(options = {}) {
    const count: ProviderRenewalSettleResult = { asked: 0, paid: 0, refused: 0, returned: 0, open: 0, failures: [] };
    const until = performance.now() + (options.budgetMs ?? 60_000);
    const due = (await db.query("SELECT operation_id,subscription_id,intent_id,since::text AS since,events FROM public.subscription_renewal_payments_due($1::timestamptz,$2,$3::integer,$4::timestamptz)",
      [input.now(), input.channelKey, options.limit ?? 100, options.heldAt ?? null])).rows;
    for (const renewal of due) {
      if (performance.now() > until) break;
      const operationId = String(renewal.operation_id);
      try {
        if (await options.skip?.({ operationId, subscriptionId: String(renewal.subscription_id), intentId: String(renewal.intent_id) })) continue;
        await settle(operationId, Date.parse(String(renewal.since)), renewal.events as SignedPayment[], options.heldAt !== undefined, count);
      } catch (error) {
        count.failures.push({ operationId, error });
      }
    }
    return count;
  } };
}
