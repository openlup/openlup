import type {
  CarrierTrackingFailureReason,
  CarrierTrackingPort,
  CarrierTrackingSnapshot,
  CarrierTrackingStatus,
} from "./contracts/carrierTracking.js";

// settings-candidate: excluded (runtime operational sweep safety default overridden via RunCarrierTrackingSweepInput; not a merchant storefront policy setting)
export const DEFAULT_CARRIER_TRACKING_SWEEP_MIN_TRANSIT_HOURS = 24;
// settings-candidate: excluded (runtime operational sweep safety default overridden via RunCarrierTrackingSweepInput; not a merchant storefront policy setting)
export const DEFAULT_CARRIER_TRACKING_SWEEP_MAX_AGE_DAYS = 45;
// settings-candidate: excluded (runtime operational sweep safety default overridden via RunCarrierTrackingSweepInput; not a merchant storefront policy setting)
export const DEFAULT_CARRIER_TRACKING_SWEEP_BATCH_LIMIT = 50;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const TIMEZONE_EXPLICIT_ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

export interface CarrierTrackingSweepCandidate {
  readonly fulfillmentId: string;
  readonly orderId?: string | null;
  readonly trackingNumber: string | null | undefined;
  readonly carrierCode: string | null | undefined;
  readonly providerTrackingId?: string | null;
  readonly dispatchedAtIso: string;
  readonly lastCheckedAtIso?: string | null;
  readonly deliveredAt?: string | null;
  readonly superseded?: boolean;
}

export interface CarrierTrackingSweepCandidateQuery {
  readonly dispatchedAfterIso: string;
  readonly dispatchedBeforeIso: string;
  readonly limit: number;
}

export interface CarrierTrackingSweepDeliveryRecord {
  readonly fulfillmentId: string;
  readonly orderId: string | null;
  readonly trackingNumber: string;
  readonly carrierCode: string;
  readonly deliveredAtIso: string;
  readonly idempotencyKey: string;
  readonly snapshot: CarrierTrackingSnapshot;
}

export type CarrierTrackingSweepAnomalyKind =
  | "return_to_sender"
  | "exception"
  | "expired"
  | "unknown"
  | "invalid_delivered_timestamp"
  | "lookup_failure"
  | "lookup_error"
  | "record_delivery_error"
  | "invalid_dispatched_at";

export interface CarrierTrackingSweepAnomaly {
  readonly kind: CarrierTrackingSweepAnomalyKind;
  readonly fulfillmentId: string;
  readonly orderId: string | null;
  readonly trackingNumber: string | null;
  readonly carrierCode: string | null;
  readonly status?: CarrierTrackingStatus;
  readonly failureReason?: CarrierTrackingFailureReason;
  readonly retryable?: boolean;
  readonly message: string;
}

export interface CarrierTrackingSweepCursor {
  readonly fulfillmentId: string;
  readonly dispatchedAtIso: string;
}

export interface CarrierTrackingSweepResult {
  readonly examined: number;
  readonly deliveredRecorded: number;
  readonly returnToSenderObserved: number;
  readonly exceptionObserved: number;
  readonly stillInTransit: number;
  readonly skippedDelivered: number;
  readonly skippedSuperseded: number;
  readonly errors: number;
  readonly anomalies: readonly CarrierTrackingSweepAnomaly[];
  readonly lastExamined: CarrierTrackingSweepCursor | null;
}

export interface RunCarrierTrackingSweepInput {
  readonly trackingPort: CarrierTrackingPort;
  readonly listCandidates: (
    query: CarrierTrackingSweepCandidateQuery,
  ) => Promise<readonly CarrierTrackingSweepCandidate[]>;
  /**
   * Persist confirmed parcel arrival evidence only.
   * Callers must never bind operator replacement attestation here.
   */
  readonly recordDelivery: (record: CarrierTrackingSweepDeliveryRecord) => Promise<void>;
  readonly recordAnomaly?: (anomaly: CarrierTrackingSweepAnomaly) => Promise<void>;
  readonly now?: Date | string;
  readonly minTransitHours?: number;
  readonly maxAgeDays?: number;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/**
 * Builds the deterministic per-parcel idempotency key for confirmed arrival records.
 */
export function buildCarrierTrackingDeliveredIdempotencyKey(
  fulfillmentId: string,
  trackingNumber: string,
): string {
  return `carrier-tracking-sweep:${fulfillmentId.trim()}:${trackingNumber.trim()}:delivered`;
}

/**
 * Validates that a value is a real calendar ISO-8601 timestamp with an explicit timezone (`Z` or `±HH:MM`).
 */
export function parseTimezoneExplicitIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = TIMEZONE_EXPLICIT_ISO_PATTERN.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] ? Number(match[8]) : 0;
  const offsetMinute = match[9] ? Number(match[9]) : 0;

  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59 ||
    offsetHour > 23 || offsetMinute > 59
  ) {
    return null;
  }

  // Reject silent calendar rollovers such as 2026-02-30T00:00:00Z.
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) ? trimmed : null;
}

function resolveNowMs(now: Date | string | undefined): number {
  if (now === undefined) return Date.now();
  const ms = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(ms)) {
    throw new Error("carrier_tracking_sweep_invalid_now");
  }
  return ms;
}

function resolveSweepWindow(input: RunCarrierTrackingSweepInput, nowMs: number) {
  const minTransitHours = input.minTransitHours ?? DEFAULT_CARRIER_TRACKING_SWEEP_MIN_TRANSIT_HOURS;
  const maxAgeDays = input.maxAgeDays ?? DEFAULT_CARRIER_TRACKING_SWEEP_MAX_AGE_DAYS;
  const rawLimit = input.limit ?? DEFAULT_CARRIER_TRACKING_SWEEP_BATCH_LIMIT;

  if (!Number.isFinite(minTransitHours) || minTransitHours < 0) {
    throw new Error("carrier_tracking_sweep_invalid_min_transit_hours");
  }
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0 || maxAgeDays * 24 < minTransitHours) {
    throw new Error("carrier_tracking_sweep_invalid_max_age_days");
  }
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    throw new Error("carrier_tracking_sweep_invalid_limit");
  }

  const limit = Math.floor(rawLimit);
  const dispatchedBeforeMs = nowMs - minTransitHours * HOUR_MS;
  const dispatchedAfterMs = nowMs - maxAgeDays * DAY_MS;

  return {
    limit,
    dispatchedBeforeMs,
    dispatchedAfterMs,
    dispatchedBeforeIso: new Date(dispatchedBeforeMs).toISOString(),
    dispatchedAfterIso: new Date(dispatchedAfterMs).toISOString(),
  };
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.trim().slice(0, 240) || "unexpected_error";
}

function latestCheckpointMessage(snapshot: CarrierTrackingSnapshot): string | null {
  if (snapshot.checkpoints.length === 0) return null;
  const latest = snapshot.checkpoints[snapshot.checkpoints.length - 1];
  const msg = latest?.message?.trim();
  return msg && msg.length > 0 ? msg : null;
}

interface PreparedCandidate {
  readonly candidate: CarrierTrackingSweepCandidate;
  readonly fulfillmentId: string;
  readonly trackingNumber: string;
  readonly carrierCode: string;
  readonly dispatchedAtIso: string;
  readonly dispatchedMs: number;
  readonly lastCheckedMs: number | null;
}

function compareStalestOldestFirst(a: PreparedCandidate, b: PreparedCandidate): number {
  if (a.lastCheckedMs === null && b.lastCheckedMs !== null) return -1;
  if (a.lastCheckedMs !== null && b.lastCheckedMs === null) return 1;
  if (a.lastCheckedMs !== null && b.lastCheckedMs !== null && a.lastCheckedMs !== b.lastCheckedMs) {
    return a.lastCheckedMs - b.lastCheckedMs;
  }
  if (a.dispatchedMs !== b.dispatchedMs) {
    return a.dispatchedMs - b.dispatchedMs;
  }
  return a.fulfillmentId < b.fulfillmentId ? -1 : a.fulfillmentId > b.fulfillmentId ? 1 : 0;
}

/**
 * Sweeps undelivered parcels in bounded oldest/stalest-first batches using a generic
 * `CarrierTrackingPort`. Only confirmed `delivered` snapshots with a valid timezone-explicit
 * `deliveredAtIso` trigger `recordDelivery`. Never confirms replacement attestation.
 */
export async function runCarrierTrackingSweep(
  input: RunCarrierTrackingSweepInput,
): Promise<CarrierTrackingSweepResult> {
  if (!input.trackingPort.capabilities.lookupTracking) {
    throw new Error("carrier_tracking_lookup_unsupported");
  }

  const nowMs = resolveNowMs(input.now);
  const window = resolveSweepWindow(input, nowMs);
  const candidates = await input.listCandidates({
    dispatchedAfterIso: window.dispatchedAfterIso,
    dispatchedBeforeIso: window.dispatchedBeforeIso,
    limit: window.limit,
  });

  let skippedDelivered = 0;
  let skippedSuperseded = 0;
  let errors = 0;
  const anomalies: CarrierTrackingSweepAnomaly[] = [];
  const eligible: PreparedCandidate[] = [];

  const emitAnomaly = async (anomaly: CarrierTrackingSweepAnomaly): Promise<void> => {
    anomalies.push(anomaly);
    if (!input.recordAnomaly) return;
    try {
      await input.recordAnomaly(anomaly);
    } catch {
      // Anomaly-sink persistence failure must not abort or corrupt sweep counts.
    }
  };

  for (const candidate of candidates) {
    if (candidate.deliveredAt != null) {
      skippedDelivered += 1;
      continue;
    }
    if (candidate.superseded === true) {
      skippedSuperseded += 1;
      continue;
    }

    const fulfillmentId = candidate.fulfillmentId.trim();
    const trackingNumber = candidate.trackingNumber?.trim() ?? "";
    const carrierCode = candidate.carrierCode?.trim() ?? "";
    if (!fulfillmentId || !trackingNumber || !carrierCode) {
      continue;
    }

    const validDispatchedAtIso = parseTimezoneExplicitIsoTimestamp(candidate.dispatchedAtIso);
    const dispatchedMs = validDispatchedAtIso ? Date.parse(validDispatchedAtIso) : Number.NaN;
    if (!validDispatchedAtIso || !Number.isFinite(dispatchedMs)) {
      errors += 1;
      await emitAnomaly({
        kind: "invalid_dispatched_at",
        fulfillmentId,
        orderId: candidate.orderId ?? null,
        trackingNumber,
        carrierCode,
        message: "Candidate parcel has an invalid or missing-timezone dispatchedAtIso timestamp.",
      });
      continue;
    }
    if (dispatchedMs > window.dispatchedBeforeMs || dispatchedMs < window.dispatchedAfterMs) {
      continue;
    }

    const parsedCheckedMs = candidate.lastCheckedAtIso ? Date.parse(candidate.lastCheckedAtIso) : Number.NaN;
    eligible.push({
      candidate,
      fulfillmentId,
      trackingNumber,
      carrierCode,
      dispatchedAtIso: validDispatchedAtIso,
      dispatchedMs,
      lastCheckedMs: Number.isFinite(parsedCheckedMs) ? parsedCheckedMs : null,
    });
  }

  eligible.sort(compareStalestOldestFirst);
  const batch = eligible.slice(0, window.limit);

  let examined = 0;
  let deliveredRecorded = 0;
  let returnToSenderObserved = 0;
  let exceptionObserved = 0;
  let stillInTransit = 0;
  let lastExamined: CarrierTrackingSweepCursor | null = null;

  for (const item of batch) {
    if (input.signal?.aborted) break;
    examined += 1;
    lastExamined = {
      fulfillmentId: item.fulfillmentId,
      dispatchedAtIso: item.dispatchedAtIso,
    };

    const { candidate, fulfillmentId, trackingNumber, carrierCode } = item;
    const orderId = candidate.orderId ?? null;

    let lookupResult;
    try {
      lookupResult = await input.trackingPort.lookupTracking({
        trackingNumber,
        carrierCode,
        providerTrackingId: candidate.providerTrackingId?.trim() || undefined,
        signal: input.signal,
      });
    } catch (err) {
      errors += 1;
      await emitAnomaly({
        kind: "lookup_error",
        fulfillmentId,
        orderId,
        trackingNumber,
        carrierCode,
        message: safeErrorMessage(err),
      });
      continue;
    }

    if (!lookupResult.ok) {
      errors += 1;
      await emitAnomaly({
        kind: "lookup_failure",
        fulfillmentId,
        orderId,
        trackingNumber,
        carrierCode,
        failureReason: lookupResult.reason,
        retryable: lookupResult.retryable,
        message: lookupResult.message,
      });
      continue;
    }

    const { snapshot } = lookupResult;
    if (snapshot.status === "delivered") {
      const deliveredAtIso = parseTimezoneExplicitIsoTimestamp(snapshot.deliveredAtIso);
      if (!deliveredAtIso) {
        errors += 1;
        await emitAnomaly({
          kind: "invalid_delivered_timestamp",
          fulfillmentId,
          orderId,
          trackingNumber,
          carrierCode,
          status: snapshot.status,
          message: "Carrier reported delivered without a valid timezone-explicit deliveredAtIso timestamp.",
        });
        continue;
      }

      try {
        await input.recordDelivery({
          fulfillmentId,
          orderId,
          trackingNumber,
          carrierCode,
          deliveredAtIso,
          idempotencyKey: buildCarrierTrackingDeliveredIdempotencyKey(fulfillmentId, trackingNumber),
          snapshot,
        });
        deliveredRecorded += 1;
      } catch (err) {
        errors += 1;
        await emitAnomaly({
          kind: "record_delivery_error",
          fulfillmentId,
          orderId,
          trackingNumber,
          carrierCode,
          status: snapshot.status,
          message: safeErrorMessage(err),
        });
      }
      continue;
    }

    if (snapshot.status === "return_to_sender") {
      returnToSenderObserved += 1;
      await emitAnomaly({
        kind: "return_to_sender",
        fulfillmentId,
        orderId,
        trackingNumber,
        carrierCode,
        status: snapshot.status,
        message: latestCheckpointMessage(snapshot) ?? "Carrier reported parcel returning to sender.",
      });
      continue;
    }

    if (snapshot.status === "exception" || snapshot.status === "expired") {
      exceptionObserved += 1;
      await emitAnomaly({
        kind: snapshot.status,
        fulfillmentId,
        orderId,
        trackingNumber,
        carrierCode,
        status: snapshot.status,
        message:
          latestCheckpointMessage(snapshot) ??
          (snapshot.status === "expired"
            ? "Carrier reported tracking reference expired."
            : "Carrier reported parcel delivery exception."),
      });
      continue;
    }

    stillInTransit += 1;
    if (snapshot.status === "unknown") {
      await emitAnomaly({
        kind: "unknown",
        fulfillmentId,
        orderId,
        trackingNumber,
        carrierCode,
        status: snapshot.status,
        message: latestCheckpointMessage(snapshot) ?? "Carrier reported unknown tracking status.",
      });
    }
  }

  return {
    examined,
    deliveredRecorded,
    returnToSenderObserved,
    exceptionObserved,
    stillInTransit,
    skippedDelivered,
    skippedSuperseded,
    errors,
    anomalies,
    lastExamined,
  };
}
