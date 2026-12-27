import { readInvoicePaymentEvidence } from "@openlup/platform/invoicing";
import type { ClaimedAccountingInvoiceIssue } from "../../../src/domains/accounting/ports.js";

export type AccountingPaymentProviderReadbackRegistry = Partial<
  Record<"stripe" | "tpay", {
    readPayment(input: { providerPaymentId: string }): Promise<{
      status: "succeeded" | "failed" | "pending" | "unknown";
      providerStatus: string;
      amountMinor: number | null;
      configuredAmountMinor?: number;
      currency: string | null;
    }>;
    resolveReadbackId?(snapshot: {
      providerPaymentId?: string | null;
      intentProviderPaymentId?: string | null;
      providerAttemptId?: string | null;
      providerSessionId?: string | null;
    }): string | null | undefined;
  }>
>;

export type AccountingPaymentProviderEvidence = {
  providerStatus: "succeeded" | "failed" | "pending" | "unknown" | "unavailable";
  providerAmountCents: number | null;
  providerCurrency: string | null;
  providerEvidence: Record<string, unknown>;
};

const DISPLAY_TITLE_PATTERN = /^TR-/i;
const SESSION_METADATA_KEYS = [
  "providerSessionId",
  "provider_session_id",
  "transactionId",
  "paymentSessionId",
  "providerPaymentId",
] as const;

export function readAccountingPaymentProviderEvidence(
  claim: ClaimedAccountingInvoiceIssue,
  providers: AccountingPaymentProviderReadbackRegistry,
): Promise<AccountingPaymentProviderEvidence> {
  const name = claim.payment.provider;
  const isSessionTitledRail = name === "tpay";
  const provider = name === "stripe" || isSessionTitledRail ? providers[name] : undefined;
  const payment = resolveClaimPaymentReadbackInput(claim, isSessionTitledRail);

  if (
    provider
    && isSessionTitledRail
    && payment.providerPaymentId
    && DISPLAY_TITLE_PATTERN.test(payment.providerPaymentId)
    && (!payment.providerSessionId || DISPLAY_TITLE_PATTERN.test(payment.providerSessionId))
  ) {
    return Promise.resolve({
      providerStatus: "unavailable",
      providerAmountCents: null,
      providerCurrency: null,
      providerEvidence: {
        source: "provider_api",
        provider: name,
        providerPaymentId: payment.providerPaymentId,
        unavailableReason: "provider_readback_id_unavailable",
      },
    });
  }

  return readInvoicePaymentEvidence(payment, provider);
}

function resolveClaimPaymentReadbackInput(claim: ClaimedAccountingInvoiceIssue, isSessionTitledRail: boolean) {
  const primaryId = normalizeRef(claim.payment.providerPaymentId);
  const rawSessionId = normalizeRef(claim.payment.providerSessionId);
  const isUsableApiId = (value: string | null): value is string =>
    value !== null && !DISPLAY_TITLE_PATTERN.test(value);

  const fallbackApiId = [
    rawSessionId,
    ...SESSION_METADATA_KEYS.map((key) => normalizeRef(claim.invoice?.metadata?.[key])),
    normalizeRef(claim.invoice?.providerPaymentId),
  ].find((candidate) => isUsableApiId(candidate) && candidate !== primaryId) ?? null;

  if (isSessionTitledRail && primaryId && DISPLAY_TITLE_PATTERN.test(primaryId) && fallbackApiId) {
    return {
      ...claim.payment,
      providerPaymentId: fallbackApiId,
      providerSessionId: fallbackApiId,
      providerAttemptId: primaryId,
    };
  }

  const sanitizedSessionId = fallbackApiId ?? (isUsableApiId(rawSessionId) ? rawSessionId : null);
  return {
    ...claim.payment,
    providerSessionId: sanitizedSessionId,
  };
}

function normalizeRef(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
