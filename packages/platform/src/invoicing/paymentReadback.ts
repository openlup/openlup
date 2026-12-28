const identityMismatch = "provider_payment_identity_mismatch";

type PaymentEvidence = {
  providerStatus: "succeeded" | "failed" | "pending" | "unknown" | "unavailable";
  providerAmountCents: number | null;
  providerCurrency: string | null;
  providerEvidence: Record<string, unknown>;
};

export async function readInvoicePaymentEvidence(
  payment: {
    provider: string;
    providerPaymentId: string | null;
    providerSessionId?: string | null;
    providerAttemptId?: string | null;
    intentProviderPaymentId?: string | null;
    /** Canonical claim amount for comparison when the captured amount is unavailable. */
    amountCents?: number;
  },
  provider: {
    readPayment(input: { providerPaymentId: string }): Promise<{
      status: "succeeded" | "failed" | "pending" | "unknown"; providerStatus: string; amountMinor: number | null; currency: string | null;
      configuredAmountMinor?: number;
      title?: string | null;
      providerPaymentId?: string | null;
      failureReason?: string | null;
    }>;
    resolveReadbackId?(snapshot: {
      providerPaymentId?: string | null;
      intentProviderPaymentId?: string | null;
      providerAttemptId?: string | null;
      providerSessionId?: string | null;
    }): string | null | undefined;
  } | undefined,
  options?: {
    /** Reject missing readback binding instead of using a session as payment identity. */
    requireReadbackId?: boolean;
    /** Validate the signed-off claim against the provider response. Only true accepts. */
    verifyReference?: (reference: { expected: string; readbackId: string; title: string | null; providerPaymentId: string | null }) => boolean;
  },
): Promise<PaymentEvidence> {
  const providerName = payment.provider;
  const claimedId = normalizeId(payment.providerPaymentId);
  const sessionId = normalizeId(payment.providerSessionId);
  if (!provider) {
    return unavailable(
      providerName,
      claimedId ?? sessionId,
      claimedId || sessionId ? "provider_not_configured" : "provider_payment_id_missing",
    );
  }

  const unbound = (): PaymentEvidence => ({
    ...unavailable(providerName, claimedId, "provider_readback_id_unavailable"), providerStatus: "unknown",
  });
  if (options?.verifyReference && !claimedId) return unbound();
  let providerResolved;
  try {
    providerResolved = provider.resolveReadbackId?.({
      providerPaymentId: payment.providerPaymentId,
      intentProviderPaymentId: payment.intentProviderPaymentId ?? payment.providerPaymentId,
      providerAttemptId: payment.providerAttemptId ?? null,
      providerSessionId: payment.providerSessionId ?? null,
    });
  } catch (error) {
    if (options?.requireReadbackId) return unbound();
    throw error;
  }
  if (options?.requireReadbackId && !(provider.resolveReadbackId ? normalizeId(providerResolved) : claimedId)) return unbound();
  const resolvedPaymentId = providerResolved !== undefined
    ? normalizeId(providerResolved)
    : (claimedId ?? sessionId);
  if (!resolvedPaymentId) {
    return unavailable(
      providerName,
      claimedId,
      claimedId || sessionId ? "provider_readback_id_unavailable" : "provider_payment_id_missing",
    );
  }

  const evidencePaymentId = claimedId ?? resolvedPaymentId;
  const readbackPaymentId = claimedId && resolvedPaymentId !== claimedId ? resolvedPaymentId : undefined;

  try {
    const readback = await provider.readPayment({
      providerPaymentId: resolvedPaymentId,
    });
    if (options?.verifyReference && claimedId) {
      let verified = false;
      try {
        verified = options.verifyReference({ expected: claimedId, readbackId: resolvedPaymentId,
          title: normalizeId(readback.title), providerPaymentId: normalizeId(readback.providerPaymentId) }) === true;
      } catch {
        // A failed verifier cannot establish identity.
      }
      if (!verified) return {
        ...unavailable(providerName, claimedId, identityMismatch, readbackPaymentId),
        providerStatus: "unknown",
      };
    }
    const capturedAmount = integerOrNull(readback.amountMinor);
    const configuredAmount = readback.status === "succeeded" && capturedAmount === null
      ? integerOrNull(readback.configuredAmountMinor ?? null) : null;
    const expectedAmount = integerOrNull(payment.amountCents ?? null);
    const configuredMismatch = configuredAmount !== null && expectedAmount !== null && configuredAmount !== expectedAmount;
    const unavailableReason = readback.status === "succeeded" && readback.failureReason === "provider_amount_mismatch"
      ? readback.failureReason
      : configuredMismatch ? "provider_configured_amount_mismatch" : null;
    return {
      providerStatus: unavailableReason ? "unknown" : readback.status,
      providerAmountCents: capturedAmount,
      providerCurrency: currencyOrNull(readback.currency),
      providerEvidence: {
        source: "provider_api",
        provider: providerName,
        providerPaymentId: evidencePaymentId,
        ...(readbackPaymentId ? { readbackPaymentId } : {}),
        providerStatus: readback.providerStatus.slice(0, 80),
        amountAvailable: capturedAmount !== null,
        ...(configuredAmount !== null ? { configuredComparisonAmountCents: configuredAmount } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
        currencyAvailable: currencyOrNull(readback.currency) !== null,
      },
    };
  } catch (error) {
    if (isPaymentIdentityMismatch(error)) {
      return {
        ...unavailable(providerName, evidencePaymentId, identityMismatch, readbackPaymentId),
        providerStatus: "unknown",
      };
    }
    return unavailable(providerName, evidencePaymentId, "provider_read_failed", readbackPaymentId);
  }
}

function normalizeId(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isPaymentIdentityMismatch(error: unknown): boolean {
  try {
    return (error as { code?: unknown } | null)?.code === identityMismatch;
  } catch {
    // A throwing property accessor is not structured refusal evidence.
    return false;
  }
}

function unavailable(
  provider: string,
  providerPaymentId: string | null,
  reason: string,
  readbackPaymentId?: string,
): PaymentEvidence {
  return {
    providerStatus: "unavailable",
    providerAmountCents: null,
    providerCurrency: null,
    providerEvidence: {
      source: "provider_api",
      provider,
      providerPaymentId,
      ...(readbackPaymentId ? { readbackPaymentId } : {}),
      unavailableReason: reason,
    },
  };
}

function integerOrNull(value: number | null): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function currencyOrNull(value: string | null): string | null {
  const normalized = value?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}
