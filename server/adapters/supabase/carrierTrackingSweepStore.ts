import type {
  CarrierTrackingSweepCandidate,
  CarrierTrackingSweepCandidateQuery,
  CarrierTrackingSweepCursor,
  CarrierTrackingSweepDeliveryRecord,
} from "@openlup/platform/shipping";

export const CARRIER_TRACKING_SWEEP_SCAN_PAGE_SIZE = 200;
export const CARRIER_TRACKING_SWEEP_MAX_SCAN_PAGES = 10;

const JOB_NAME = "carrier-tracking-sweep";
const TIMESTAMP_WITH_ZONE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)$/u;

export interface CarrierTrackingSweepScanCursor {
  readonly handedOverAtIso: string;
  readonly fulfillmentId: string;
}

export interface CarrierTrackingSweepScanStats {
  readonly pagesScanned: number;
  readonly filteredSuperseded: number;
  readonly filteredUntracked: number;
  readonly wrappedAround: boolean;
  readonly windowCompleted: boolean;
}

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
  lte(column: string, value: unknown): SweepQueryBuilder;
  or(filters: string): SweepQueryBuilder;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): SweepQueryBuilder;
  limit(count: number): SweepQueryBuilder;
  maybeSingle(): PromiseLike<SweepQueryResult>;
}

interface FulfillmentOrderRow {
  id?: unknown;
  order_id?: unknown;
  status?: unknown;
  provider_kind?: unknown;
  handed_over_at?: unknown;
  delivered_at?: unknown;
  cancelled_at?: unknown;
}

interface ReplacementRow {
  replaces_fulfillment_order_id?: unknown;
}

interface TrackingRefRow {
  order_id?: unknown;
  fulfillment_order_id?: unknown;
  provider_tracking_id?: unknown;
  carrier_kind?: unknown;
  provider_kind?: unknown;
}

interface OrderCountRow {
  id?: unknown;
  order_id?: unknown;
  status?: unknown;
  cancelled_at?: unknown;
}

interface JobRunRow {
  metadata?: unknown;
}

interface NormalizedOrderRow {
  readonly id: string;
  readonly orderId: string | null;
  readonly providerKind: string | null;
  readonly handedOverAtIso: string;
  readonly deliveredAt: string | null;
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalizes a timezone-explicit ISO-8601 / PostgreSQL timestamptz string to canonical UTC `Z`
 * while preserving every fractional second digit (e.g. `.123456+00:00` -> `.123456Z`).
 */
export function normalizeIsoUtcPreservingPrecision(
  value: unknown,
): { iso: string; epochMs: number } | null {
  const raw = textOrNull(value);
  if (!raw) return null;
  const match = TIMESTAMP_WITH_ZONE_PATTERN.exec(raw);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const isUtc = match[8] !== undefined;
  const offsetSign = isUtc ? 0 : match[9] === "-" ? -1 : 1;
  const offsetHour = isUtc ? 0 : Number(match[10]);
  const offsetMinute = isUtc || !match[11] ? 0 : Number(match[11]);

  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59 ||
    offsetHour > 23 || offsetMinute > 59
  ) {
    return null;
  }

  const wallUtcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    wallUtcCheck.getUTCFullYear() !== year ||
    wallUtcCheck.getUTCMonth() !== month - 1 ||
    wallUtcCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const utcSecondMs = wallUtcCheck.getTime() - offsetSign * (offsetHour * 3600 + offsetMinute * 60) * 1000;
  const utcSecondPrefix = new Date(utcSecondMs).toISOString().slice(0, 19);
  const iso = fraction.length > 0 ? `${utcSecondPrefix}.${fraction}Z` : `${utcSecondPrefix}Z`;
  const subMs = fraction.length > 0 ? Number(`0.${fraction.slice(0, 3)}`) * 1000 : 0;
  return { iso, epochMs: utcSecondMs + subMs };
}

function splitCanonicalUtcIso(iso: string): { secondMs: number; fraction: string } {
  const normalized = normalizeIsoUtcPreservingPrecision(iso);
  if (!normalized) {
    return { secondMs: Date.parse(iso), fraction: "" };
  }
  const dotIdx = normalized.iso.indexOf(".");
  const secondIso = dotIdx === -1 ? normalized.iso : `${normalized.iso.slice(0, dotIdx)}Z`;
  const fraction = dotIdx === -1 ? "" : normalized.iso.slice(dotIdx + 1, -1);
  return { secondMs: Date.parse(secondIso), fraction };
}

/**
 * Compares two canonical UTC timestamps down to arbitrary fractional-second precision.
 */
export function compareIsoTimestamps(aIso: string, bIso: string): number {
  const a = splitCanonicalUtcIso(aIso);
  const b = splitCanonicalUtcIso(bIso);
  if (a.secondMs !== b.secondMs) return a.secondMs - b.secondMs;
  if (a.fraction === b.fraction) return 0;
  const maxLen = Math.max(a.fraction.length, b.fraction.length);
  const aPadded = a.fraction.padEnd(maxLen, "0");
  const bPadded = b.fraction.padEnd(maxLen, "0");
  return aPadded < bPadded ? -1 : aPadded > bPadded ? 1 : 0;
}

function asArray<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

function compareKeyset(
  a: { handedOverAtIso: string; fulfillmentId: string },
  b: { handedOverAtIso: string; fulfillmentId: string },
): number {
  const tsCmp = compareIsoTimestamps(a.handedOverAtIso, b.handedOverAtIso);
  if (tsCmp !== 0) return tsCmp;
  return a.fulfillmentId < b.fulfillmentId ? -1 : a.fulfillmentId > b.fulfillmentId ? 1 : 0;
}

function parseScanCursor(metadata: unknown): CarrierTrackingSweepScanCursor | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const raw = (metadata as Record<string, unknown>).scanCursor;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const handedOver = normalizeIsoUtcPreservingPrecision((raw as Record<string, unknown>).handedOverAtIso);
  const fulfillmentId = textOrNull((raw as Record<string, unknown>).fulfillmentId);
  if (!handedOver || !fulfillmentId) return null;
  return { handedOverAtIso: handedOver.iso, fulfillmentId };
}

/**
 * Managed Supabase store adapter for the undelivered-parcel carrier tracking sweep.
 *
 * Reads eligible rows (`handed_over`, `in_transit`) from `commerce_fulfillment_orders`
 * joined with active `shipment_external_refs` across bounded pages before applying the
 * batch limit, tracks a `platform_job_runs` keyset scan cursor with full microsecond
 * precision to avoid head-of-line starvation, and records confirmed arrivals strictly
 * via `commerce_fulfillment_record_tracking_event` (`p_status: "delivered"`).
 * Never triggers replacement attestation.
 */
export function createSupabaseCarrierTrackingSweepStore(
  client: CarrierTrackingSweepSupabaseClient,
  options?: {
    readonly pageSize?: number;
    readonly maxPages?: number;
  },
) {
  const pageSize = Math.max(1, Math.floor(options?.pageSize ?? CARRIER_TRACKING_SWEEP_SCAN_PAGE_SIZE));
  const maxPages = Math.max(1, Math.floor(options?.maxPages ?? CARRIER_TRACKING_SWEEP_MAX_SCAN_PAGES));

  let scanStats: CarrierTrackingSweepScanStats = {
    pagesScanned: 0,
    filteredSuperseded: 0,
    filteredUntracked: 0,
    wrappedAround: false,
    windowCompleted: false,
  };
  let lastWrappedCursor: CarrierTrackingSweepScanCursor | null = null;

  async function readScanCursor(): Promise<CarrierTrackingSweepScanCursor | null> {
    const res = await client
      .from("platform_job_runs")
      .select("metadata")
      .eq("job_name", JOB_NAME)
      .eq("status", "success")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (res.error) {
      throw new Error(
        `carrier_tracking_sweep_cursor_read_failed:${res.error.code ?? res.error.message ?? "unknown"}`,
      );
    }

    const row = (res.data ?? null) as JobRunRow | null;
    return parseScanCursor(row?.metadata);
  }

  async function resolveLegacySingleParcelRefs(
    unmatchedRows: readonly NormalizedOrderRow[],
  ): Promise<Map<string, { trackingNumber: string; carrierCode: string | null }>> {
    const legacyByFulfillmentId = new Map<string, { trackingNumber: string; carrierCode: string | null }>();
    const orderIds = [...new Set(unmatchedRows.map((row) => row.orderId).filter((id): id is string => id !== null))];
    if (orderIds.length === 0) return legacyByFulfillmentId;

    // Only match legacy `fulfillment_order_id IS NULL` refs when the order has a single
    // non-cancelled fulfillment row so multi-parcel / replacement orders are never guessed.
    const orderParcelsResult = await client
      .from("commerce_fulfillment_orders")
      .select("id, order_id, status, cancelled_at")
      .in("order_id", orderIds)
      .is("cancelled_at", null);

    if (orderParcelsResult.error) {
      throw new Error(
        `carrier_tracking_sweep_order_parcels_read_failed:${orderParcelsResult.error.code ?? orderParcelsResult.error.message ?? "unknown"}`,
      );
    }

    const nonCancelledCountByOrder = new Map<string, number>();
    for (const row of asArray<OrderCountRow>(orderParcelsResult.data)) {
      const orderId = textOrNull(row.order_id);
      const status = textOrNull(row.status);
      if (!orderId || status === "cancelled" || row.cancelled_at != null) continue;
      nonCancelledCountByOrder.set(orderId, (nonCancelledCountByOrder.get(orderId) ?? 0) + 1);
    }

    const singleParcelOrders = orderIds.filter((orderId) => nonCancelledCountByOrder.get(orderId) === 1);
    if (singleParcelOrders.length === 0) return legacyByFulfillmentId;

    const legacyRefsResult = await client
      .from("shipment_external_refs")
      .select("order_id, fulfillment_order_id, provider_tracking_id, carrier_kind, provider_kind, updated_at")
      .in("order_id", singleParcelOrders)
      .is("fulfillment_order_id", null)
      .eq("active", true)
      .order("updated_at", { ascending: false });

    if (legacyRefsResult.error) {
      throw new Error(
        `carrier_tracking_sweep_legacy_refs_read_failed:${legacyRefsResult.error.code ?? legacyRefsResult.error.message ?? "unknown"}`,
      );
    }

    const latestByOrder = new Map<string, { trackingNumber: string; carrierCode: string | null }>();
    for (const refRow of asArray<TrackingRefRow>(legacyRefsResult.data)) {
      const orderId = textOrNull(refRow.order_id);
      const trackingNumber = textOrNull(refRow.provider_tracking_id);
      if (!orderId || refRow.fulfillment_order_id != null || !trackingNumber || latestByOrder.has(orderId)) {
        continue;
      }
      latestByOrder.set(orderId, {
        trackingNumber,
        carrierCode: textOrNull(refRow.carrier_kind) ?? textOrNull(refRow.provider_kind),
      });
    }

    for (const row of unmatchedRows) {
      if (!row.orderId) continue;
      const legacy = latestByOrder.get(row.orderId);
      if (legacy) legacyByFulfillmentId.set(row.id, legacy);
    }
    return legacyByFulfillmentId;
  }

  async function scanSegment(params: {
    afterIso: string;
    beforeIso: string;
    seekAfter: CarrierTrackingSweepScanCursor | null;
    stopAtOrAfter: CarrierTrackingSweepScanCursor | null;
    limit: number;
    remainingPages: number;
  }): Promise<{
    candidates: CarrierTrackingSweepCandidate[];
    pagesUsed: number;
    reachedEnd: boolean;
    filteredSuperseded: number;
    filteredUntracked: number;
    lastCursor: CarrierTrackingSweepScanCursor | null;
  }> {
    const candidates: CarrierTrackingSweepCandidate[] = [];
    let pagesUsed = 0;
    let reachedEnd = false;
    let filteredSuperseded = 0;
    let filteredUntracked = 0;
    let pageCursor = params.seekAfter;
    let lastCursor: CarrierTrackingSweepScanCursor | null = null;

    while (candidates.length < params.limit && pagesUsed < params.remainingPages) {
      let queryBuilder = client
        .from("commerce_fulfillment_orders")
        .select("id, order_id, status, provider_kind, handed_over_at, delivered_at, cancelled_at")
        .is("delivered_at", null)
        .is("cancelled_at", null)
        .in("status", ["handed_over", "in_transit"])
        .gte("handed_over_at", params.afterIso)
        .lte("handed_over_at", params.beforeIso);

      if (pageCursor) {
        queryBuilder = queryBuilder.or(
          `handed_over_at.gt.${pageCursor.handedOverAtIso},and(handed_over_at.eq.${pageCursor.handedOverAtIso},id.gt.${pageCursor.fulfillmentId})`,
        );
      }

      const ordersResult = await queryBuilder
        .order("handed_over_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(pageSize);

      if (ordersResult.error) {
        throw new Error(
          `carrier_tracking_sweep_orders_read_failed:${ordersResult.error.code ?? ordersResult.error.message ?? "unknown"}`,
        );
      }

      pagesUsed += 1;
      const rawRows = asArray<FulfillmentOrderRow>(ordersResult.data);
      if (rawRows.length === 0) {
        reachedEnd = true;
        break;
      }

      const normalizedRows: NormalizedOrderRow[] = [];
      let stoppedAtBoundary = false;
      let hitLimitMidPage = false;

      for (const row of rawRows) {
        const id = textOrNull(row.id);
        const handedOver = normalizeIsoUtcPreservingPrecision(row.handed_over_at);
        if (!id || !handedOver) continue;
        if (row.delivered_at != null || row.cancelled_at != null) continue;
        const status = textOrNull(row.status);
        if (status !== "handed_over" && status !== "in_transit") continue;

        const rowPos = { handedOverAtIso: handedOver.iso, fulfillmentId: id };
        pageCursor = rowPos;

        if (params.stopAtOrAfter && compareKeyset(rowPos, params.stopAtOrAfter) >= 0) {
          stoppedAtBoundary = true;
          reachedEnd = true;
          break;
        }

        normalizedRows.push({
          id,
          orderId: textOrNull(row.order_id),
          providerKind: textOrNull(row.provider_kind),
          handedOverAtIso: handedOver.iso,
          deliveredAt: null,
        });
      }

      if (normalizedRows.length > 0) {
        const pageIds = normalizedRows.map((row) => row.id);

        const replacementsResult = await client
          .from("commerce_fulfillment_orders")
          .select("replaces_fulfillment_order_id")
          .in("replaces_fulfillment_order_id", pageIds);

        if (replacementsResult.error) {
          throw new Error(
            `carrier_tracking_sweep_replacements_read_failed:${replacementsResult.error.code ?? replacementsResult.error.message ?? "unknown"}`,
          );
        }

        const supersededIds = new Set(
          asArray<ReplacementRow>(replacementsResult.data)
            .map((row) => textOrNull(row.replaces_fulfillment_order_id))
            .filter((id): id is string => id !== null),
        );

        const refsResult = await client
          .from("shipment_external_refs")
          .select("fulfillment_order_id, provider_tracking_id, carrier_kind, provider_kind, updated_at")
          .in("fulfillment_order_id", pageIds)
          .eq("active", true)
          .order("updated_at", { ascending: false });

        if (refsResult.error) {
          throw new Error(
            `carrier_tracking_sweep_tracking_refs_read_failed:${refsResult.error.code ?? refsResult.error.message ?? "unknown"}`,
          );
        }

        const latestRefByFulfillmentId = new Map<
          string,
          { trackingNumber: string; carrierCode: string | null }
        >();
        for (const refRow of asArray<TrackingRefRow>(refsResult.data)) {
          const fulfillmentOrderId = textOrNull(refRow.fulfillment_order_id);
          const trackingNumber = textOrNull(refRow.provider_tracking_id);
          if (!fulfillmentOrderId || !trackingNumber || latestRefByFulfillmentId.has(fulfillmentOrderId)) {
            continue;
          }
          latestRefByFulfillmentId.set(fulfillmentOrderId, {
            trackingNumber,
            carrierCode: textOrNull(refRow.carrier_kind) ?? textOrNull(refRow.provider_kind),
          });
        }

        const unmatchedRows = normalizedRows.filter(
          (row) => !supersededIds.has(row.id) && !latestRefByFulfillmentId.has(row.id),
        );
        const legacyRefByFulfillmentId = await resolveLegacySingleParcelRefs(unmatchedRows);

        for (let i = 0; i < normalizedRows.length; i++) {
          const row = normalizedRows[i]!;
          if (supersededIds.has(row.id)) {
            filteredSuperseded += 1;
            continue;
          }
          const ref = latestRefByFulfillmentId.get(row.id) ?? legacyRefByFulfillmentId.get(row.id);
          if (!ref) {
            filteredUntracked += 1;
            continue;
          }
          const carrierCode = ref.carrierCode ?? row.providerKind;
          if (!carrierCode) {
            filteredUntracked += 1;
            continue;
          }

          candidates.push({
            fulfillmentId: row.id,
            orderId: row.orderId,
            trackingNumber: ref.trackingNumber,
            carrierCode,
            dispatchedAtIso: row.handedOverAtIso,
            deliveredAt: row.deliveredAt,
            superseded: false,
          });
          lastCursor = { handedOverAtIso: row.handedOverAtIso, fulfillmentId: row.id };

          if (candidates.length >= params.limit) {
            if (i < normalizedRows.length - 1) {
              hitLimitMidPage = true;
              reachedEnd = false;
            }
            break;
          }
        }
      }

      if (stoppedAtBoundary) break;
      if (hitLimitMidPage) break;
      if (rawRows.length < pageSize) {
        reachedEnd = true;
        break;
      }
    }

    return {
      candidates,
      pagesUsed,
      reachedEnd,
      filteredSuperseded,
      filteredUntracked,
      lastCursor,
    };
  }

  return {
    readScanCursor,

    getScanStats(): CarrierTrackingSweepScanStats {
      return scanStats;
    },

    computeNextCursor(lastExamined: CarrierTrackingSweepCursor | null): CarrierTrackingSweepScanCursor | null {
      if (scanStats.windowCompleted || !lastExamined) return null;
      if (scanStats.wrappedAround) {
        return lastWrappedCursor;
      }
      return {
        handedOverAtIso: lastExamined.dispatchedAtIso,
        fulfillmentId: lastExamined.fulfillmentId,
      };
    },

    async listCandidates(
      query: CarrierTrackingSweepCandidateQuery,
      cursor?: CarrierTrackingSweepScanCursor | null,
    ): Promise<readonly CarrierTrackingSweepCandidate[]> {
      const afterNorm = normalizeIsoUtcPreservingPrecision(query.dispatchedAfterIso);
      const beforeNorm = normalizeIsoUtcPreservingPrecision(query.dispatchedBeforeIso);
      const afterIso = afterNorm?.iso ?? query.dispatchedAfterIso;
      const beforeIso = beforeNorm?.iso ?? query.dispatchedBeforeIso;

      const cursorNorm = cursor ? normalizeIsoUtcPreservingPrecision(cursor.handedOverAtIso) : null;
      const activeCursor =
        cursor &&
        cursorNorm &&
        compareIsoTimestamps(cursorNorm.iso, afterIso) >= 0 &&
        compareIsoTimestamps(cursorNorm.iso, beforeIso) <= 0
          ? { handedOverAtIso: cursorNorm.iso, fulfillmentId: cursor.fulfillmentId }
          : null;

      lastWrappedCursor = null;

      const forward = await scanSegment({
        afterIso,
        beforeIso,
        seekAfter: activeCursor,
        stopAtOrAfter: null,
        limit: query.limit,
        remainingPages: maxPages,
      });

      let combined = forward.candidates;
      let totalPages = forward.pagesUsed;
      let totalFilteredSuperseded = forward.filteredSuperseded;
      let totalFilteredUntracked = forward.filteredUntracked;
      let wrappedAround = false;
      let windowCompleted = activeCursor === null && forward.reachedEnd;

      if (
        activeCursor !== null &&
        forward.reachedEnd &&
        combined.length < query.limit &&
        totalPages < maxPages
      ) {
        const wrap = await scanSegment({
          afterIso,
          beforeIso,
          seekAfter: null,
          stopAtOrAfter: activeCursor,
          limit: query.limit - combined.length,
          remainingPages: maxPages - totalPages,
        });
        totalPages += wrap.pagesUsed;
        totalFilteredSuperseded += wrap.filteredSuperseded;
        totalFilteredUntracked += wrap.filteredUntracked;

        if (wrap.candidates.length > 0) {
          wrappedAround = true;
          lastWrappedCursor = wrap.lastCursor;
          combined = [...combined, ...wrap.candidates];
        }
        if (wrap.reachedEnd) {
          windowCompleted = true;
        }
      }

      scanStats = {
        pagesScanned: totalPages,
        filteredSuperseded: totalFilteredSuperseded,
        filteredUntracked: totalFilteredUntracked,
        wrappedAround,
        windowCompleted,
      };

      return combined;
    },

    async recordDelivery(record: CarrierTrackingSweepDeliveryRecord): Promise<void> {
      const { error } = await client.rpc("commerce_fulfillment_record_tracking_event", {
        p_idempotency_key: record.idempotencyKey,
        p_fulfillment_order_id: record.fulfillmentId,
        p_status: "delivered",
        p_provider_tracking_id: record.trackingNumber,
        p_raw_event: {
          occurredAt: record.deliveredAtIso,
          carrierCode: record.carrierCode,
          status: record.snapshot.status,
          providerTrackingId: record.snapshot.providerTrackingId ?? null,
        },
        p_actor_user_id: null,
        p_metadata: {
          source: "carrier_tracking_sweep",
          carrierCode: record.carrierCode,
        },
      });
      if (error) {
        throw new Error(
          `rpc_carrier_tracking_arrival:${error.message ?? error.code ?? "unknown"}`,
        );
      }
    },
  };
}
