import type { z } from "zod";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import {
  findRecoveryTokenEvidence,
  PaymentRecoveryRecordError,
  type CustomerRecoveryAuthenticationResult,
  type SubscriptionPaymentRecoveryPort as PaymentRecoveryPort,
  type SubscriptionRecoveryTokenEvidence,
} from "./paymentRecoveryPorts.js";
import {
  sendBffError,
  sendBffSuccess,
  sendMethodNotAllowed,
} from "../../_lib/bff/response.js";
import {
  PAYMENT_RECOVERY_CONTRACT_VERSION,
  paymentRecoveryRedeemRequestSchema,
  paymentRecoveryRedeemResponseSchema,
  paymentRecoveryResendExpiredLinkRequestSchema,
  paymentRecoveryResendLatestLinkResponseSchema,
} from "../../../src/domains/payment/contracts.js";

/**
 * Shared feature-flag, HTTP method, schema, customer-session, and recovery-token
 * admission gate. Callers explicitly declare `rejectUsedToken`: setup minting
 * refuses already-used tokens (`true`), whereas redeem intentionally passes
 * them through (`false`) so idempotent replay reaches the RPC.
 */
export async function admitPaymentRecoveryRequest<T extends { recoveryToken: string }>(input: {
  req: VercelRequest;
  res: VercelResponse;
  enabled: () => boolean;
  authenticateCustomer: (req: VercelRequest) => Promise<CustomerRecoveryAuthenticationResult | { ok: false }>;
  recoveryPort: Pick<PaymentRecoveryPort, "findTokenEvidenceByHash">;
  schema: z.ZodType<T>;
  badRequestMessage: string;
  rejectUsedToken: boolean;
  now: () => Date;
}): Promise<{ data: T; evidence: SubscriptionRecoveryTokenEvidence } | null> {
  const { req, res, enabled, authenticateCustomer, recoveryPort, schema, badRequestMessage, rejectUsedToken, now } = input;
  if (!enabled()) {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", "Payment recovery is disabled", {
      details: {
        feature: "payment-recovery",
        featureFlag: "COMMERCE_PSP_RECOVERY_ENABLED",
        reason: "feature_flag_disabled",
      },
    });
    return null;
  }

  if (req.method !== "POST") {
    sendMethodNotAllowed(res, ["POST"]);
    return null;
  }

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    sendBffError(res, "BAD_REQUEST", badRequestMessage, {
      details: parsed.error.flatten(),
    });
    return null;
  }

  const auth = await authenticateCustomer(req);
  if (!auth.ok) {
    sendBffError(res, "UNAUTHORIZED", "Customer session required");
    return null;
  }

  // SHA-256 token pre-check. Mirrors the RPC lookup
  // (`token_hash = encode(sha256(...))`); both layers must match.
  const evidence = await findRecoveryTokenEvidence(recoveryPort, parsed.data.recoveryToken);
  if (!evidence || evidence.revokedAt || (rejectUsedToken && evidence.usedAt) || new Date(evidence.expiresAt).getTime() <= now().getTime()) {
    sendBffError(res, "CONFLICT", "Payment recovery token is invalid", {
      details: { reason: "token_invalid_or_expired" },
    });
    return null;
  }

  if (!evidence.authUserId || evidence.authUserId !== auth.userId) {
    sendBffError(res, "FORBIDDEN", "Payment recovery token does not belong to this customer");
    return null;
  }

  return { data: parsed.data, evidence };
}

export interface PaymentRecoveryHandlerDeps {
  enabled: () => boolean;
  authenticateCustomer: (req: VercelRequest) => Promise<CustomerRecoveryAuthenticationResult | { ok: false }>;
  recoveryPort: PaymentRecoveryPort;
  now?: () => Date;
}

export function createPaymentRecoveryRedeemHandler({
  enabled,
  authenticateCustomer,
  recoveryPort,
  now = () => new Date(),
}: PaymentRecoveryHandlerDeps) {
  return async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    const admitted = await admitPaymentRecoveryRequest({
      req,
      res,
      enabled,
      authenticateCustomer,
      recoveryPort,
      schema: paymentRecoveryRedeemRequestSchema,
      badRequestMessage: "Invalid payment recovery request",
      rejectUsedToken: false,
      now,
    });
    if (!admitted) return;
    // A `resume_subscription` token used to be refused here, mirroring the RPC's
    // own fail-closed guard: nothing downstream could resume an expired journey
    // without leaving the subscription active and permanently unchargeable. The
    // RPC resumes now, and a refusal at this layer would only hide it. The RPC
    // stays the authority on whether the resume is admissible -- a stored method
    // the renewal lane cannot use still raises, and arrives here as a CONFLICT
    // carrying its own reason.

    let recovery: Awaited<ReturnType<PaymentRecoveryPort["recordSubscriptionPaymentRecovery"]>>;
    try {
      // `requestedAt` is forwarded strictly so the RPC's idempotency fingerprint
      // matches retries of the identical HTTP body. Token expiry, payment-method
      // chargeability, cycle scheduling, and audit timestamps are enforced by the
      // server clock (`now()` in both this pre-check and the database RPC).
      recovery = await recoveryPort.recordSubscriptionPaymentRecovery(admitted.data);
    } catch (error) {
      if (error instanceof PaymentRecoveryRecordError) {
        sendBffError(res, "CONFLICT", error.message, { details: { reason: error.reason } });
        return;
      }
      throw error;
    }
    const response = paymentRecoveryRedeemResponseSchema.parse({
      contractVersion: PAYMENT_RECOVERY_CONTRACT_VERSION,
      recovery: recovery.subscriptionPaymentRecovery,
    });
    sendBffSuccess(res, response, { contractVersion: PAYMENT_RECOVERY_CONTRACT_VERSION });
  };
}

export { hashRecoveryToken } from "./paymentRecoveryPorts.js";
export { PaymentRecoveryRecordError } from "./paymentRecoveryPorts.js";
export type {
  CustomerRecoveryAuthenticationResult,
  SubscriptionPaymentRecoveryPort as PaymentRecoveryPort,
  SubscriptionRecoveryTokenEvidence as PaymentRecoveryTokenEvidence,
} from "./paymentRecoveryPorts.js";

export interface ExpiredPaymentRecoveryResendPort {
  findTokenEvidenceByHash: PaymentRecoveryPort["findTokenEvidenceByHash"];
  resendExpiredRecoveryLink(input: {
    idempotencyKey: string;
    caseId: string;
    clientId: string;
    authUserId: string;
  }): Promise<void>;
}

export interface ExpiredPaymentRecoveryResendHandlerDeps {
  enabled: () => boolean;
  dunningMailEnabled?: () => boolean;
  authenticateCustomer: (req: VercelRequest) => Promise<CustomerRecoveryAuthenticationResult | { ok: false }>;
  resendPort: ExpiredPaymentRecoveryResendPort;
  now?: () => Date;
}

/**
 * Enumeration-safe endpoint allowing an authenticated payer holding an expired
 * recovery token to request a fresh recovery email without revealing token
 * ownership, revocation, or case eligibility in the HTTP status or body.
 */
export function createExpiredPaymentRecoveryResendHandler({
  enabled,
  dunningMailEnabled = () => true,
  authenticateCustomer,
  resendPort,
  now = () => new Date(),
}: ExpiredPaymentRecoveryResendHandlerDeps) {
  return async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    if (!enabled()) {
      sendBffError(res, "UPSTREAM_UNAVAILABLE", "Payment recovery is disabled", {
        details: { feature: "payment-recovery", reason: "feature_flag_disabled" },
      });
      return;
    }
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return;
    }
    const parsed = paymentRecoveryResendExpiredLinkRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendBffError(res, "BAD_REQUEST", "Invalid payment recovery link reissue request", {
        details: parsed.error.flatten(),
      });
      return;
    }
    const auth = await authenticateCustomer(req);
    if (!auth.ok) {
      sendBffError(res, "UNAUTHORIZED", "Customer session required");
      return;
    }

    const evidence = await findRecoveryTokenEvidence(resendPort, parsed.data.recoveryToken);
    const expired = evidence ? new Date(evidence.expiresAt).getTime() <= now().getTime() : false;
    if (
      dunningMailEnabled() &&
      evidence &&
      !evidence.usedAt &&
      !evidence.revokedAt &&
      expired &&
      evidence.authUserId === auth.userId
    ) {
      await resendPort.resendExpiredRecoveryLink({
        idempotencyKey: parsed.data.idempotencyKey,
        caseId: evidence.caseId,
        clientId: evidence.clientId,
        authUserId: auth.userId,
      });
    }

    const response = paymentRecoveryResendLatestLinkResponseSchema.parse({
      contractVersion: PAYMENT_RECOVERY_CONTRACT_VERSION,
      accepted: true,
    });
    sendBffSuccess(res, response, { contractVersion: PAYMENT_RECOVERY_CONTRACT_VERSION });
  };
}
