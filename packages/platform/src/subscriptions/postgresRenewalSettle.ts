import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type { PaymentFailureClass } from "@openlup/core/payment";
import { nativeInstant } from "./nativeInstant.js";
import { renewalRefusal } from "./renewalRefusal.js";
import type { ProviderRenewalPaymentRecorderOptions } from "./postgresProviderRenewalPayment.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { renewalSaleScope, askRenewalPayment, attachRenewalPayment, closePaidRenewal, describesRenewal, identifyRenewalPayment, readPaymentReturn, readRenewalPayment, recordReturnedPayment, reportSecondPayment, type RenewalPaymentAnswer, type RenewalPaymentRow } from "./renewalPaymentReference.js";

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
    /** At most this many renewals. The default is 100. A skipped or failed one takes no place from the others. */
    limit?: number;
    /** Begin no further renewal after this many milliseconds. The default is one minute. */
    budgetMs?: number;
    /** True for a renewal that this provider connection must not read, such as one of another store in the same database. */
    skip?(renewal: { operationId: string; subscriptionId: string; intentId: string }): Promise<boolean>;
  }): Promise<ProviderRenewalSettleResult>;
}

/** `closed`: ended with nothing collected. `unclear`: the provider's record does not match this renewal. `unnamed`: this connection cannot read the payment at all. */
type State = "paid" | "processing" | "unfinished" | "refused" | "closed" | "unclear" | "unnamed" | "unreachable";
interface Payment { reference: string; state: State; named: boolean; names: string[]; read: RenewalPaymentAnswer | null; refusal?: ReturnType<typeof renewalRefusal> }
/** A payment that a signed event named for the renewal, and the refusal when its last event was one. */
interface SignedPayment { reference: string; refusal: unknown }

/** A process that still runs can send a payment or save it. Nothing is missing or unfinished before this time. */
const QUIET_MS = 10 * 60_000;
/** Without a complete list, a payment whose reference is lost can only be named by its own signed event. After this time the customer
 * decides. A renewal with tax on top has no confirmation, and its one message says that nothing was charged. So it stays open. */
const UNCONFIRMED_MS = 72 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/**
 * Ends the renewal payments that have no final result, beside the binding of the same input. A host runs it under the lease
 * of its renewal job, before the retries. The provider's own answers decide everything: paid, refused, still under way, or
 * never received. Only a refusal lets the ordinary retry charge again.
 */
export function createPostgresProviderRenewalSettle(input: ProviderRenewalPaymentRecorderOptions): ProviderRenewalSettle {
  const { executor: db, paymentRail: payments } = input, { adapter, provider } = payments;
  const at = () => nativeInstant(input.now());

  /** Every payment that the provider holds for this renewal. `complete`: the provider has no other one. */
  async function find(row: RenewalPaymentRow, events: SignedPayment[], enrolled: boolean) {
    const { attempts } = row, references = new Set(attempts.flatMap(attempt => attempt.reference ?? []));
    if (row.operationRef && !attempts.some(attempt => attempt.id === row.operationRef)) references.add(row.operationRef);
    const reviewed = (await db.query(`SELECT DISTINCT payload->>'providerPaymentRef' AS reference FROM public.subscription_events
      WHERE subscription_id=$1::uuid AND event_type='subscription.renewal_payment_review' AND payload->>'renewalOperationId'=$2 AND payload->>'providerPaymentRef' IS NOT NULL`,
    [row.subscriptionId, row.operationId])).rows.map(event => String(event.reference));
    // The list of another account proves nothing about this renewal.
    let complete = row.complete && attempts.length > 0 && attempts.every(attempt => attempt.customerRef)
      && (!row.accountRef || row.accountRef === adapter.accountScope?.accountRef);
    const customers = new Set(attempts.flatMap(attempt => attempt.customerRef ?? []));
    if (adapter.readbackPort.findPayments) for (const customerRef of customers) {
      const listed = await adapter.readbackPort.findPayments({ intentRef: row.intentId, customerRef });
      // Compare the actual listing before union with local names or
      // deduplication can hide a missing or repeated payment.
      if (enrolled) {
        const ids = listed.providerPaymentRefs;
        complete &&= customers.size === 1 && ids.length === attempts.length
          && new Set(ids).size === attempts.length
          && attempts.every(a => !!a.reference && ids.includes(a.reference));
      }
      for (const reference of listed.providerPaymentRefs) references.add(reference);
      complete &&= listed.complete;
    } else {
      complete = false;
      for (const { reference } of events) if (!attempts.some(attempt => attempt.names.includes(reference))) references.add(reference);
      if (attempts.some(attempt => !attempt.reference)) for (const reference of await input.search({ localIntentId: row.intentId, limit: 2 })) references.add(reference);
    }
    for (const reference of reviewed) references.add(reference);
    return { complete, references, reviewed };
  }

  async function ask(row: RenewalPaymentRow, events: SignedPayment[], reference: string): Promise<Payment> {
    const attempt = row.attempts.find(({ names }) => names.includes(reference)), signed = events.find(event => event.reference === reference);
    const read = await askRenewalPayment(payments, row, reference, attempt?.id ?? row.attemptId);
    const answer = (state: State, named = false): Payment => ({ reference, state, named, read, names: [...new Set([reference, ...attempt?.names ?? []])] });
    if (!read || !("observedMoney" in read)) {
      // A connection that can neither list nor read this payment has only the signed event, which names the renewal too.
      if (signed && !attempt && !read?.diagnostic && !adapter.readbackPort.findPayments) return { ...answer(signed.refusal ? "refused" : "unnamed"), refusal: renewalRefusal(signed.refusal) };
      return answer(read?.kind === "absent" ? "closed" : read?.kind === "unsupported" ? "unnamed" : read?.diagnostic ? "unclear" : "unreachable", signed !== undefined);
    }
    const named = read.intentRef ? read.intentRef === row.intentId : signed !== undefined;
    if (!describesRenewal(payments, row, read, named || attempt?.reference === reference)) return answer("unclear", named);
    return { ...answer(read.kind === "succeeded" ? "paid" : read.kind === "pending" ? "processing" : read.unfinished ? "unfinished" : read.refusal ? "refused" : "closed", named),
      refusal: renewalRefusal(read.refusal) };
  }

  /** Runs on one transaction, only when the renewal is still as it was before the provider was asked. */
  const unchanged = (row: RenewalPaymentRow, work: (tx: SubscriptionQueryExecutor) => Promise<void>, observed?: Payment[]) => input.withTransaction(async tx => {
    await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [row.intentId]);
    if (JSON.stringify(await readRenewalPayment(tx, { operationId: row.operationId })) !== JSON.stringify(row)) {
      // The reply belongs to the attempt we asked about. Keep its warning
      // under the lock without applying a result to the next attempt.
      if (observed) await recordQuestion(row, "unclear", observed, false, tx);
      return false;
    }
    await work(tx);
    return true;
  });
  const attach = (tx: SubscriptionQueryExecutor, row: RenewalPaymentRow, reference: string | null) => attachRenewalPayment(tx, row, { provider, reference,
    account: adapter.accountScope, at: at(), acknowledge: ack => input.settlement(tx).acknowledgeExternalAttempt(ack) });
  /** Applies one final result with the payment owner. For a refusal it also opens the case and queues the one message. A renewal with
   * tax on top gets no case: like the direct answer and the signed event, its refusal goes past that part. */
  async function apply(tx: SubscriptionQueryExecutor, row: RenewalPaymentRow, attempt: string, reference: string,
    result: { resultStatus: "succeeded" | "failed"; providerStatus: string; occurredAt: string; failureReason: string | null; failureClass?: PaymentFailureClass; payload: Record<string, unknown> }) {
    const { failureClass, payload, ...facts } = result, now = (await readRenewalPayment(tx, { operationId: row.operationId }))!;
    const idempotencyKey = `renewal-settle:${attempt}:${reference}:${result.resultStatus}`;
    if (row.netFixed && failureClass) await payments.controlFor(tx).applyPaymentResult({ idempotencyKey, paymentIntentId: row.intentId, paymentEventId: null,
      resultStatus: "failed", occurredAt: result.occurredAt, failureReason: result.failureReason, failureClass, failureClassDecidedBy: "reconciliation" });
    else await input.reconciliationFor(tx).applyTerminalResult({ ...facts, idempotencyKey,
      expectedOrderId: row.orderId, expectedPaymentIntentId: row.intentId, expectedPaymentAttemptId: attempt, expectedPaymentId: now.paymentId!,
      provider, providerPaymentId: reference, localStatus: now.attemptStatus!, checkedAt: at(),
      ...(failureClass ? { failureClassification: { failureClass, decidedBy: "reconciliation" } } : {}), payload: { ...payload, source: "renewal_payment_settle" } });
    return (await readRenewalPayment(tx, { operationId: row.operationId }))!;
  }
  const unsettled = new Error("subscription_renewal_payment_not_applied");
  const recordQuestion = async (row: RenewalPaymentRow, providerStatus: string, answers: Payment[] = [], complete?: boolean, executor = db) => {
    if (row.attemptId) await input.reconciliationFor(executor).recordEvidence({ idempotencyKey: `renewal-settle:${row.operationId}:${randomUUID()}`, provider, providerPaymentId: null,
      paymentIntentId: row.intentId, paymentAttemptId: row.attemptId, localStatus: row.attemptStatus!, providerStatus, correctionStatus: "observed", checkedAt: at(),
      payload: { source: "renewal_payment_settle", ...(complete === undefined ? {} : { complete }),
        payments: answers.map(({ reference, state, refusal }) => ({ reference, state,
          ...(complete !== undefined && state === "refused" ? { failureClass: refusal?.code ?? "indeterminate" } : {}) })) } });
  };

  const book = (row: RenewalPaymentRow, { reference, read }: Payment, observed?: Payment[]) => unchanged(row, async tx => {
    if (!read || !("observedMoney" in read)) throw unsettled;
    const occurredAt = nativeInstant(read.providerOccurredAt!);
    await apply(tx, row, await attach(tx, row, reference), reference, { resultStatus: "succeeded", providerStatus: "succeeded", occurredAt, failureReason: null,
      payload: { observedMoney: read.observedMoney, providerOccurredAt: occurredAt, capturedAmountBasis: "provider_capture_v1",
        ...(read.providerAccountRef ? { providerAccountRef: read.providerAccountRef } : {}) } });
    await closePaidRenewal(tx, row.intentId, reference, outcome => input.settlement(tx).recordTerminalOutcome(outcome));
    const stored = await readRenewalPayment(tx, { operationId: row.operationId });
    if (stored?.intentStatus !== "settled" || (stored.state !== "succeeded" && stored.retry !== "recovered")) throw unsettled;
  }, observed);

  const refuse = (row: RenewalPaymentRow, reference: string | null, providerStatus: string, failureReason: string, failureClass: PaymentFailureClass, refusal?: Payment["refusal"], observed?: Payment[]) => unchanged(row, async tx => {
    const attempt = await attach(tx, row, reference);
    const stored = await apply(tx, row, attempt, reference ?? attempt, { resultStatus: "failed", providerStatus, occurredAt: at(), failureReason, failureClass,
      payload: { providerPaymentRef: reference, ...(refusal ? { refusal } : {}) } });
    if (stored.retry !== "waiting") throw unsettled;
  }, observed);

  /** Sends the money of a proven second payment back, once. True when the customer has it. */
  async function giveBack(row: RenewalPaymentRow, { reference, named }: Payment, age: number): Promise<boolean> {
    if (!adapter.createRefund || !adapter.findRefund) return false;
    // The provider can forget a key, and a run can end after the refund. So its own list of refunds is read before each call.
    // After a failed refund at most one new one a day follows, for 30 days.
    const { request, sent } = await readPaymentReturn(adapter, row.operationId, reference, Math.min(30, age / DAY_MS));
    if (sent.kind === "absent" && !named) return false;
    const answer = sent.kind === "absent" ? await adapter.createRefund({ ...request, money: { amountMinor: row.amountMinor, currency: row.currency }, reason: "duplicate" }) : sent;
    // A refund that the provider still works on, or refuses for another reason than money that is back already, ends nothing.
    return "status" in answer ? answer.status === "succeeded" : "alreadyRefunded" in answer && answer.alreadyRefunded === true;
  }

  async function settle(operationId: string, since: number, events: SignedPayment[], returned: string[], held: boolean, count: ProviderRenewalSettleResult): Promise<void> {
    let row = await readRenewalPayment(db, { operationId });
    if (!row) return;
    const open = () => row!.payable && row!.intentStatus !== "settled" && (row!.retry === "prepared" || (row!.state === "attempt_prepared" && !row!.retry));
    const age = Date.parse(input.now()) - since;
    if (open() && !row.attempts.some(attempt => attempt.own)) {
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
    }
    count.asked++;
    const { attempts } = row, own = attempts.find(attempt => attempt.own);
    const sale = row.netFixed && await renewalSaleScope(db, row.intentId, payments);
    if (sale && (!sale.matches || row.accountRef !== sale.scope.accountRef || row.currency !== sale.scope.currency)) {
      if (open()) count.open++;
      return recordQuestion(row, "unclear");
    }
    const found = await find(row, events, !!sale).catch(() => null);
    const answers: Payment[] = [];
    for (const reference of found?.references ?? []) if (!answers.some(answer => answer.names.includes(reference))) answers.push(await ask(row, events, reference));
    const paid = answers.filter(answer => answer.state === "paid");
    /** The question is recorded, so that the pause before the next one grows. */
    const asked = async (providerStatus: string) => {
      if (open()) count.open++;
      await recordQuestion(row!, providerStatus, answers, sale ? found?.complete === true : undefined);
    };
    const unreachable = !found || answers.some(answer => answer.state === "unreachable");
    /** Every collected payment beside the booked one is kept as a second one or as not known, and a second one goes back. A kept one
     * ends when it is the booked one, when it collected nothing, or when its money went back. */
    const settleOthers = async () => {
      for (const payment of answers) {
        const { state, read, reference } = payment, kept = found?.reviewed.filter(name => payment.names.includes(name)) ?? [];
        // A signed event that all its money went back holds for a payment that the store does not send back, whatever the read says.
        const back = payment.names.some(name => returned.includes(name));
        if ((state === "unreachable" && !back) || (state !== "paid" && !kept.length)) continue;
        const which = await identifyRenewalPayment(payments, row!, payment.names);
        if (which === "second" || (which === "unknown" && state === "paid")) {
          if (!await unchanged(row!, tx => reportSecondPayment(tx, row!, { provider, reference, at: at() }, which === "second" ? payment.names : undefined))) continue;
          kept.push(reference);
        }
        // Money that moved after the payment has its own diagnostic. Not every connection gives it, and the signed event tells it then.
        const moved = read && "diagnostic" in read && read.diagnostic === "capture_review";
        // Where the connection can refund, a second payment ends only with the provider's answer about it or its refunds, however
        // the read came out. The provider signs its refund event also for a refund that can still fail.
        const storeReturns = which === "second" && Boolean(adapter.createRefund);
        const nothing = which === "booked" || state === "closed" || state === "refused", sends = !nothing && storeReturns && (state === "paid" || moved);
        if (!(nothing || (sends ? !held && await giveBack(row!, payment, age) : moved || (back && !storeReturns)))) continue;
        const ended = [];
        for (const name of new Set(kept)) ended.push(await recordReturnedPayment(db, row!, { provider, reference: name, at: at() }, sends ? row!.amountMinor : 0));
        if (sends && ended.includes(true)) count.returned++;
      }
    };

    if (row.intentStatus === "settled" || !row.payable) {
      await asked(unreachable ? "unreachable" : "closed");
      return settleOthers();
    }
    if (paid.length) {
      if (!await book(row, paid.find(answer => own && answer.names.some(name => own.names.includes(name))) ?? paid[0]!, sale ? answers : undefined)) return;
      count.paid++;
      row = (await readRenewalPayment(db, { operationId }))!;
      return settleOthers();
    }
    if (unreachable) return asked("unreachable");
    if (sale && (!found.complete || answers.length !== attempts.length || answers.some(answer => {
      const known = attempts.find(a => a.reference === answer.reference);
      const read = answer.read;
      if (!known || !read || !("observedMoney" in read) || read.kind !== "failed" || read.unfinished) return true;
      if ("identity" in read && !isDeepStrictEqual(read.identity, { provider, intentRef: row!.intentId,
        attemptRef: known.id, providerPaymentRef: answer.reference })) return true;
      // The SQL reader checks each refusal against its own receipt. A
      // reopened charge cannot erase uncertainty in an earlier payment.
      if (open() && !known.own && answer.state !== "closed") return true;
      return answer.state !== "closed" && (answer.state !== "refused" || !answer.refusal);
    }))) return asked("unclear");
    const waiting = answers.find(answer => answer.state === "processing" || answer.state === "unclear");
    if (waiting || !open()) return asked(waiting?.state ?? "refused");

    // Nothing was collected and nothing is under way. The answer about this charge's own payment ends it.
    const unassigned = answers.filter(answer => !attempts.some(attempt => attempt.reference === answer.reference));
    const payment = answers.find(answer => own?.reference === answer.reference) ?? (own?.reference ? undefined : unassigned[0]);
    let result: Parameters<typeof refuse> | null = null;
    if (payment?.state === "refused" || payment?.state === "closed") {
      result = [row, payment.reference, "failed", payment.state === "refused" ? "provider_failed" : "provider_payment_closed", payment.refusal?.code ?? "indeterminate", payment.refusal, sale ? answers : undefined];
    } else if (payment?.state === "unfinished") {
      if (age >= QUIET_MS) result = [row, payment.reference, "unfinished", "off_session_sca_required", "sca_required"];
    } else if (found.complete && !payment) {
      if (age >= QUIET_MS) result = [row, null, "not_found", "provider_never_received", "soft_retryable"];
    } else if (age >= UNCONFIRMED_MS) {
      if (row.netFixed) return asked("unconfirmed");
      result = [row, null, "not_found", "provider_payment_unconfirmed", "indeterminate"];
    }
    if (!result) return asked(payment?.state ?? "not_found");
    if (await refuse(...result)) count.refused++;
  }

  return { async settlePayments(options = {}) {
    const count: ProviderRenewalSettleResult = { asked: 0, paid: 0, refused: 0, returned: 0, open: 0, failures: [] };
    const until = performance.now() + (options.budgetMs ?? 60_000);
    const due = (await db.query("SELECT operation_id,subscription_id,intent_id,since::text AS since,events,returned FROM public.subscription_renewal_payments_due($1::timestamptz,$2,$3::integer,$4::timestamptz)",
      [input.now(), input.channelKey, 2147483647, options.heldAt ?? null])).rows;
    let left = options.limit ?? 100;
    for (const renewal of due) {
      if (left <= 0 || performance.now() > until) break;
      const operationId = String(renewal.operation_id);
      try {
        if (await options.skip?.({ operationId, subscriptionId: String(renewal.subscription_id), intentId: String(renewal.intent_id) })) continue;
        await settle(operationId, Date.parse(String(renewal.since)), renewal.events as SignedPayment[], renewal.returned as string[], options.heldAt !== undefined, count);
        left--;
      } catch (error) {
        count.failures.push({ operationId, error });
        // It counts as asked, so that it goes behind the others in the next run.
        await readRenewalPayment(db, { operationId }).then(row => row && recordQuestion(row, "not_recorded")).catch(() => undefined);
      }
    }
    return count;
  } };
}
