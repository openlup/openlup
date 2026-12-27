import type { FulfillmentEffectTrackingReference } from "../../domains/fulfillment/omnipackStatusVocabulary.js";

export type FulfillmentTrackingOwnershipConflictReason =
  | "tracking_reference_owned_by_another_order"
  | "tracking_reference_owned_by_another_parcel"
  | "commerce_fulfillment_tracking_ref_conflict";

export interface TrackingRefRpcError {
  code?: string;
  message?: string;
}

export interface TrackingRefQueryResult {
  data: unknown;
  error: TrackingRefRpcError | null;
}

export interface TrackingRefQueryBuilder extends PromiseLike<TrackingRefQueryResult> {
  select(columns?: string, options?: Record<string, unknown>): TrackingRefQueryBuilder;
  eq(column: string, value: unknown): TrackingRefQueryBuilder;
  upsert(values: Record<string, unknown>, options?: Record<string, unknown>): TrackingRefQueryBuilder;
  update?(values: Record<string, unknown>): TrackingRefQueryBuilder;
  delete?(): TrackingRefQueryBuilder;
  maybeSingle(): PromiseLike<TrackingRefQueryResult>;
}

export interface TrackingRefSupabaseClient {
  from(table: string): TrackingRefQueryBuilder;
  rpc(functionName: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: TrackingRefRpcError | null }>;
}

export interface RecordFulfillmentTrackingReferenceInput {
  idempotencyKey: string;
  orderId: string;
  fulfillmentOrderId: string;
  trackingNumber: string;
  trackingUrl: string | null;
  carrierKind: string | null;
  service: string | null;
  status: "in_transit" | "delivered";
  rawEvent: Record<string, unknown>;
}

const REF_SELECT_COLUMNS =
  "id, order_id, fulfillment_order_id, provider_kind, provider_tracking_id, tracking_url, carrier_kind, service, active";

/**
 * Persist and verify a provider tracking reference before calling the tracking-event RPC.
 * Fails closed on cross-order or cross-parcel ownership conflicts and rolls back only a
 * newly inserted reference row if the RPC refuses the transition.
 */
export async function recordFulfillmentTrackingReference(params: {
  client: TrackingRefSupabaseClient;
  input: RecordFulfillmentTrackingReferenceInput;
  providerKind: string;
  errorPrefix: string;
  rpcSource: string;
  onOwnershipConflict: (reason: FulfillmentTrackingOwnershipConflictReason, code?: string) => never;
  onRpcError: (error: TrackingRefRpcError) => never;
}): Promise<{ replayed: boolean; readBack: boolean }> {
  const { client, input, providerKind, errorPrefix, rpcSource, onOwnershipConflict, onRpcError } = params;

  const existing = await client
    .from("shipment_external_refs")
    .select(REF_SELECT_COLUMNS)
    .eq("provider_kind", providerKind)
    .eq("provider_tracking_id", input.trackingNumber)
    .maybeSingle();
  if (existing.error) {
    throw new Error(`${errorPrefix}_tracking_ref_read_failed:${existing.error.code ?? "unknown"}`);
  }

  const existingRow = asRecord(existing.data);
  if (existingRow) {
    assertOwnerMatches(existingRow, input, onOwnershipConflict);
  }
  const insertedNewRef = existingRow === null;
  const reactivatedInactiveRef = existingRow !== null && existingRow.active !== true;
  const needsDeactivationRollback = insertedNewRef || reactivatedInactiveRef;

  const upsertResult = await client
    .from("shipment_external_refs")
    .upsert({
      order_id: input.orderId,
      // The reference belongs to the parcel this event is about, not to the order: an
      // order with a replacement carries one per parcel and readers resolve by parcel.
      fulfillment_order_id: input.fulfillmentOrderId,
      provider_kind: providerKind,
      provider_tracking_id: input.trackingNumber,
      tracking_url: input.trackingUrl,
      carrier_kind: input.carrierKind,
      service: input.service,
      active: true,
    }, { onConflict: "provider_kind,provider_tracking_id" })
    .select(REF_SELECT_COLUMNS)
    .maybeSingle();
  if (upsertResult.error) {
    if (
      upsertResult.error.code === "23505"
      || upsertResult.error.message?.includes("commerce_fulfillment_tracking_ref_conflict")
    ) {
      onOwnershipConflict("commerce_fulfillment_tracking_ref_conflict", upsertResult.error.code);
    }
    throw new Error(`${errorPrefix}_tracking_ref_write_failed:${upsertResult.error.code ?? "unknown"}`);
  }

  const readBackResult = await client
    .from("shipment_external_refs")
    .select(REF_SELECT_COLUMNS)
    .eq("provider_kind", providerKind)
    .eq("provider_tracking_id", input.trackingNumber)
    .maybeSingle();
  if (readBackResult.error) {
    if (needsDeactivationRollback) await rollbackTrackingRef(client, providerKind, input, insertedNewRef);
    throw new Error(`${errorPrefix}_tracking_ref_readback_failed:${readBackResult.error.code ?? "unknown"}`);
  }

  const row = asRecord(readBackResult.data);
  if (row) {
    try {
      assertOwnerMatches(row, input, onOwnershipConflict);
    } catch (conflictError) {
      if (needsDeactivationRollback) await rollbackTrackingRef(client, providerKind, input, insertedNewRef);
      throw conflictError;
    }
  }

  const { data, error } = await client.rpc("commerce_fulfillment_record_tracking_event", {
    p_idempotency_key: input.idempotencyKey,
    p_fulfillment_order_id: input.fulfillmentOrderId,
    p_status: input.status,
    p_provider_tracking_id: input.trackingNumber,
    p_raw_event: input.rawEvent,
    p_actor_user_id: null,
    p_metadata: { source: rpcSource },
  });
  if (error) {
    if (needsDeactivationRollback) {
      await rollbackTrackingRef(client, providerKind, input, insertedNewRef);
    }
    onRpcError(error);
  }

  return {
    replayed: (data as Record<string, unknown> | null)?.replayed === true,
    readBack:
      row?.order_id === input.orderId
      && row.fulfillment_order_id === input.fulfillmentOrderId
      && row.provider_tracking_id === input.trackingNumber
      && row.active === true,
  };
}

/**
 * Query active tracking references owned by one fulfillment parcel.
 */
export async function findActiveFulfillmentTrackingWitness(
  client: TrackingRefSupabaseClient,
  input: { orderId: string; fulfillmentOrderId: string },
  providerKind: string,
  errorPrefix: string,
): Promise<FulfillmentEffectTrackingReference[]> {
  const result = await client
    .from("shipment_external_refs")
    .select("provider_tracking_id, tracking_url, carrier_kind, service")
    .eq("provider_kind", providerKind)
    .eq("order_id", input.orderId)
    .eq("fulfillment_order_id", input.fulfillmentOrderId)
    .eq("active", true);
  if (result?.error) {
    throw new Error(`${errorPrefix}_tracking_witness_read_failed:${result.error.code ?? "unknown"}`);
  }
  const rows = Array.isArray(result?.data) ? result.data as Array<Record<string, unknown>> : [];
  const seen = new Set<string>();
  const refs: FulfillmentEffectTrackingReference[] = [];
  for (const row of rows) {
    const trackingNumber = nullableText(row.provider_tracking_id);
    if (!trackingNumber || seen.has(trackingNumber)) continue;
    seen.add(trackingNumber);
    refs.push({
      trackingNumber,
      trackingUrl: nullableText(row.tracking_url),
      carrierKind: nullableText(row.carrier_kind),
      service: nullableText(row.service),
    });
  }
  return refs;
}

function assertOwnerMatches(
  row: Record<string, unknown>,
  input: Pick<RecordFulfillmentTrackingReferenceInput, "orderId" | "fulfillmentOrderId">,
  onOwnershipConflict: (reason: FulfillmentTrackingOwnershipConflictReason, code?: string) => never,
): void {
  const rowOrderId = nullableText(row.order_id);
  if (rowOrderId !== input.orderId) {
    onOwnershipConflict("tracking_reference_owned_by_another_order", "23505");
  }
  const rowFulfillmentOrderId = nullableText(row.fulfillment_order_id);
  if (rowFulfillmentOrderId !== null && rowFulfillmentOrderId !== input.fulfillmentOrderId) {
    onOwnershipConflict("tracking_reference_owned_by_another_parcel", "23505");
  }
}

async function rollbackTrackingRef(
  client: TrackingRefSupabaseClient,
  providerKind: string,
  input: Pick<RecordFulfillmentTrackingReferenceInput, "orderId" | "fulfillmentOrderId" | "trackingNumber">,
  insertedNewRef: boolean,
): Promise<void> {
  if (insertedNewRef) {
    const deleteTable = client.from("shipment_external_refs");
    if (typeof deleteTable.delete === "function") {
      try {
        const deleteResult = await deleteTable
          .delete()
          .eq("provider_kind", providerKind)
          .eq("provider_tracking_id", input.trackingNumber)
          .eq("order_id", input.orderId)
          .eq("fulfillment_order_id", input.fulfillmentOrderId);
        if (!deleteResult?.error) return;
      } catch {
        // Fall through to soft-deactivation when DELETE throws or is denied.
      }
    }
  }
  const updateTable = client.from("shipment_external_refs");
  if (typeof updateTable.update !== "function") return;
  try {
    await updateTable
      .update({ active: false })
      .eq("provider_kind", providerKind)
      .eq("provider_tracking_id", input.trackingNumber)
      .eq("order_id", input.orderId)
      .eq("fulfillment_order_id", input.fulfillmentOrderId);
  } catch {
    // Best-effort cleanup must never mask the RPC error being propagated.
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nullableText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}
