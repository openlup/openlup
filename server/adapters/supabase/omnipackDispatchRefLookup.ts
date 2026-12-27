import { parcelSequenceNo } from "../../../src/lib/currentFulfillmentParcel.js";
import { providerOrderNumberFor } from "./omnipackDispatchMappers.js";

export interface OmnipackDispatchRefLookupClient {
  from(table: string): OmnipackDispatchRefLookupQuery;
}

interface OmnipackDispatchRefLookupQuery extends PromiseLike<{ data: unknown; error: RpcError | null }> {
  select(columns: string): OmnipackDispatchRefLookupQuery;
  eq(column: string, value: unknown): OmnipackDispatchRefLookupQuery;
  order(column: string, options?: Record<string, unknown>): OmnipackDispatchRefLookupQuery;
  limit(count: number): OmnipackDispatchRefLookupQuery;
  maybeSingle(): PromiseLike<{ data: unknown; error: RpcError | null }>;
}

interface RpcError {
  code?: string;
}

export interface OmnipackDispatchRefEvidence {
  orderNumber?: string | null;
  providerOrderId?: string | null;
  fulfilmentNumber?: string | null;
  parcelSequenceNo?: number | null;
  trackingNumbers?: readonly string[] | null;
  trackingReferences?: readonly { trackingNumber?: string | null }[] | null;
}

export interface OmnipackDispatchRefMatch {
  dispatchRefId: string;
  fulfillmentOrderId: string;
  orderId: string;
  providerOrderId: string | null;
}

export class OmnipackDispatchRefAmbiguousError extends Error {
  constructor(readonly source: "reconciliation" | "webhook") {
    super(`omnipack_${source}_dispatch_ref_ambiguous_parcel`);
    this.name = "OmnipackDispatchRefAmbiguousError";
  }
}

const PROVIDER_KIND = "omnipack";
const INACTIVE_DISPATCH_REF_STATUSES = new Set(["failed", "cancelled"]);

// The parcel and its order ride along on the ref's own read, through the two foreign keys this
// table already declares — no column, no second statement, no SQL of ours. One round trip and one
// snapshot: a follow-up read could observe a later one, and the number we expect has to be the
// number of the very ref we just matched. Both lookups select it, so a null expected number means
// exactly one thing everywhere - the parcel did not resolve - rather than "this caller did not ask".
const DISPATCH_REF_SELECT =
  "id, fulfillment_order_id, order_id, provider_order_id, status, sanitized_response, commerce_fulfillment_orders(sequence_no), commerce_orders(order_number)";

export async function findOmnipackDispatchRef(
  client: OmnipackDispatchRefLookupClient,
  evidence: OmnipackDispatchRefEvidence,
  source: "reconciliation" | "webhook",
): Promise<OmnipackDispatchRefMatch | null> {
  const providerOrderId = evidence.providerOrderId?.trim();
  const orderNumber = evidence.orderNumber?.trim();
  const providerMatch = providerOrderId
    ? await findByProviderOrderId(client, providerOrderId, source)
    : null;

  if (providerMatch) {
    // The provider order id names one parcel, and the number that parcel ships under is a pure
    // *function* of it: the original keeps the order's number, and a later parcel carries the
    // suffix the dispatch mapper mints. So the evidence's number is compared against the number
    // this parcel would have been dispatched under, recomputed by that same function. Nothing is
    // parsed, no suffix is stripped, and the foreign key stays the only linkage truth.
    //
    // A parcel the ref cannot resolve leaves nothing to expect, and fails closed for that reason:
    // the expected value is null, which no incoming number equals.
    if (orderNumber && orderNumber !== providerMatch.expectedProviderOrderNumber) {
      throw new Error(`omnipack_${source}_dispatch_ref_correlation_conflict`);
    }
    return publicMatch(providerMatch);
  }

  // Read only once the provider order id has resolved to nothing - it is globally unique per
  // provider, so no ref carries it - which leaves the merchant number plus parcel witnesses.
  // Under a resolved provider id it can no longer change the answer, so it is not read.
  const merchantMatch = orderNumber
    ? await findByMerchantOrderNumber(client, orderNumber, evidence, source)
    : null;
  if (merchantMatch) {
    // Evidence naming a provider order we have never seen, against a parcel ref that already
    // carries a different one, stays unattributable and still fails closed.
    if (
      providerOrderId
      && merchantMatch.providerOrderId
      && merchantMatch.providerOrderId !== providerOrderId
    ) {
      throw new Error(`omnipack_${source}_dispatch_ref_correlation_conflict`);
    }
    return publicMatch(merchantMatch);
  }
  return null;
}

async function findByProviderOrderId(
  client: OmnipackDispatchRefLookupClient,
  providerOrderId: string,
  source: "reconciliation" | "webhook",
): Promise<DispatchRefRow | null> {
  const result = await client
    .from("omnipack_dispatch_refs")
    .select(DISPATCH_REF_SELECT)
    .eq("provider_kind", PROVIDER_KIND)
    .eq("provider_order_id", providerOrderId)
    .maybeSingle();
  if (result.error) throw new Error(`omnipack_${source}_dispatch_ref_read_failed:${result.error.code ?? "unknown"}`);
  return dispatchRef(result.data);
}

async function findByMerchantOrderNumber(
  client: OmnipackDispatchRefLookupClient,
  orderNumber: string,
  evidence: OmnipackDispatchRefEvidence,
  source: "reconciliation" | "webhook",
): Promise<DispatchRefRow | null> {
  const order = await client.from("commerce_orders").select("id").eq("order_number", orderNumber).maybeSingle();
  if (order.error) throw new Error(`omnipack_${source}_order_lookup_failed:${order.error.code ?? "unknown"}`);
  const orderId = text((order.data as { id?: unknown } | null)?.id);
  if (!orderId) return null;

  // Read all dispatch refs for the order rather than blindly taking LIMIT 1:
  // when multiple parcels exist on one order, picking the newest ref without a
  // parcel witness would misattribute an event for an earlier parcel to a
  // replacement parcel.
  const result = await client
    .from("omnipack_dispatch_refs")
    .select(DISPATCH_REF_SELECT)
    .eq("provider_kind", PROVIDER_KIND)
    .eq("order_id", orderId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });
  if (result.error) throw new Error(`omnipack_${source}_dispatch_ref_read_failed:${result.error.code ?? "unknown"}`);

  const rawRows = Array.isArray(result.data) ? result.data : result.data ? [result.data] : [];
  const activeRows = rawRows
    .map(dispatchRef)
    .filter((row): row is DispatchRefRow => row !== null)
    .filter((row) => row.status === null || !INACTIVE_DISPATCH_REF_STATUSES.has(row.status));

  if (activeRows.length === 0) return null;
  if (distinctFulfillmentOrderIds(activeRows).size === 1) return activeRows[0]!;

  return narrowMultiParcelDispatchRefs(client, orderId, activeRows, evidence, source);
}

async function narrowMultiParcelDispatchRefs(
  client: OmnipackDispatchRefLookupClient,
  orderId: string,
  activeRows: DispatchRefRow[],
  evidence: OmnipackDispatchRefEvidence,
  source: "reconciliation" | "webhook",
): Promise<DispatchRefRow> {
  let candidates = activeRows;

  if (
    typeof evidence.parcelSequenceNo === "number"
    && Number.isInteger(evidence.parcelSequenceNo)
    && evidence.parcelSequenceNo >= 0
  ) {
    candidates = candidates.filter((row) => row.sequenceNo === evidence.parcelSequenceNo);
    if (candidates.length === 0) throw new OmnipackDispatchRefAmbiguousError(source);
  }

  const fulfilmentNumber = text(evidence.fulfilmentNumber).trim();
  if (fulfilmentNumber) {
    const matchedByFulfilment = await findFulfillmentIdsByFulfilmentNumber(
      client, orderId, candidates, fulfilmentNumber, source,
    );
    if (matchedByFulfilment.size > 0) {
      candidates = candidates.filter((row) => matchedByFulfilment.has(row.fulfillmentOrderId));
      if (candidates.length === 0) throw new OmnipackDispatchRefAmbiguousError(source);
    }
  }

  const trackingNumbers = collectTrackingNumbers(evidence);
  if (trackingNumbers.size > 0) {
    const matchedByTracking = await findFulfillmentIdsByTrackingNumbers(
      client, orderId, trackingNumbers, source,
    );
    if (matchedByTracking.size > 0) {
      candidates = candidates.filter((row) => matchedByTracking.has(row.fulfillmentOrderId));
      if (candidates.length === 0) throw new OmnipackDispatchRefAmbiguousError(source);
    }
  }

  if (distinctFulfillmentOrderIds(candidates).size === 1) return candidates[0]!;
  throw new OmnipackDispatchRefAmbiguousError(source);
}

async function findFulfillmentIdsByFulfilmentNumber(
  client: OmnipackDispatchRefLookupClient,
  orderId: string,
  candidates: DispatchRefRow[],
  fulfilmentNumber: string,
  source: "reconciliation" | "webhook",
): Promise<Set<string>> {
  const fromDispatchRefs = new Set(
    candidates
      .filter((row) => row.sanitizedResponseFulfilmentNumber === fulfilmentNumber)
      .map((row) => row.fulfillmentOrderId),
  );
  if (fromDispatchRefs.size > 0) return fromDispatchRefs;

  const result = await client
    .from("omnipack_status_evidence")
    .select("fulfillment_order_id, sanitized_payload")
    .eq("order_id", orderId);
  if (result?.error) {
    throw new Error(`omnipack_${source}_dispatch_ref_read_failed:${result.error.code ?? "unknown"}`);
  }
  const rows = Array.isArray(result?.data) ? result.data as Array<Record<string, unknown>> : [];
  const matched = new Set<string>();
  for (const row of rows) {
    const fulfillmentOrderId = text(row.fulfillment_order_id);
    if (!fulfillmentOrderId) continue;
    const payload = embedded(row.sanitized_payload);
    const payloadFulfilmentNumber = text(payload?.fulfilmentNumber ?? payload?.fulfilment_number).trim();
    if (payloadFulfilmentNumber === fulfilmentNumber) {
      matched.add(fulfillmentOrderId);
    }
  }
  return matched;
}

async function findFulfillmentIdsByTrackingNumbers(
  client: OmnipackDispatchRefLookupClient,
  orderId: string,
  trackingNumbers: Set<string>,
  source: "reconciliation" | "webhook",
): Promise<Set<string>> {
  const result = await client
    .from("shipment_external_refs")
    .select("fulfillment_order_id, provider_tracking_id")
    .eq("provider_kind", PROVIDER_KIND)
    .eq("order_id", orderId)
    .eq("active", true);
  if (result?.error) {
    throw new Error(`omnipack_${source}_dispatch_ref_read_failed:${result.error.code ?? "unknown"}`);
  }
  const rows = Array.isArray(result?.data) ? result.data as Array<Record<string, unknown>> : [];
  const matched = new Set<string>();
  for (const row of rows) {
    const fulfillmentOrderId = text(row.fulfillment_order_id);
    const trackingId = text(row.provider_tracking_id).trim();
    if (fulfillmentOrderId && trackingId && trackingNumbers.has(trackingId)) {
      matched.add(fulfillmentOrderId);
    }
  }
  return matched;
}

function collectTrackingNumbers(evidence: OmnipackDispatchRefEvidence): Set<string> {
  const numbers = new Set<string>();
  for (const raw of evidence.trackingNumbers ?? []) {
    const trimmed = raw.trim();
    if (trimmed) numbers.add(trimmed);
  }
  for (const ref of evidence.trackingReferences ?? []) {
    const trimmed = ref.trackingNumber?.trim() ?? "";
    if (trimmed) numbers.add(trimmed);
  }
  return numbers;
}

function distinctFulfillmentOrderIds(rows: DispatchRefRow[]): Set<string> {
  return new Set(rows.map((row) => row.fulfillmentOrderId));
}

// Internal metadata rides alongside the match so `publicMatch` keeps the caller contract clean.
type DispatchRefRow = OmnipackDispatchRefMatch & {
  expectedProviderOrderNumber: string | null;
  sequenceNo: number | null;
  status: string | null;
  sanitizedResponseFulfilmentNumber: string | null;
};

function dispatchRef(data: unknown): DispatchRefRow | null {
  const row = (data ?? {}) as Record<string, unknown>;
  const dispatchRefId = text(row.id);
  const fulfillmentOrderId = text(row.fulfillment_order_id);
  const orderId = text(row.order_id);
  if (!dispatchRefId || !fulfillmentOrderId || !orderId) return null;

  const parcel = embedded(row.commerce_fulfillment_orders);
  const sequenceNo = parcel && typeof parcel.sequence_no === "number" ? parcel.sequence_no : null;
  const sanitizedResponse = embedded(row.sanitized_response);
  const sanitizedResponseFulfilmentNumber = text(
    sanitizedResponse?.fulfilmentNumber ?? sanitizedResponse?.fulfilment_number,
  ).trim() || null;

  return {
    dispatchRefId,
    fulfillmentOrderId,
    orderId,
    providerOrderId: text(row.provider_order_id) || null,
    expectedProviderOrderNumber: expectedProviderOrderNumber(row),
    sequenceNo,
    status: text(row.status) || null,
    sanitizedResponseFulfilmentNumber,
  };
}

// The number this parcel would have been dispatched under, from the parcel's own ordinal and its
// order's number, minted by the one function that mints it for the request itself.
function expectedProviderOrderNumber(row: Record<string, unknown>): string | null {
  const parcel = embedded(row.commerce_fulfillment_orders);
  const orderNumber = text(embedded(row.commerce_orders)?.order_number);
  if (!parcel || typeof parcel.sequence_no !== "number" || !orderNumber) return null;
  return providerOrderNumberFor(orderNumber, parcelSequenceNo(parcel));
}

// A to-one embed arrives as the object itself; the array form is tolerated because the same
// relationship is serialized either way depending on how the read was planned.
function embedded(value: unknown): Record<string, unknown> | null {
  const row = Array.isArray(value) ? value[0] : value;
  return row && typeof row === "object" ? row as Record<string, unknown> : null;
}

function publicMatch(row: DispatchRefRow): OmnipackDispatchRefMatch {
  return {
    dispatchRefId: row.dispatchRefId,
    fulfillmentOrderId: row.fulfillmentOrderId,
    orderId: row.orderId,
    providerOrderId: row.providerOrderId,
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
