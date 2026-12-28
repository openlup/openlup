import type { PaymentReadbackIdentityMismatch } from "../contracts/reconciliation.js";
import { readTransactionAmountEvidence } from "./tpayTransactionPayload.js";
import type {
  ProviderReconciliationStatus,
} from "./donorContracts.js";
import type {
  PaymentProviderRecoveryProvider,
  ProviderRecoveryAction,
} from "./donorContracts.js";
import type { TpayHttpClient } from "./tpayHttpClient.js";
import { refusalCapture, tpayFailureEvidence } from "./tpayFailureEvidence.js";
import { failureEvidencePayload } from "./paymentFailureEvidence.js";
import { parseInstant, uniqueAttemptInstant, wallClockToUtc } from "./wallClockTime.js";
import { declineCodeReading, type DeclineCodeReading } from "./declineFailureHints.js";
import { attemptDeclineObservation, lastRefusalRow } from "./tpayDeclineEvidence.js";

export interface TpayPaymentReconciliationProviderOptions {
  /**
   * Require explicit zero received-funds proof (`paidAmount`, `amountPaid`, `tr_paid`,
   * `paidAmountMinor`, `tr_paid_minor`, `payments.amountPaid`, or `payments.paidAmount`
   * equal to `0`) before normalizing a failed readback as `"failed"`. When `true`,
   * failed readbacks omitting paid-amount fields are quarantined as `"unknown"` with
   * `failureReason: "provider_amount_mismatch"` for manual review. Defaults to `false`
   * to preserve existing 1.x behavior.
   */
  readonly requireExplicitZeroPaidOnFailure?: boolean;
}

export function createTpayPaymentReconciliationProvider(
  client: Pick<TpayHttpClient, "getTransaction">,
  options: TpayPaymentReconciliationProviderOptions = {},
): PaymentProviderRecoveryProvider {
  return {
    resolvePaymentReference(input) {
      // Tpay's API address is its transactionId. `title`/TR-* is merchant
      // display data, not a readback identifier.
      return input.providerSessionId;
    },
    resolveReadbackId(snapshot) {
      // Tpay's API transactionId is persisted in `providerSessionId`.
      // `providerAttemptId` holds the display title (`TR-*`), not an API readback ID.
      const sessionId = normalizeReadbackId(snapshot.providerSessionId);
      if (sessionId && !isTpayDisplayTitle(sessionId)) return sessionId;
      const paymentId = normalizeReadbackId(snapshot.providerPaymentId);
      if (paymentId && !isTpayDisplayTitle(paymentId)) return paymentId;
      return null;
    },
    async readRecoveryPayment(input) {
      const transaction = await client.getTransaction(input.providerPaymentId);
      const identityMatches = tpayIdentityMatches(transaction, input.providerPaymentId);
      const status = normalizeTpayTransaction(identityMatches ? transaction : {}, options);
      const configuredMoneyMatches = tpayConfiguredMoneyMatches(transaction, input.attempt);
      const manualReviewRequired = tpayMoneyMoved(transaction) || status.failureReason === "provider_amount_mismatch";
      let clientAction: ProviderRecoveryAction | null = null;
      if (identityMatches && !manualReviewRequired && status.status === "pending") {
        const url = validatedTpayPaymentUrl(transaction);
        clientAction = url ? { kind: "redirect", url } : null;
      }
      return { status, identityMatches, configuredMoneyMatches, manualReviewRequired, clientAction };
    },
    async readPayment(input) {
      const transaction = await client.getTransaction(input.providerPaymentId);
      if (!tpayIdentityMatches(transaction, input.providerPaymentId)) {
        throw Object.assign(new Error("tpay_readback_payment_identity_mismatch"), {
          code: "provider_payment_identity_mismatch",
        } satisfies PaymentReadbackIdentityMismatch);
      }
      return normalizeTpayTransaction(transaction, options);
    },
  };
}

const TPAY_DISPLAY_TITLE_PATTERN = /^TR-/iu;

function normalizeReadbackId(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isTpayDisplayTitle(value: string): boolean {
  return TPAY_DISPLAY_TITLE_PATTERN.test(value);
}

function tpayMoneyMoved(transaction: Record<string, unknown>): boolean {
  const status = readStatus(transaction).trim().toLowerCase();
  return status === "chargeback" || status === "refunded";
}

function tpayIdentityMatches(transaction: Record<string, unknown>, providerPaymentId: string): boolean {
  const actual = readOptionalString(transaction, "transactionId") ?? readOptionalString(transaction, "id");
  return actual === providerPaymentId;
}

function tpayConfiguredMoneyMatches(
  transaction: Record<string, unknown>,
  attempt: { amountMinor: number; currency: string },
): boolean {
  return readConfiguredAmountMinor(transaction) === attempt.amountMinor
    && readCurrency(transaction)?.toUpperCase() === attempt.currency.toUpperCase();
}

const TPAY_PAYMENT_HOSTS = new Set(["secure.tpay.com", "secure.sandbox.tpay.com"]);

function validatedTpayPaymentUrl(transaction: Record<string, unknown>): string | null {
  const raw = transaction.transactionPaymentUrl;
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:"
      && parsed.port === ""
      && parsed.username === ""
      && parsed.password === ""
      && TPAY_PAYMENT_HOSTS.has(parsed.hostname.toLowerCase())
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

export function normalizeTpayTransaction(
  transaction: Record<string, unknown>,
  options: TpayPaymentReconciliationProviderOptions = {},
): ProviderReconciliationStatus {
  const providerStatus = readStatus(transaction);
  const statusFromField = normalizeTpayStatus(providerStatus);
  // An attempt can fail while the transaction remains payable. Only a
  // terminal transaction can confirm a refusal for renewal recovery.
  const payments = record(transaction.payments);
  const evidence = statusFromField === "failed" || statusFromField === "succeeded"
    ? readTransactionAmountEvidence(transaction, payments) : null;
  const conflictingPayment = statusFromField === "failed" && (
    Boolean(evidence?.paid.some(field => "malformed" in field || field.amountMinor !== 0))
    || (options.requireExplicitZeroPaidOnFailure === true && (evidence?.paid.length ?? 0) === 0)
  );
  const status = conflictingPayment ? "unknown" : statusFromField;
  const refusal = status === "failed"
    ? lastRefusal(payments.attempts, "paymentErrorCode") ?? lastRefusal(payments.errors, "errorCode")
    : null;
  const amountEvidence = evidence && (status === "succeeded" || conflictingPayment) ? [...evidence.configured, ...evidence.paid] : [];
  const validPaid = status === "succeeded" && evidence ? evidence.paid.filter(field => "amountMinor" in field) : [];
  const firstPaid = validPaid[0]?.amountMinor ?? 0;
  const agreedPaid = firstPaid > 0 && validPaid.every(field => field.amountMinor === firstPaid) ? firstPaid : null;
  const amountMismatch = conflictingPayment || amountEvidence.some(field => "malformed" in field)
    || (validPaid.length > 0 && (agreedPaid === null
      || evidence?.configured.some(field => "amountMinor" in field && field.amountMinor !== agreedPaid)));
  const amountMinor = status === "succeeded" ? agreedPaid
    : statusFromField === "failed" ? readConfiguredAmountMinor(transaction) : readAmountMinor(transaction);
  const configuredAmountMinor = status === "succeeded" && amountMinor === null && !amountMismatch
    ? readConfiguredAmountMinor(transaction) : null;
  return {
    status,
    ...(configuredAmountMinor !== null ? { configuredAmountMinor } : {}),
    ...(status === "succeeded" && amountMinor !== null && !amountMismatch ? { capturedAmountBasis: "provider_capture_v1" as const } : {}),
    providerStatus,
    occurredAt: refusal?.occurredAt ?? readDate(transaction),
    failureReason: amountMismatch ? "provider_amount_mismatch" : refusal
      ? `tpay_decline_${refusal.code}`
      : status === "failed" ? `tpay_${providerStatus}` : null,
    amountMinor,
    currency: readCurrency(transaction),
    rawPayload: {
      ...sanitizedTpayTransaction(transaction, providerStatus, amountMinor, refusal, conflictingPayment),
      ...(amountMismatch ? { amountEvidence } : {}),
    },
  };
}

interface AttemptRefusal {
  code: string;
  occurredAt: string | null;
  reading: DeclineCodeReading;
}

/**
 * The last row carrying a refusal code, dated and read. The scan is shared with
 * the execution path, which needs the same "which code does this stand on"
 * answer the instant the provider refuses; only the date and the reading are
 * added. Undated rows yield no instant, so the caller uses the charge's own date.
 */
function lastRefusal(rows: unknown, codeKey: string): AttemptRefusal | null {
  const refusal = lastRefusalRow(rows, codeKey);
  if (!refusal) return null;
  return {
    code: refusal.code,
    occurredAt: parseAttemptDate(refusal.row.date),
    reading: declineCodeReading(refusal.code),
  };
}

/**
 * This rail labels no timestamp with a zone, on either carrier, and both are its
 * own local wall clock. Reading them as UTC moved every instant this adapter
 * produced one or two hours into the future: on 2026-08-15 a decline that landed
 * 14:46Z was recorded as 16:46Z, later than the cron run that wrote it. The zone
 * belongs to the rail, not to the merchant, so it is named here — beside the
 * carriers it explains — and passed to the generic conversion.
 */
const REPORTING_TIME_ZONE = "Europe/Warsaw";

/** Attempt timestamps arrive as `DD.MM.YYYY HH:mm`, which `Date.parse` misreads. */
function parseAttemptDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{2})\.(\d{2})\.(\d{4})[ T](\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return parseDate(value);
  const [, day, month, year, hour, minute] = match;
  return wallClockToUtc(`${year}-${month}-${day}T${hour}:${minute}:00`, REPORTING_TIME_ZONE);
}

/** A cancellation needs a single, unambiguous provider minute. */
export function uniqueAttemptDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}:\d{2})$/u.exec(value);
  if (!match || match[3] === "0000") return null;
  return uniqueAttemptInstant(`${match[3]}-${match[2]}-${match[1]}T${match[4]}:00`, REPORTING_TIME_ZONE);
}

function normalizeTpayStatus(status: string): ProviderReconciliationStatus["status"] {
  const normalized = status.trim().toLowerCase();
  if (["correct", "paid", "true", "success", "settled"].includes(normalized)) return "succeeded";
  if ([
    "failed",
    "failure",
    "error",
    "false",
    "declined",
    "rejected",
    "cancelled",
    "canceled",
    "expired",
  ].includes(normalized)) {
    return "failed";
  }
  if ([
    "new",
    "pending",
    "created",
    "processing",
    "in_progress",
    "authorized",
    "requires_action",
    "pending_confirmation",
  ].includes(normalized)) {
    return "pending";
  }
  return "unknown";
}

function readStatus(transaction: Record<string, unknown>): string {
  for (const key of ["status", "tr_status", "transactionStatus", "state"]) {
    const raw = transaction[key];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (typeof raw === "boolean") return raw ? "true" : "false";
  }
  return "unknown";
}

function readDate(transaction: Record<string, unknown>): string | null {
  const nestedDate = record(transaction.date);
  for (const key of ["realization", "creation"]) {
    const parsed = parseDate(nestedDate[key]);
    if (parsed) return parsed;
  }
  for (const key of ["date", "updatedAt", "updated_at", "createdAt", "created_at"]) {
    const parsed = parseDate(transaction[key]);
    if (parsed) return parsed;
  }
  return null;
}

/** The transaction carrier sends `YYYY-MM-DD HH:mm:ss` — zone-less, so read in the rail's zone. */
function parseDate(value: unknown): string | null {
  return parseInstant(value, REPORTING_TIME_ZONE);
}

function readAmountMinor(transaction: Record<string, unknown>): number | null {
  return readAmountMinorFrom(
    transaction,
    ["amountMinor", "paidAmountMinor", "tr_amount_minor", "tr_paid_minor"],
    ["paidAmount", "amount", "tr_paid", "tr_amount"],
  );
}

function readConfiguredAmountMinor(transaction: Record<string, unknown>): number | null {
  return readAmountMinorFrom(transaction, ["amountMinor", "tr_amount_minor"], ["amount", "tr_amount"]);
}

function readAmountMinorFrom(
  transaction: Record<string, unknown>,
  minorKeys: readonly string[],
  majorKeys: readonly string[],
): number | null {
  for (const key of minorKeys) {
    const raw = transaction[key];
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
    if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw);
  }
  for (const key of majorKeys) {
    const raw = transaction[key];
    const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.replace(",", ".")) : NaN;
    if (Number.isFinite(value)) return Math.round(value * 100);
  }
  return null;
}

function readCurrency(transaction: Record<string, unknown>): string | null {
  for (const key of ["currency", "tr_currency"]) {
    const raw = transaction[key];
    if (typeof raw === "string" && raw.trim().length === 3) return raw.trim().toUpperCase();
  }
  return null;
}

/**
 * Classification goes through the shared `classifyDecline` seam, the same one
 * the synchronous path and the card rail use, so there is exactly one place a
 * refusal becomes a class. Only neutral evidence crosses: this provider's code
 * vocabulary is translated here and travels no further. Since PR 2724 the class
 * reaches the case and becomes the payer's cause sentence; it is no cadence input.
 */

function sanitizedTpayTransaction(
  transaction: Record<string, unknown>,
  providerStatus: string,
  amountMinor: number | null,
  refusal: AttemptRefusal | null,
  conflictingPayment = false,
): Record<string, unknown> {
  const observation = refusal ? { code: refusal.code, disposition: "present" as const } : attemptDeclineObservation(transaction);
  const confirmed = !conflictingPayment && (!!refusal || ["failed", "failure", "error", "false", "declined", "rejected"].includes(providerStatus.trim().toLowerCase()));
  const pendingAttempt = normalizeTpayStatus(providerStatus) === "pending" && observation.code !== null;
  return {
    ...(refusal ? refusalCapture(refusal, `tpay_decline_${refusal.code}`) : {}),
    ...failureEvidencePayload(confirmed || pendingAttempt ? tpayFailureEvidence({
      source: "readback", providerPaymentId: readOptionalString(transaction, "transactionId"),
      refusalVerified: confirmed, flow: null, observation, reading: refusal?.reading,
    }) : null),
    provider: "tpay",
    transactionId: readOptionalString(transaction, "transactionId") ?? readOptionalString(transaction, "id"),
    title: readOptionalString(transaction, "title") ?? readOptionalString(transaction, "tr_id"),
    status: providerStatus,
    requestIdPresent: Boolean(readOptionalString(transaction, "requestId")),
    amountMinorPresent: amountMinor !== null,
    currency: readCurrency(transaction),
  };
}

function readOptionalString(value: Record<string, unknown>, key: string): string | null {
  const raw = value[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
