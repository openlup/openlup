import type { AccountingInvoiceIssuePort } from "../../../src/domains/accounting/ports.js";
import { parseOmnipackDispatchAcceptanceResult } from "../../domains/fulfillment/omnipackDispatchAcceptance.js";
import {
  OmnipackDispatchRefAmbiguousError,
  findOmnipackDispatchRef,
} from "./omnipackDispatchRefLookup.js";
import {
  findActiveFulfillmentTrackingWitness,
  recordFulfillmentTrackingReference,
} from "./fulfillmentTrackingRefStore.js";
import {
  OmnipackFulfillmentLockTimeoutError,
  OmnipackFulfillmentStateConflict,
  type OmnipackWebhookDispatchRef,
  type OmnipackWebhookInboundEvent,
  type OmnipackWebhookPort,
  type OmnipackWebhookStatusEvidence,
} from "../../domains/fulfillment/omnipackWebhookHandler.js";

export interface OmnipackWebhookPortOptions {
  // Injected accounting port (constructed in the BFF composition root) so the
  // webhook hand-over issues a fail-soft invoice request. The Omnipack provider
  // reaches handed_over HERE, not at dispatch time, so the auto-dispatch invoice
  // trigger never fires for it. The actual RPC call stays in the accounting
  // domain (route/RPC catalog scope), not in this fulfillment port.
  accountingPort?: AccountingInvoiceIssuePort;
  accountingProviderKind?: string;
}

// Terminal FSM rejections that mean the inbound event is superseded by a later
// state (an at-least-once redelivery / out-of-order event). These must NOT 5xx
// — the handler settles them as processed. "requires_label"/"before_handoff"
// are deliberately excluded: they are "not ready yet" and should retry.
const PROVIDER_KIND = "omnipack";
const LOCK_TIMEOUT_SQLSTATE = "55P03";
const STATE_SUPERSEDED_MARKER = /tracking_after_delivered_forbidden/;
const CORRELATION_CONFLICT_MARKER =
  /omnipack_webhook_dispatch_ref_correlation_conflict|commerce_fulfillment_correlation_conflict|fulfillment_observation_correlation_conflict|omnipack_dispatch_(?:ref_fulfillment|provider_order|fulfillment_provider|provider_attempt)_conflict|omnipack_dispatch_fulfillment_mismatch/;
const HANDOFF_CONFLICT_MARKER = new RegExp(
  `${STATE_SUPERSEDED_MARKER.source}|${CORRELATION_CONFLICT_MARKER.source}|commerce_fulfillment_not_found`,
);
const TRACKING_EVENT_CONFLICT_MARKER = new RegExp(
  `${HANDOFF_CONFLICT_MARKER.source}|commerce_fulfillment_tracking_ref_conflict|commerce_fulfillment_tracking_idempotency_conflict|tracking_reference_owned_by_another_(?:order|parcel)`,
);
const STOCK_CONSUME_CONFLICT_MARKER = new RegExp(`${CORRELATION_CONFLICT_MARKER.source}|commerce_fulfillment_not_found`);

function lockTimeoutReason(message: string | undefined): "lock_timeout" | "lock_not_available" {
  return /lock[ _]timeout/i.test(message ?? "") ? "lock_timeout" : "lock_not_available";
}

function throwWebhookRpcError(operation: string, error: RpcError, conflictMarker?: RegExp): never {
  // Classify 55P03 lock contention before any conflict/23505 check so transient
  // lock waits always surface as retryable 503 rather than 200/409/422.
  if (error.code === LOCK_TIMEOUT_SQLSTATE) {
    throw new OmnipackFulfillmentLockTimeoutError(operation, lockTimeoutReason(error.message));
  }
  const message = error.message?.trim() ?? "";
  if (conflictMarker?.test(message)) throw new OmnipackFulfillmentStateConflict(message, error.code);
  if (conflictMarker && error.code === "23505") {
    throw new OmnipackFulfillmentStateConflict(`${operation}_conflict:23505`, error.code);
  }
  throw new Error(`${operation}:${error.code ?? "unknown"}`);
}

function reclassifyThrownWebhookError(error: unknown, conflictMarker?: RegExp): unknown {
  if (error instanceof OmnipackFulfillmentLockTimeoutError || error instanceof OmnipackFulfillmentStateConflict) {
    return error;
  }
  if (!(error instanceof Error)) return error;
  if (/:55P03\b/.test(error.message)) {
    return new OmnipackFulfillmentLockTimeoutError(error.message.replace(/:55P03\b.*$/, ""));
  }
  if (conflictMarker?.test(error.message)) return new OmnipackFulfillmentStateConflict(error.message);
  if (conflictMarker && /:23505\b/.test(error.message)) {
    return new OmnipackFulfillmentStateConflict(error.message, "23505");
  }
  return error;
}

export interface OmnipackWebhookSupabaseClient {
  from(table: string): SupabaseQueryBuilder;
  rpc(functionName: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: RpcError | null }>;
}

interface SupabaseQueryBuilder extends PromiseLike<SupabaseQueryResult> {
  select(columns?: string, options?: Record<string, unknown>): SupabaseQueryBuilder;
  eq(column: string, value: unknown): SupabaseQueryBuilder;
  order(column: string, options?: Record<string, unknown>): SupabaseQueryBuilder;
  limit(count: number): SupabaseQueryBuilder;
  insert(values: Record<string, unknown>): SupabaseQueryBuilder;
  upsert(values: Record<string, unknown>, options?: Record<string, unknown>): SupabaseQueryBuilder;
  update(values: Record<string, unknown>): SupabaseQueryBuilder;
  delete?(): SupabaseQueryBuilder;
  maybeSingle(): PromiseLike<SupabaseQueryResult>;
}

interface SupabaseQueryResult {
  data: unknown;
  error: RpcError | null;
}

interface RpcError {
  code?: string;
  message?: string;
}

export function createSupabaseOmnipackWebhookPort(
  client: OmnipackWebhookSupabaseClient,
  options: OmnipackWebhookPortOptions = {},
): OmnipackWebhookPort {
  const port: OmnipackWebhookPort = {
    async ingestInboundEvent(input): Promise<OmnipackWebhookInboundEvent> {
      const existing = await client
        .from("inbound_provider_events")
        .select("id")
        .eq("provider", PROVIDER_KIND)
        .eq("provider_event_id", input.providerEventId)
        .maybeSingle();
      if (existing.error) throwWebhookRpcError("omnipack_webhook_inbound_read_failed", existing.error);
      if (existing.data) {
        return { inboundProviderEventId: text((existing.data as Record<string, unknown>).id), replayed: true };
      }

      const inserted = await client
        .from("inbound_provider_events")
        .insert({
          provider: PROVIDER_KIND,
          provider_event_id: input.providerEventId,
          event_type: input.eventType,
          processing_status: input.processingStatus,
          payload: input.payload,
          error: input.error,
          signature_verified: true,
          received_via: "omnipack.webhook.v0",
        })
        .select("id")
        .maybeSingle();
      if (inserted.error) throwWebhookRpcError("omnipack_webhook_inbound_insert_failed", inserted.error);
      return { inboundProviderEventId: text((inserted.data as Record<string, unknown> | null)?.id), replayed: false };
    },

    async findDispatchRef(evidence): Promise<OmnipackWebhookDispatchRef | null> {
      try {
        return await findOmnipackDispatchRef(client, evidence, "webhook");
      } catch (error) {
        if (error instanceof OmnipackDispatchRefAmbiguousError) {
          throw new OmnipackFulfillmentStateConflict(error.message);
        }
        throw reclassifyThrownWebhookError(error, CORRELATION_CONFLICT_MARKER);
      }
    },

    async acknowledgeDispatchAcceptance(input) {
      const { data, error } = await client.rpc("omnipack_acknowledge_dispatch_acceptance", {
        p_dispatch_ref_id: input.dispatchRefId,
        p_provider_order_id: input.providerOrderId,
        p_provider_attempt_idempotency_key: input.providerAttemptIdempotencyKey,
        p_label_idempotency_key: input.labelIdempotencyKey,
        p_sanitized_request: null,
        p_sanitized_response: input.sanitizedProviderProof,
        p_metadata: { source: "omnipack_webhook", evidenceKind: "webhook" },
      });
      if (error) {
        throwWebhookRpcError("omnipack_webhook_dispatch_acknowledgement_failed", error, CORRELATION_CONFLICT_MARKER);
      }
      return parseOmnipackDispatchAcceptanceResult(
        data,
        "omnipack_webhook_dispatch_acknowledgement_readback_invalid",
      );
    },

    async recordStatusEvidence(input): Promise<OmnipackWebhookStatusEvidence> {
      const { data, error } = await client.rpc("omnipack_record_status_evidence", {
        p_idempotency_key: input.idempotencyKey,
        p_fulfillment_order_id: input.fulfillmentOrderId,
        p_dispatch_ref_id: input.dispatchRefId,
        p_provider_status: input.providerStatus,
        p_provider_sub_status: input.providerSubStatus,
        p_local_status: input.localStatus,
        p_evidence_kind: "webhook",
        p_occurred_at: input.occurredAt,
        p_inbound_provider_event_id: input.inboundProviderEventId,
        p_sanitized_payload: input.sanitizedPayload,
      });
      if (error) {
        throwWebhookRpcError("omnipack_webhook_status_evidence_write_failed", error, CORRELATION_CONFLICT_MARKER);
      }
      const row = data as Record<string, unknown>;
      return {
        statusEvidenceId: text(row.statusEvidenceId),
        replayed: row.replayed === true,
      };
    },

    async findActiveTrackingWitness(input) {
      try {
        return await findActiveFulfillmentTrackingWitness(client, input, PROVIDER_KIND, "omnipack_webhook");
      } catch (error) {
        throw reclassifyThrownWebhookError(error);
      }
    },

    async recordTrackingReference(input): Promise<{ replayed: boolean; readBack: boolean }> {
      try {
        return await recordFulfillmentTrackingReference({
          client,
          input,
          providerKind: PROVIDER_KIND,
          errorPrefix: "omnipack_webhook",
          rpcSource: "omnipack_webhook",
          onOwnershipConflict: (reason, code) => { throw new OmnipackFulfillmentStateConflict(reason, code); },
          onRpcError: (error) => throwWebhookRpcError(
            "omnipack_webhook_tracking_event_write_failed",
            error,
            TRACKING_EVENT_CONFLICT_MARKER,
          ),
        });
      } catch (error) {
        throw reclassifyThrownWebhookError(error);
      }
    },

    async markHandedOver(input): Promise<{ status: string; replayed: boolean }> {
      const { data, error } = await client.rpc("commerce_fulfillment_mark_handed_over", {
        p_idempotency_key: input.idempotencyKey,
        p_fulfillment_order_id: input.fulfillmentOrderId,
        p_actor_user_id: null,
        p_metadata: { source: "omnipack_webhook", suppressShipmentDispatched: input.suppressDispatched },
      });
      if (error) throwWebhookRpcError("omnipack_webhook_handoff_write_failed", error, HANDOFF_CONFLICT_MARKER);
      const row = (data ?? {}) as Record<string, unknown>;
      return { status: text(row.status), replayed: row.replayed === true };
    },

    async markProviderStockConsumed(input): Promise<{ status: string; replayed: boolean }> {
      const { data, error } = await client.rpc("commerce_fulfillment_mark_provider_stock_consumed", {
        p_idempotency_key: input.idempotencyKey,
        p_fulfillment_order_id: input.fulfillmentOrderId,
        p_actor_user_id: null,
        p_metadata: { source: "omnipack_webhook", providerEvent: "finished_picking" },
      });
      if (error) throwWebhookRpcError("omnipack_webhook_provider_stock_consumed_write_failed", error, STOCK_CONSUME_CONFLICT_MARKER);
      const row = (data ?? {}) as Record<string, unknown>;
      return { status: text(row.status), replayed: row.replayed === true };
    },

    async markInboundEventProcessed(input): Promise<void> {
      const result = await client
        .from("inbound_provider_events")
        .update({
          processing_status: input.processingStatus,
          error: input.error,
          processed_at: new Date().toISOString(),
        })
        .eq("id", input.inboundProviderEventId)
        .select("id")
        .maybeSingle();
      if (result.error) throwWebhookRpcError("omnipack_webhook_inbound_update_failed", result.error);
    },
  };

  // Fail-soft accounting shadow-invoice request on the webhook-driven hand-over.
  // Idempotent (the issue RPC dedups on the order-derived invoice_ref) and never
  // fails the webhook. The RPC call itself lives in the accounting domain's port.
  const accountingPort = options.accountingPort;
  if (accountingPort) {
    port.issueAccountingInvoice = async (input): Promise<void> => {
      try {
        await accountingPort.requestInvoiceIssueFromFulfillmentHandoff({
          idempotencyKey: input.idempotencyKey,
          fulfillmentOrderId: input.fulfillmentOrderId,
          providerKind: options.accountingProviderKind ?? "fakturownia",
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : "unknown";
        console.error(
          `[omnipack-webhook] accounting_invoice_issue_failed fulfillment=${input.fulfillmentOrderId} code=${code}`,
        );
      }
    };
  }

  return port;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
