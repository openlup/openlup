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
  /** Complete parcel set when multiParcel is enabled. */
  readonly trackingNumbers?: readonly string[];
  /** Returned tracking number to its distinct replacement. */
  readonly replacements?: Readonly<Record<string, string>>;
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
  readonly offset?: number;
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
  readonly nextOffset?: number;
  readonly stoppedBy?: "budget" | "circuit";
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
  readonly multiParcel?: boolean;
  readonly buildIdempotencyKey?: (fulfillmentId: string, trackingNumber: string) => string;
  /** Pass back nextOffset when listing a stable page order. */
  readonly offset?: number;
  readonly maxConsecutiveErrors?: number;
  readonly budgetMs?: number;
  readonly clockMs?: () => number;
  /** An unknown status with no checkpoints is a check-in signal only. */
  readonly onSilent?: (event: { kind: "silent"; fulfillmentId: string; trackingNumber: string }) => Promise<void>;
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

/** Bound a read even when the carrier ignores its signal. Never detach a delivery write. */
async function timedRead<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  let rejectTimeout: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    rejectTimeout = () => reject(new Error("carrier_tracking_read_cancelled"));
    signal.addEventListener("abort", rejectTimeout, { once: true });
    if (signal.aborted) rejectTimeout();
  });
  try {
    return await Promise.race([request, cancelled]);
  } finally {
    signal.removeEventListener("abort", rejectTimeout!);
  }
}

// Date.parse normalizes timezone offsets but truncates fractions to milliseconds.
function instant(ms: number, iso?: string) {
  return { ms, tail: iso?.match(/\.(\d+)/u)?.[1].slice(3) ?? "" };
}
type ParcelInstant = ReturnType<typeof instant>;

function compareInstant(left: ParcelInstant, right: ParcelInstant): number {
  if (left.ms !== right.ms) return left.ms - right.ms;
  const length = Math.max(left.tail.length, right.tail.length);
  const a = left.tail.padEnd(length, "0"), b = right.tail.padEnd(length, "0");
  return a === b ? 0 : a < b ? -1 : 1;
}

function completeDelivery(
  snapshots: readonly CarrierTrackingSnapshot[],
  replacements: Readonly<Record<string, string>>,
  dispatched: ParcelInstant,
  now: ParcelInstant,
): CarrierTrackingSnapshot | null {
  const withinWindow = (value: unknown) => {
    const iso = parseTimezoneExplicitIsoTimestamp(value);
    if (!iso) return null;
    const time = instant(Date.parse(iso), iso);
    return compareInstant(time, dispatched) >= 0 && compareInstant(time, now) <= 0 ? time : null;
  };
  const arrivals = new Map<string, ParcelInstant>();
  const returned = new Map<string, ParcelInstant>();
  let latest: CarrierTrackingSnapshot | null = null;
  for (const snapshot of snapshots) {
    const number = snapshot.trackingNumber;
    if (snapshot.status === "delivered") {
      const time = withinWindow(snapshot.deliveredAtIso);
      if (!time) return null;
      arrivals.set(number, time);
      const order = latest ? compareInstant(time, arrivals.get(latest.trackingNumber)!) : 1;
      if (!latest || order > 0 || (order === 0 && number < latest.trackingNumber)) latest = snapshot;
    } else if (snapshot.status === "return_to_sender") {
      for (const point of snapshot.checkpoints) {
        if (point.status !== "return_to_sender") continue;
        const time = withinWindow(point.occurredAtIso);
        if (!time) return null;
        const previous = returned.get(number);
        if (!previous || compareInstant(time, previous) > 0) returned.set(number, time);
      }
      if (!returned.has(number)) return null;
    } else return null;
  }
  const covered = new Set<string>();
  if (Object.keys(replacements).length !== returned.size) return null;
  for (const [number, time] of returned) {
    const next = Object.hasOwn(replacements, number) ? replacements[number] : undefined;
    const arrival = next && arrivals.get(next);
    if (!next || covered.has(next) || !arrival || compareInstant(arrival, time) <= 0) return null;
    covered.add(next);
  }
  return latest;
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
 * Sweeps undelivered parcels in bounded batches, stalest first by default and in
 * listing order when an offset is provided. Uses a generic
 * `CarrierTrackingPort`. Only confirmed `delivered` snapshots with a valid timezone-explicit
 * `deliveredAtIso` trigger `recordDelivery`. Never confirms replacement attestation.
 */
export async function runCarrierTrackingSweep(
  input: RunCarrierTrackingSweepInput,
): Promise<CarrierTrackingSweepResult> {
  if (!input.trackingPort.capabilities.lookupTracking) {
    throw new Error("carrier_tracking_lookup_unsupported");
  }

  const clock = input.clockMs ?? Date.now;
  const budget = input.budgetMs;
  const threshold = input.maxConsecutiveErrors;
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget <= 0 || budget > 2_147_483_647))
    throw new Error("carrier_tracking_invalid_budget");
  if (threshold !== undefined && (!Number.isSafeInteger(threshold) || threshold < 1))
    throw new Error("carrier_tracking_invalid_threshold");
  if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0))
    throw new Error("carrier_tracking_invalid_offset");
  const deadline = budget === undefined ? undefined : clock() + budget;
  const timeout = budget === undefined ? undefined : AbortSignal.timeout(budget);
  const signal = timeout && input.signal ? AbortSignal.any([input.signal, timeout]) : timeout ?? input.signal;
  let consecutiveErrors = 0;
  let stoppedBy: CarrierTrackingSweepResult["stoppedBy"];
  const expired = () => {
    if (deadline !== undefined && (timeout?.aborted || !(clock() < deadline))) stoppedBy ??= "budget";
    return stoppedBy === "budget";
  };
  const stop = () => {
    if (threshold !== undefined && consecutiveErrors >= threshold) stoppedBy ??= "circuit";
    return expired() || Boolean(stoppedBy || input.signal?.aborted);
  };
  const nowMs = resolveNowMs(input.now);
  const window = resolveSweepWindow(input, nowMs);
  const page = expired() ? Promise.resolve([]) : input.listCandidates({
    dispatchedAfterIso: window.dispatchedAfterIso,
    dispatchedBeforeIso: window.dispatchedBeforeIso,
    limit: window.limit,
    ...(input.offset === undefined ? {} : { offset: input.offset }),
  });

  const candidates = timeout ? await timedRead(page, signal!).catch(error => {
    if (!stop()) throw error;
    return [];
  }) : await page;

  let skippedDelivered = 0;
  let skippedSuperseded = 0;
  let errors = 0;
  const anomalies: CarrierTrackingSweepAnomaly[] = [];
  const eligible: PreparedCandidate[] = [];

  const emitAnomaly = async (anomaly: CarrierTrackingSweepAnomaly): Promise<void> => {
    if (expired()) return;
    anomalies.push(anomaly);
    if (!input.recordAnomaly) return;
    try {
      await input.recordAnomaly(anomaly);
    } catch {
      // Anomaly-sink persistence failure must not abort or corrupt sweep counts.
    }
  };

  const prepare = (candidate: CarrierTrackingSweepCandidate): PreparedCandidate | CarrierTrackingSweepAnomaly | null => {
    if (candidate.deliveredAt != null) {
      skippedDelivered += 1;
      return null;
    }
    if (candidate.superseded === true) {
      skippedSuperseded += 1;
      return null;
    }

    const fulfillmentId = candidate.fulfillmentId.trim();
    const trackingNumber = (input.multiParcel ? candidate.trackingNumbers?.[0] : candidate.trackingNumber)?.trim() ?? "";
    const carrierCode = candidate.carrierCode?.trim() ?? "";
    if (!fulfillmentId || !trackingNumber || !carrierCode) {
      return null;
    }

    const validDispatchedAtIso = parseTimezoneExplicitIsoTimestamp(candidate.dispatchedAtIso);
    const dispatchedMs = validDispatchedAtIso ? Date.parse(validDispatchedAtIso) : Number.NaN;
    if (!validDispatchedAtIso || !Number.isFinite(dispatchedMs)) {
      errors += 1;
      return {
        kind: "invalid_dispatched_at",
        fulfillmentId,
        orderId: candidate.orderId ?? null,
        trackingNumber,
        carrierCode,
        message: "Candidate parcel has an invalid or missing-timezone dispatchedAtIso timestamp.",
      };
    }
    if (dispatchedMs > window.dispatchedBeforeMs || dispatchedMs < window.dispatchedAfterMs) {
      return null;
    }

    const parsedCheckedMs = candidate.lastCheckedAtIso ? Date.parse(candidate.lastCheckedAtIso) : Number.NaN;
    return {
      candidate,
      fulfillmentId,
      trackingNumber,
      carrierCode,
      dispatchedAtIso: validDispatchedAtIso,
      dispatchedMs,
      lastCheckedMs: Number.isFinite(parsedCheckedMs) ? parsedCheckedMs : null,
    };
  };

  if (input.offset === undefined) {
    for (const candidate of candidates) {
      if (expired()) break;
      const row = prepare(candidate);
      if (row && "kind" in row) await emitAnomaly(row);
      else if (row) eligible.push(row);
    }
    eligible.sort(compareStalestOldestFirst);
  }
  const count = Math.min(window.limit, input.offset === undefined ? eligible.length : candidates.length);

  let consumed = 0;
  let examined = 0;
  let deliveredRecorded = 0;
  let returnToSenderObserved = 0;
  let exceptionObserved = 0;
  let stillInTransit = 0;
  let lastExamined: CarrierTrackingSweepCursor | null = null;

  while (consumed < count) {
    if (stop()) break;
    const item = input.offset === undefined ? eligible[consumed] : prepare(candidates[consumed]);
    consumed += 1;
    if (!item) continue;
    if ("kind" in item) {
      await emitAnomaly(item);
      continue;
    }
    examined += 1;
    lastExamined = {
      fulfillmentId: item.fulfillmentId,
      dispatchedAtIso: item.dispatchedAtIso,
    };

    const { candidate, fulfillmentId, carrierCode } = item;
    const orderId = candidate.orderId ?? null;
    const numbers = input.multiParcel ? candidate.trackingNumbers!.map(number => number.trim()) : [item.trackingNumber];
    if (numbers.some(number => !number) || new Set(numbers).size !== numbers.length) {
      errors += 1;
      continue;
    }
    const snapshots: CarrierTrackingSnapshot[] = [];
    for (const trackingNumber of numbers) {
      if (stop()) break;
      try {
        const request = input.trackingPort.lookupTracking({
          trackingNumber, carrierCode, signal,
          providerTrackingId: input.multiParcel ? undefined : candidate.providerTrackingId?.trim() || undefined,
        });
        const lookup = timeout ? await timedRead(request, signal!) : await request;
        if (deadline !== undefined && stop()) break;
        if (!lookup.ok) {
          errors += 1;
          consecutiveErrors += 1;
          await emitAnomaly({ kind: "lookup_failure", fulfillmentId, orderId, trackingNumber, carrierCode,
            failureReason: lookup.reason, retryable: lookup.retryable, message: lookup.message });
          break;
        }
        const parcel = lookup.snapshot;
        if (input.multiParcel && (parcel.trackingNumber !== trackingNumber || parcel.carrierCode !== carrierCode))
          throw new Error("carrier_tracking_identity_mismatch");
        consecutiveErrors = 0;
        snapshots.push(parcel);
        if (input.onSilent && parcel.status === "unknown" && parcel.checkpoints.length === 0 && !expired()) {
          try { await input.onSilent({ kind: "silent", fulfillmentId, trackingNumber }); }
          catch { errors += 1; }
        }
      } catch (err) {
        if (deadline !== undefined && stop()) break;
        errors += 1;
        consecutiveErrors += 1;
        await emitAnomaly({ kind: "lookup_error", fulfillmentId, orderId, trackingNumber, carrierCode, message: safeErrorMessage(err) });
        break;
      }
    }
    if (snapshots.length !== numbers.length || ((deadline !== undefined || input.multiParcel) && stop())) continue;
    const snapshot = input.multiParcel
      ? completeDelivery(snapshots, candidate.replacements ?? {}, instant(item.dispatchedMs, item.dispatchedAtIso),
        instant(nowMs, typeof input.now === "string" ? input.now : undefined))
      : snapshots[0];
    if (!snapshot) {
      const outstanding = snapshots.find(parcel => parcel.status !== "delivered");
      if (outstanding?.status === "return_to_sender") {
        returnToSenderObserved += 1;
        await emitAnomaly({ kind: "return_to_sender", fulfillmentId, orderId, trackingNumber: outstanding.trackingNumber,
          carrierCode, status: outstanding.status, message: "Parcel group incomplete after return." });
      } else if (outstanding?.status === "exception" || outstanding?.status === "expired") {
        exceptionObserved += 1;
        await emitAnomaly({ kind: outstanding.status, fulfillmentId, orderId, trackingNumber: outstanding.trackingNumber,
          carrierCode, status: outstanding.status, message: latestCheckpointMessage(outstanding) ?? "Parcel group incomplete." });
      } else if (outstanding) stillInTransit += 1;
      else errors += 1;
      continue;
    }
    const trackingNumber = input.multiParcel ? snapshot.trackingNumber : item.trackingNumber;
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
        if (expired()) break;
        const idempotencyKey = (input.buildIdempotencyKey ?? buildCarrierTrackingDeliveredIdempotencyKey)(fulfillmentId, trackingNumber);
        if (!idempotencyKey.trim()) throw new Error("carrier_tracking_empty_delivery_key");
        if (expired()) break;
        await input.recordDelivery({
          fulfillmentId,
          orderId,
          trackingNumber,
          carrierCode,
          deliveredAtIso,
          idempotencyKey,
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

  const interrupted = stop();
  return {
    ...(stoppedBy ? { stoppedBy } : {}),
    ...(input.offset === undefined ? {} : { nextOffset: interrupted ? input.offset + consumed
      : candidates.length < window.limit ? 0 : input.offset + window.limit }),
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
