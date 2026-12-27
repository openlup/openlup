import type {
  CarrierTrackingSweepCandidate,
  CarrierTrackingSweepCandidateQuery,
  CarrierTrackingSweepDeliveryRecord,
} from "@openlup/platform/shipping";

export interface CarrierTrackingSweepSupabaseClient {
  from(table: string): SweepQueryBuilder;
  rpc(
    functionName: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: SweepClientError | null }>;
}

interface SweepClientError {
  code?: string;
  message?: string;
}

interface SweepQueryResult {
  data: unknown;
  error: SweepClientError | null;
}

interface SweepQueryBuilder extends PromiseLike<SweepQueryResult> {
  select(columns: string): SweepQueryBuilder;
  eq(column: string, value: unknown): SweepQueryBuilder;
  in(column: string, values: readonly unknown[]): SweepQueryBuilder;
  is(column: string, value: null): SweepQueryBuilder;
  gte(column: string, value: unknown): SweepQueryBuilder;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): SweepQueryBuilder;
  limit(count: number): SweepQueryBuilder;
}

interface ShipmentRow {
  id?: unknown;
  order_id?: unknown;
  handed_over_at?: unknown;
  delivered_at?: unknown;
  created_at?: unknown;
}

interface ReplacementRow {
  replaces_shipment_id?: unknown;
}

interface TrackingRefRow {
  shipment_id?: unknown;
  external_id?: unknown;
  carrier_ref?: unknown;
  provider_kind?: unknown;
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asArray<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

/**
 * Supabase store adapter for the undelivered-parcel carrier tracking sweep.
 * Reads undelivered shipments + tracking refs and records confirmed arrivals
 * solely through `fulfillment_record_alignment_arrival`.
 */
export function createSupabaseCarrierTrackingSweepStore(client: CarrierTrackingSweepSupabaseClient) {
  return {
    async listCandidates(
      query: CarrierTrackingSweepCandidateQuery,
    ): Promise<readonly CarrierTrackingSweepCandidate[]> {
      const shipmentsResult = await client
        .from("fulfillment_shipments")
        .select("id, order_id, handed_over_at, delivered_at, created_at")
        .is("delivered_at", null)
        .is("cancelled_at", null)
        .in("status", ["handed_over", "in_transit", "exception"])
        .gte("created_at", query.dispatchedAfterIso)
        .order("handed_over_at", { ascending: true, nullsFirst: false })
        .order("created_at", { ascending: true })
        .limit(query.limit);

      if (shipmentsResult.error) {
        throw new Error(
          `carrier_tracking_sweep_shipments_read_failed:${shipmentsResult.error.code ?? shipmentsResult.error.message ?? "unknown"}`,
        );
      }

      const shipments = asArray<ShipmentRow>(shipmentsResult.data)
        .map((row) => ({
          id: textOrNull(row.id),
          orderId: textOrNull(row.order_id),
          dispatchedAtIso: textOrNull(row.handed_over_at) ?? textOrNull(row.created_at),
          deliveredAt: textOrNull(row.delivered_at),
        }))
        .filter((row): row is {
          id: string;
          orderId: string | null;
          dispatchedAtIso: string;
          deliveredAt: string | null;
        } => row.id !== null && row.dispatchedAtIso !== null);

      if (shipments.length === 0) return [];

      const shipmentIds = shipments.map((row) => row.id);

      const replacementsResult = await client
        .from("fulfillment_shipments")
        .select("replaces_shipment_id")
        .in("replaces_shipment_id", shipmentIds);

      if (replacementsResult.error) {
        throw new Error(
          `carrier_tracking_sweep_replacements_read_failed:${replacementsResult.error.code ?? replacementsResult.error.message ?? "unknown"}`,
        );
      }

      const supersededIds = new Set(
        asArray<ReplacementRow>(replacementsResult.data)
          .map((row) => textOrNull(row.replaces_shipment_id))
          .filter((id): id is string => id !== null),
      );

      const refsResult = await client
        .from("shipment_external_refs")
        .select("shipment_id, external_id, carrier_ref, provider_kind, recorded_at")
        .in("shipment_id", shipmentIds)
        .eq("ref_role", "tracking")
        .order("recorded_at", { ascending: false });

      if (refsResult.error) {
        throw new Error(
          `carrier_tracking_sweep_tracking_refs_read_failed:${refsResult.error.code ?? refsResult.error.message ?? "unknown"}`,
        );
      }

      const latestRefByShipment = new Map<string, { trackingNumber: string; carrierCode: string | null }>();
      for (const row of asArray<TrackingRefRow>(refsResult.data)) {
        const shipmentId = textOrNull(row.shipment_id);
        const trackingNumber = textOrNull(row.external_id);
        if (!shipmentId || !trackingNumber || latestRefByShipment.has(shipmentId)) continue;
        latestRefByShipment.set(shipmentId, {
          trackingNumber,
          carrierCode: textOrNull(row.carrier_ref) ?? textOrNull(row.provider_kind),
        });
      }

      return shipments.map((shipment) => {
        const ref = latestRefByShipment.get(shipment.id);
        return {
          fulfillmentId: shipment.id,
          orderId: shipment.orderId,
          trackingNumber: ref?.trackingNumber ?? null,
          carrierCode: ref?.carrierCode ?? null,
          dispatchedAtIso: shipment.dispatchedAtIso,
          deliveredAt: shipment.deliveredAt,
          superseded: supersededIds.has(shipment.id),
        };
      });
    },

    async recordDelivery(record: CarrierTrackingSweepDeliveryRecord): Promise<void> {
      const { error } = await client.rpc("fulfillment_record_alignment_arrival", {
        p_key: record.idempotencyKey,
        p_shipment: record.fulfillmentId,
        p_arrived: record.deliveredAtIso,
        p_evidence: `evidence:carrier-tracking-sweep:${record.fulfillmentId}:${record.trackingNumber}`,
      });
      if (error) {
        throw new Error(
          `rpc_carrier_tracking_arrival:${error.message ?? error.code ?? "unknown"}`,
        );
      }
    },
  };
}
