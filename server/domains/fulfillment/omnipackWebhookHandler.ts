import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import {
  sendBffError,
  sendBffSuccess,
  sendMethodNotAllowed,
} from "../../_lib/bff/response.js";
import { omnipackHandoffAccountingInvoiceIdempotencyKey } from "./omnipackAccountingInvoice.js";
import { omnipackDispatchAcceptanceKeys } from "./omnipackDispatchAcceptance.js";
import {
  OmnipackFulfillmentLockTimeoutError,
  OmnipackFulfillmentStateConflict,
  type ParsedOmnipackWebhookPayload,
  type OmnipackWebhookHandlerDeps,
  type OmnipackWebhookInboundEvent,
  type OmnipackWebhookPort,
  type OmnipackWebhookStatusEvidence,
} from "./omnipackWebhookContracts.js";
import {
  OmnipackDeliveredWithoutTrackingWitnessError,
  applyFulfillmentEffects,
  handsOverFor,
  localStatusFor,
} from "./omnipackStatusVocabulary.js";
import {
  EVENT_TO_STATUS,
  buildProviderEventId,
  buildStoredPayload,
  uniqueTrackingReferences,
  verifyOmnipackWebhookToken,
} from "./omnipackWebhookPayload.js";

// Re-exported for existing call sites/tests (helpers now live in payload module).
export { buildProviderEventId, verifyOmnipackWebhookToken } from "./omnipackWebhookPayload.js";
export {
  OmnipackFulfillmentLockTimeoutError,
  OmnipackFulfillmentStateConflict,
} from "./omnipackWebhookContracts.js";
export type {
  OmnipackWebhookDispatchRef,
  OmnipackWebhookEvidence,
  OmnipackWebhookHandlerDeps,
  OmnipackWebhookInboundEvent,
  OmnipackWebhookPort,
  OmnipackWebhookRouteEvent,
  OmnipackWebhookStatusEvidence,
  ParsedOmnipackWebhookPayload,
} from "./omnipackWebhookContracts.js";

interface WebhookExecutionContext {
  provider?: string;
  inbound?: OmnipackWebhookInboundEvent;
  statusEvidence?: OmnipackWebhookStatusEvidence;
}

export function createOmnipackWebhookHandler({
  expectedEvent,
  enabled,
  verifyToken,
  port,
  parsePayload,
}: OmnipackWebhookHandlerDeps) {
  async function executeRequest(
    req: VercelRequest,
    res: VercelResponse,
    ctx: WebhookExecutionContext,
  ): Promise<void> {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return;
    }
    if (!enabled()) {
      sendBffError(res, "UPSTREAM_UNAVAILABLE", "OmniPack webhook is disabled", {
        details: { feature: "omnipack-webhook", provider: "omnipack", reason: "feature_flag_disabled" },
      });
      return;
    }
    if (!verifyToken(req)) {
      sendBffError(res, "FORBIDDEN", "OmniPack webhook token rejected", {
        details: { provider: "omnipack", reason: "token_rejected" },
      });
      return;
    }

    let parsed: ParsedOmnipackWebhookPayload;
    try {
      parsed = await parsePayload(req);
    } catch {
      sendBffError(res, "BAD_REQUEST", "Invalid OmniPack webhook payload", {
        details: { provider: "omnipack", reason: "payload_invalid" },
      });
      return;
    }

    const { evidence, sanitizedPayload } = parsed;
    if (evidence.event !== expectedEvent) {
      sendBffError(res, "BAD_REQUEST", "OmniPack webhook route mismatch", {
        details: { provider: "omnipack", reason: "route_mismatch" },
      });
      return;
    }

    ctx.provider = evidence.provider;
    const providerEventId = buildProviderEventId(evidence);
    const storedPayload = buildStoredPayload(evidence, sanitizedPayload);
    const inbound = await port.ingestInboundEvent({
      providerEventId,
      eventType: expectedEvent,
      processingStatus: "received",
      payload: storedPayload,
      error: {},
    });
    ctx.inbound = inbound;

    const dispatchRef = await port.findDispatchRef(evidence);
    if (!dispatchRef) {
      await port.markInboundEventProcessed({
        inboundProviderEventId: inbound.inboundProviderEventId,
        processingStatus: "ignored",
        error: { reason: "omnipack_dispatch_ref_not_found" },
      });
      sendBffSuccess(res, {
        provider: "omnipack",
        status: "ignored_unknown_order",
        inboundProviderEventId: inbound.inboundProviderEventId,
        replayed: inbound.replayed,
      });
      return;
    }

    if (!port.acknowledgeDispatchAcceptance) {
      throw new Error("omnipack_webhook_dispatch_acknowledgement_port_missing");
    }
    const providerOrderId = evidence.providerOrderId?.trim() || dispatchRef.providerOrderId?.trim();
    if (!providerOrderId) {
      throw new Error("omnipack_webhook_dispatch_acceptance_provider_order_id_missing");
    }
    await port.acknowledgeDispatchAcceptance({
      dispatchRefId: dispatchRef.dispatchRefId,
      providerOrderId,
      ...omnipackDispatchAcceptanceKeys(dispatchRef.fulfillmentOrderId),
      sanitizedProviderProof: storedPayload,
    });

    const providerStatus = EVENT_TO_STATUS[expectedEvent];
    const localStatus = localStatusFor(providerStatus);
    const statusEvidence = await port.recordStatusEvidence({
      idempotencyKey: `omnipack:webhook:${providerEventId}:status`,
      fulfillmentOrderId: dispatchRef.fulfillmentOrderId,
      dispatchRefId: dispatchRef.dispatchRefId,
      providerStatus,
      providerSubStatus: expectedEvent,
      localStatus,
      occurredAt: evidence.occurredAt,
      inboundProviderEventId: inbound.inboundProviderEventId,
      sanitizedPayload: storedPayload,
    });
    ctx.statusEvidence = statusEvidence;
    let trackingRefs = 0;
    let trackingReadBacks = 0;
    const effects = (status: string, refs: readonly { trackingNumber: string; trackingUrl?: string | null; carrierKind?: string | null; service?: string | null }[]) => ({
      port,
      localStatus: status,
      ids: { orderId: dispatchRef.orderId, fulfillmentOrderId: dispatchRef.fulfillmentOrderId },
      payload: storedPayload,
      trackingRefs: refs,
      stockIdempotencyKey: `omnipack:webhook:${dispatchRef.fulfillmentOrderId}:provider-stock-consumed`,
      handoffIdempotencyKey: `omnipack:webhook:${dispatchRef.fulfillmentOrderId}:handoff`,
      trackingIdempotencyKey: (trackingNumber: string) => `omnipack:webhook:${providerEventId}:tracking:${trackingNumber}`,
      issueAccountingInvoice: port.issueAccountingInvoice
        ? () => port.issueAccountingInvoice!({
          idempotencyKey: omnipackHandoffAccountingInvoiceIdempotencyKey(dispatchRef.fulfillmentOrderId),
          fulfillmentOrderId: dispatchRef.fulfillmentOrderId,
        })
        : undefined,
      onTrackingRecorded: (tracking: { replayed: boolean; readBack: boolean }) => {
        trackingRefs += tracking.replayed ? 0 : 1;
        trackingReadBacks += tracking.readBack ? 1 : 0;
      },
    });
    // Stock consumption stays outside the superseded branch: only handover-and-after
    // writes can be superseded, while 55P03 lock timeouts and conflicts settle in handler().
    const refs = handsOverFor(localStatus) ? uniqueTrackingReferences(evidence) : [];
    await applyFulfillmentEffects(effects(localStatus, refs));
    await port.markInboundEventProcessed({
      inboundProviderEventId: inbound.inboundProviderEventId,
      processingStatus: "processed",
      error: {},
    });

    sendBffSuccess(res, {
      provider: "omnipack",
      status: "processed",
      inboundProviderEventId: inbound.inboundProviderEventId,
      statusEvidenceId: statusEvidence.statusEvidenceId,
      trackingRefs,
      trackingReadBacks,
      replayed: inbound.replayed || statusEvidence.replayed,
    });
  }

  return async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    const ctx: WebhookExecutionContext = {};
    try {
      await executeRequest(req, res, ctx);
    } catch (error) {
      const lockTimeout = asLockTimeoutError(error);
      if (lockTimeout) return sendLockTimeoutUnavailable(res, lockTimeout, ctx.provider);
      if (ctx.inbound && (error instanceof OmnipackDeliveredWithoutTrackingWitnessError || error instanceof OmnipackFulfillmentStateConflict)) {
        try {
          return await settleWebhookConflict({ port, res, ctx, error });
        } catch (settleError) {
          const settleLock = asLockTimeoutError(settleError);
          if (settleLock) return sendLockTimeoutUnavailable(res, settleLock, ctx.provider);
          throw settleError;
        }
      }
      throw error;
    }
  };
}

function asLockTimeoutError(error: unknown): OmnipackFulfillmentLockTimeoutError | null {
  if (error instanceof OmnipackFulfillmentLockTimeoutError) return error;
  if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "55P03") {
    const raw = error instanceof Error ? error.message : "fulfillment_webhook_lock_timeout";
    return new OmnipackFulfillmentLockTimeoutError(
      "fulfillment_webhook_lock_timeout",
      /lock[ _]timeout/i.test(raw) ? "lock_timeout" : "lock_not_available",
    );
  }
  if (error instanceof Error && /:55P03\b/.test(error.message)) {
    return new OmnipackFulfillmentLockTimeoutError(error.message.replace(/:55P03\b.*$/, ""));
  }
  return null;
}

function sendLockTimeoutUnavailable(
  res: VercelResponse,
  error: OmnipackFulfillmentLockTimeoutError,
  provider?: string,
): void {
  sendBffError(res, "UPSTREAM_UNAVAILABLE", "Fulfillment lock temporarily unavailable", {
    details: {
      feature: "fulfillment-webhook",
      ...(provider ? { provider } : {}),
      code: error.code,
      reason: error.reason,
      operation: error.operation,
      retryable: true,
    },
  });
}

async function settleWebhookConflict(input: {
  port: OmnipackWebhookPort;
  res: VercelResponse;
  ctx: WebhookExecutionContext;
  error: OmnipackDeliveredWithoutTrackingWitnessError | OmnipackFulfillmentStateConflict;
}): Promise<void> {
  const { port, res, ctx, error } = input;
  const inbound = ctx.inbound!;
  const statusEvidence = ctx.statusEvidence;
  // Never fabricate delivery_at on unwitnessed deliveries; out-of-order /
  // superseded terminal events or ownership/correlation conflicts settle
  // cleanly so the provider stops retrying forever.
  const isUnwitnessed = error instanceof OmnipackDeliveredWithoutTrackingWitnessError;
  const isSuperseded = !isUnwitnessed && Boolean(statusEvidence) && error.reason.includes("tracking_after_delivered_forbidden");

  await port.markInboundEventProcessed({
    inboundProviderEventId: inbound.inboundProviderEventId,
    processingStatus: isSuperseded ? "processed" : "ignored",
    error: isUnwitnessed ? { reason: error.reason } : isSuperseded ? { superseded: error.reason } : { stateConflict: error.reason },
  });
  sendBffSuccess(res, {
    provider: ctx.provider!,
    status: isUnwitnessed ? "unwitnessed_delivery" : isSuperseded ? "superseded" : "state_conflict",
    inboundProviderEventId: inbound.inboundProviderEventId,
    ...(statusEvidence ? { statusEvidenceId: statusEvidence.statusEvidenceId } : {}),
    reason: error.reason,
    replayed: inbound.replayed || Boolean(statusEvidence?.replayed),
  });
}
