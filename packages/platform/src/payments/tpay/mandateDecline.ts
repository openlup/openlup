import { uniqueAttemptInstant } from "./wallClockTime.js";
import { REPORTING_TIME_ZONE } from "./tpayPaymentReconciliationProvider.js";
import type { TpayHttpClient, TpayTransactionReadback } from "./tpayHttpClient.js";
import { readTransactionAmountEvidence } from "./tpayTransactionPayload.js";
import { DECLINE_CODE_READING_TABLE, KNOWN_UNREADABLE_DECLINE_CODES } from "./declineFailureHints.js";

interface Binding {
  readonly paymentAttemptId: string;
  readonly transactionId: string;
  readonly amountMinor: number;
  readonly currency: string;
}

/** Durable merchant-scoped authority. Bind one transaction to one immutable attempt.
 * Never grant on missing dispatch evidence, conflicting settlement or payer activity. */
export interface TpayCancelReceipts {
  read(binding: Binding, signal: AbortSignal): Promise<{
    flow: string;
    payerPresent: boolean;
    subscriptionCycleId: string;
    state: "unclaimed" | "claimed" | "confirmed";
  } | null>;
  /** Atomically recheck unattended renewal authority and insert a unique claim.
   * Never expire a claim after a timeout or unknown dispatch outcome. */
  claim(binding: Binding, signal: AbortSignal): Promise<boolean>;
  /** Return true only after committing the provider acknowledgement. */
  confirm(binding: Binding, signal: AbortSignal): Promise<boolean>;
}

function unpaid(row: TpayTransactionReadback, binding: Binding): boolean {
  const { configured, paid } = readTransactionAmountEvidence(row, row.payments);
  return row.transactionId === binding.transactionId && (row.id === undefined || row.id === binding.transactionId)
    && [row.tr_status, row.transactionStatus, row.state].every(status => status === undefined || status === row.status)
    && row.currency === binding.currency && (row.tr_currency === undefined || row.tr_currency === binding.currency)
    && configured.length > 0 && configured.every(field => "amountMinor" in field && field.amountMinor === binding.amountMinor)
    && paid.length > 0 && paid.every(field => "amountMinor" in field && field.amountMinor === 0);
}

function declined(row: TpayTransactionReadback): boolean {
  const attempts = row.payments.attempts;
  if (!Array.isArray(attempts)) return false;
  const last = attempts.at(-1);
  if (attempts.length > 1 || last?.date !== undefined) {
    const times = attempts.map(item => {
      if (typeof item?.date !== "string") return null;
      const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}:\d{2})$/u.exec(item.date);
      if (!match || match[3] === "0000") return null;
      return uniqueAttemptInstant(`${match[3]}-${match[2]}-${match[1]}T${match[4]}:00`, REPORTING_TIME_ZONE);
    });
    const latest = times.at(-1);
    if (latest == null || !times.slice(0, -1).every(time => time !== null && time < latest)) return false;
  }
  const code = last?.paymentErrorCode;
  return row.status === "pending" && typeof code === "string"
    && (KNOWN_UNREADABLE_DECLINE_CODES.includes(code) || Object.hasOwn(DECLINE_CODE_READING_TABLE, code));
}

const review = { status: "review" } as const;
type Outcome = typeof review | { status: "failed"; captureZeroConfirmed: true };

/** Explicit unattended reconciliation only. Never called by checkout or normal readbacks.
 * A confirmed receipt permits another GET, never another cancellation or charge. */
export async function reconcileTpayMandateDecline(input: Binding & {
  readonly budgetMs: number;
  readonly receipts: TpayCancelReceipts;
  readonly client: Pick<TpayHttpClient, "getTransaction" | "cancelTransaction">;
}): Promise<Outcome> {
  const { paymentAttemptId, transactionId, amountMinor, currency, budgetMs, receipts, client } = input;
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > 2_147_483_647
    || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || !/^[A-Z]{3}$/.test(currency)
    || !paymentAttemptId.trim() || !/^[a-zA-Z0-9_-]+$/.test(transactionId) || /^TR-/i.test(transactionId)) return review;
  const binding = Object.freeze({ paymentAttemptId, transactionId, amountMinor, currency });
  const controller = new AbortController();
  const { signal } = controller;
  const end = performance.now() + budgetMs;
  const expired = () => signal.aborted || performance.now() >= end;

  async function run(): Promise<Outcome> {
    const authority = await receipts.read(binding, signal);
    if (expired() || authority?.flow !== "recurring_charge" || authority.payerPresent !== false
      || !authority.subscriptionCycleId.trim()) return review;
    if (authority.state !== "confirmed") {
      if (authority.state !== "unclaimed" || !client.cancelTransaction) return review;
      const before = await client.getTransaction(transactionId);
      if (expired() || !unpaid(before, binding) || !declined(before) || expired()) return review;
      if (await receipts.claim(binding, signal) !== true || expired()) return review;
      await client.cancelTransaction(transactionId, signal);
      if (expired() || await receipts.confirm(binding, signal) !== true || expired()) return review;
    }
    const after = await client.getTransaction(transactionId);
    if (expired() || !unpaid(after, binding) || !["canceled", "cancelled", "expired", "failed", "rejected"].includes(after.status)) {
      return review;
    }
    return expired() ? review : { status: "failed", captureZeroConfirmed: true };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run(), new Promise<typeof review>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(review); }, budgetMs);
    })]);
  } catch {
    return review;
  } finally {
    clearTimeout(timer);
  }
}
