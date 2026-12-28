import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  buildCarrierTrackingDeliveredIdempotencyKey,
  DEFAULT_CARRIER_TRACKING_SWEEP_BATCH_LIMIT,
  DEFAULT_CARRIER_TRACKING_SWEEP_MAX_AGE_DAYS,
  DEFAULT_CARRIER_TRACKING_SWEEP_MIN_TRANSIT_HOURS,
  parseTimezoneExplicitIsoTimestamp,
  runCarrierTrackingSweep,
  type CarrierTrackingPort,
  type CarrierTrackingResult,
  type CarrierTrackingSnapshot,
  type CarrierTrackingStatus,
  type CarrierTrackingSweepAnomaly,
  type CarrierTrackingSweepCandidate,
  type CarrierTrackingSweepDeliveryRecord,
} from "../../src/shipping/index.js";

const NOW_ISO = "2024-06-20T12:00:00Z";

function createStubTrackingPort(
  handler: (trackingNumber: string, carrierCode?: string) => Promise<CarrierTrackingResult> | CarrierTrackingResult,
  options?: { lookupTracking?: boolean },
): CarrierTrackingPort {
  return {
    providerKind: "synthetic_carrier_tracker",
    capabilities: {
      registerTracking: false,
      lookupTracking: options?.lookupTracking ?? true,
      webhookNormalization: false,
    },
    async lookupTracking(request) {
      return handler(request.trackingNumber, request.carrierCode);
    },
  };
}

function makeSnapshot(
  trackingNumber: string,
  status: CarrierTrackingStatus,
  overrides: Partial<CarrierTrackingSnapshot> = {},
): CarrierTrackingSnapshot {
  return {
    trackingNumber,
    carrierCode: "parcel_post",
    status,
    checkpoints: [
      {
        occurredAtIso: "2024-06-18T10:00:00Z",
        status,
        message: `Status ${status}`,
      },
    ],
    ...overrides,
  };
}

describe("carrierTrackingSweep", () => {
  it("builds deterministic per-parcel delivery idempotency keys", () => {
    expect(buildCarrierTrackingDeliveredIdempotencyKey("ful-123", "TRK-999")).toBe(
      "carrier-tracking-sweep:ful-123:TRK-999:delivered",
    );
    expect(buildCarrierTrackingDeliveredIdempotencyKey("  ful-123 ", " TRK-999  ")).toBe(
      "carrier-tracking-sweep:ful-123:TRK-999:delivered",
    );
  });

  it("validates timezone-explicit ISO-8601 timestamps strictly", () => {
    expect(parseTimezoneExplicitIsoTimestamp("2024-06-19T14:30:00Z")).toBe("2024-06-19T14:30:00Z");
    expect(parseTimezoneExplicitIsoTimestamp("2024-06-19T15:30:00.250+01:00")).toBe(
      "2024-06-19T15:30:00.250+01:00",
    );
    expect(parseTimezoneExplicitIsoTimestamp(undefined)).toBeNull();
    expect(parseTimezoneExplicitIsoTimestamp("")).toBeNull();
    expect(parseTimezoneExplicitIsoTimestamp("not-a-date")).toBeNull();
    expect(parseTimezoneExplicitIsoTimestamp("2024-06-19T14:30:00")).toBeNull();
    expect(parseTimezoneExplicitIsoTimestamp("2024-02-30T14:30:00Z")).toBeNull();
    expect(parseTimezoneExplicitIsoTimestamp("2024-13-01T14:30:00Z")).toBeNull();
  });

  it("enforces the default age window (24h..45d) and passes window bounds to listCandidates", async () => {
    expect(DEFAULT_CARRIER_TRACKING_SWEEP_MIN_TRANSIT_HOURS).toBe(24);
    expect(DEFAULT_CARRIER_TRACKING_SWEEP_MAX_AGE_DAYS).toBe(45);
    expect(DEFAULT_CARRIER_TRACKING_SWEEP_BATCH_LIMIT).toBe(50);

    const lookedUp: string[] = [];
    const listCandidates = vi.fn(async () => [
      {
        fulfillmentId: "too-young",
        trackingNumber: "TRK-YOUNG",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-06-19T13:00:00Z", // 23h old
      },
      {
        fulfillmentId: "too-old",
        trackingNumber: "TRK-OLD",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-05-05T12:00:00Z", // 46d old
      },
      {
        fulfillmentId: "in-window",
        trackingNumber: "TRK-OK",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-06-19T12:00:00Z", // exactly 24h old
      },
    ]);

    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      trackingPort: createStubTrackingPort((trk) => {
        lookedUp.push(trk);
        return { ok: true, snapshot: makeSnapshot(trk, "in_transit") };
      }),
      listCandidates,
      recordDelivery: vi.fn(),
    });

    expect(listCandidates).toHaveBeenCalledWith({
      dispatchedAfterIso: "2024-05-06T12:00:00.000Z",
      dispatchedBeforeIso: "2024-06-19T12:00:00.000Z",
      limit: 50,
    });
    expect(lookedUp).toEqual(["TRK-OK"]);
    expect(result).toMatchObject({
      examined: 1,
      deliveredRecorded: 0,
      stillInTransit: 1,
      errors: 0,
    });
  });

  it("processes stalest and oldest parcels first within the bounded batch limit", async () => {
    const lookedUp: string[] = [];
    const candidates: CarrierTrackingSweepCandidate[] = [
      {
        fulfillmentId: "checked-recently",
        trackingNumber: "TRK-RECENT",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-06-10T00:00:00Z",
        lastCheckedAtIso: "2024-06-19T10:00:00Z",
      },
      {
        fulfillmentId: "never-checked-newer",
        trackingNumber: "TRK-NEVER-NEW",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-06-15T00:00:00Z",
        lastCheckedAtIso: null,
      },
      {
        fulfillmentId: "never-checked-oldest",
        trackingNumber: "TRK-NEVER-OLD",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-06-05T00:00:00Z",
      },
      {
        fulfillmentId: "checked-earlier",
        trackingNumber: "TRK-EARLIER",
        carrierCode: "parcel_post",
        dispatchedAtIso: "2024-06-08T00:00:00Z",
        lastCheckedAtIso: "2024-06-18T10:00:00Z",
      },
    ];

    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      limit: 3,
      trackingPort: createStubTrackingPort((trk) => {
        lookedUp.push(trk);
        return { ok: true, snapshot: makeSnapshot(trk, "in_transit") };
      }),
      listCandidates: async () => candidates,
      recordDelivery: vi.fn(),
    });

    expect(lookedUp).toEqual(["TRK-NEVER-OLD", "TRK-NEVER-NEW", "TRK-EARLIER"]);
    expect(result.examined).toBe(3);
    expect(result.stillInTransit).toBe(3);
  });

  it("skips already-delivered, superseded, and blank-tracking/carrier candidates without lookup", async () => {
    const lookedUp: string[] = [];
    const recordDelivery = vi.fn();

    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      trackingPort: createStubTrackingPort((trk) => {
        lookedUp.push(trk);
        return {
          ok: true,
          snapshot: makeSnapshot(trk, "delivered", { deliveredAtIso: "2024-06-19T08:00:00Z" }),
        };
      }),
      listCandidates: async () => [
        {
          fulfillmentId: "already-delivered",
          trackingNumber: "TRK-DELIVERED",
          carrierCode: "parcel_post",
          dispatchedAtIso: "2024-06-12T10:00:00Z",
          deliveredAt: "2024-06-15T10:00:00Z",
        },
        {
          fulfillmentId: "superseded-parcel",
          trackingNumber: "TRK-SUPERSEDED",
          carrierCode: "parcel_post",
          dispatchedAtIso: "2024-06-12T10:00:00Z",
          superseded: true,
        },
        {
          fulfillmentId: "blank-tracking",
          trackingNumber: "   ",
          carrierCode: "parcel_post",
          dispatchedAtIso: "2024-06-12T10:00:00Z",
        },
        {
          fulfillmentId: "missing-carrier",
          trackingNumber: "TRK-NO-CARRIER",
          carrierCode: null,
          dispatchedAtIso: "2024-06-12T10:00:00Z",
        },
        {
          fulfillmentId: "eligible-1",
          orderId: "ord-1",
          trackingNumber: " TRK-VALID ",
          carrierCode: " parcel_post ",
          dispatchedAtIso: "2024-06-12T10:00:00Z",
        },
      ],
      recordDelivery,
    });

    expect(lookedUp).toEqual(["TRK-VALID"]);
    expect(recordDelivery).toHaveBeenCalledTimes(1);
    expect(recordDelivery).toHaveBeenCalledWith(
      expect.objectContaining<Partial<CarrierTrackingSweepDeliveryRecord>>({
        fulfillmentId: "eligible-1",
        orderId: "ord-1",
        trackingNumber: "TRK-VALID",
        carrierCode: "parcel_post",
        deliveredAtIso: "2024-06-19T08:00:00Z",
        idempotencyKey: "carrier-tracking-sweep:eligible-1:TRK-VALID:delivered",
      }),
    );
    expect(result).toMatchObject({
      examined: 1,
      deliveredRecorded: 1,
      skippedDelivered: 1,
      skippedSuperseded: 1,
      errors: 0,
    });
  });

  it("refuses delivered snapshots missing or carrying invalid deliveredAtIso without fabricating delivered_at", async () => {
    const recordDelivery = vi.fn();
    const recordedAnomalies: CarrierTrackingSweepAnomaly[] = [];

    const badTimestamps: Array<string | undefined> = [
      undefined,
      "",
      "not-a-timestamp",
      "2024-06-19T09:00:00", // missing timezone
      "2024-02-30T09:00:00Z", // invalid calendar date
    ];

    const candidates: CarrierTrackingSweepCandidate[] = badTimestamps.map((ts, index) => ({
      fulfillmentId: `ful-${index}`,
      trackingNumber: `TRK-${index}`,
      carrierCode: "parcel_post",
      dispatchedAtIso: "2024-06-12T10:00:00Z",
    }));

    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      trackingPort: createStubTrackingPort((trk) => {
        const index = Number(trk.split("-")[1]);
        return {
          ok: true,
          snapshot: makeSnapshot(trk, "delivered", { deliveredAtIso: badTimestamps[index] }),
        };
      }),
      listCandidates: async () => candidates,
      recordDelivery,
      recordAnomaly: async (anomaly) => {
        recordedAnomalies.push(anomaly);
      },
    });

    expect(recordDelivery).not.toHaveBeenCalled();
    expect(result.examined).toBe(badTimestamps.length);
    expect(result.deliveredRecorded).toBe(0);
    expect(result.errors).toBe(badTimestamps.length);
    expect(result.anomalies).toHaveLength(badTimestamps.length);
    expect(recordedAnomalies).toHaveLength(badTimestamps.length);
    for (const anomaly of result.anomalies) {
      expect(anomaly.kind).toBe("invalid_delivered_timestamp");
      expect(anomaly.status).toBe("delivered");
    }
  });

  it("never treats non-delivered statuses as delivered and records structured counts and anomalies", async () => {
    const nonDeliveredStatuses: readonly CarrierTrackingStatus[] = [
      "return_to_sender",
      "exception",
      "expired",
      "unknown",
      "in_transit",
      "out_for_delivery",
      "available_for_pickup",
      "delivery_attempted",
      "pre_transit",
    ];

    const recordDelivery = vi.fn();
    const recordedAnomalies: CarrierTrackingSweepAnomaly[] = [];

    const candidates: CarrierTrackingSweepCandidate[] = nonDeliveredStatuses.map((status, index) => ({
      fulfillmentId: `ful-${status}`,
      orderId: `ord-${index}`,
      trackingNumber: `TRK-${status}`,
      carrierCode: "parcel_post",
      dispatchedAtIso: new Date(Date.parse("2024-06-10T10:00:00Z") + index * 60_000).toISOString(),
    }));

    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      trackingPort: createStubTrackingPort((trk) => {
        const status = trk.slice(4) as CarrierTrackingStatus;
        // Even if a buggy carrier snapshot includes a deliveredAtIso on a non-delivered status,
        // the sweep must refuse to treat it as delivered.
        return {
          ok: true,
          snapshot: makeSnapshot(trk, status, { deliveredAtIso: "2024-06-18T10:00:00Z" }),
        };
      }),
      listCandidates: async () => candidates,
      recordDelivery,
      recordAnomaly: async (anomaly) => {
        recordedAnomalies.push(anomaly);
      },
    });

    expect(recordDelivery).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      examined: 9,
      deliveredRecorded: 0,
      returnToSenderObserved: 1,
      exceptionObserved: 2, // exception + expired
      stillInTransit: 6, // unknown + in_transit + out_for_delivery + available_for_pickup + delivery_attempted + pre_transit
      skippedDelivered: 0,
      skippedSuperseded: 0,
      errors: 0,
    });
    expect(recordedAnomalies.map((a) => a.kind)).toEqual([
      "return_to_sender",
      "exception",
      "expired",
      "unknown",
    ]);
    expect(result.anomalies).toEqual(recordedAnomalies);
  });

  it("isolates per-parcel lookup failures and recordDelivery errors across a batch", async () => {
    const recordDelivery = vi.fn(async (record: CarrierTrackingSweepDeliveryRecord) => {
      if (record.fulfillmentId === "ful-write-err") {
        throw new Error("db write conflict");
      }
    });

    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      trackingPort: createStubTrackingPort((trk) => {
        if (trk === "TRK-FAIL") {
          return { ok: false, reason: "rate_limited", retryable: true, message: "Too many requests" };
        }
        if (trk === "TRK-THROW") {
          throw new Error("socket hang up");
        }
        return {
          ok: true,
          snapshot: makeSnapshot(trk, "delivered", { deliveredAtIso: "2024-06-19T10:00:00Z" }),
        };
      }),
      listCandidates: async () => [
        { fulfillmentId: "ful-fail", trackingNumber: "TRK-FAIL", carrierCode: "parcel_post", dispatchedAtIso: "2024-06-10T00:00:00Z" },
        { fulfillmentId: "ful-throw", trackingNumber: "TRK-THROW", carrierCode: "parcel_post", dispatchedAtIso: "2024-06-11T00:00:00Z" },
        { fulfillmentId: "ful-write-err", trackingNumber: "TRK-WRITE-ERR", carrierCode: "parcel_post", dispatchedAtIso: "2024-06-12T00:00:00Z" },
        { fulfillmentId: "ful-ok", trackingNumber: "TRK-OK", carrierCode: "parcel_post", dispatchedAtIso: "2024-06-13T00:00:00Z" },
      ],
      recordDelivery,
    });

    expect(result).toMatchObject({
      examined: 4,
      deliveredRecorded: 1,
      errors: 3,
    });
    expect(result.anomalies.map((a) => a.kind)).toEqual([
      "lookup_failure",
      "lookup_error",
      "record_delivery_error",
    ]);
  });

  it("refuses to run when trackingPort does not declare lookupTracking capability", async () => {
    await expect(
      runCarrierTrackingSweep({
        now: NOW_ISO,
        trackingPort: createStubTrackingPort(
          () => ({ ok: false, reason: "configuration_error", retryable: false, message: "disabled" }),
          { lookupTracking: false },
        ),
        listCandidates: async () => [],
        recordDelivery: vi.fn(),
      }),
    ).rejects.toThrow(/carrier_tracking_lookup_unsupported/u);
  });

  it("rejects candidates with missing-timezone or invalid dispatchedAtIso and tracks lastExamined", async () => {
    const recordDelivery = vi.fn();
    const result = await runCarrierTrackingSweep({
      now: NOW_ISO,
      trackingPort: createStubTrackingPort((trk) => ({
        ok: true,
        snapshot: makeSnapshot(trk, "in_transit"),
      })),
      listCandidates: async () => [
        {
          fulfillmentId: "bad-zone",
          trackingNumber: "TRK-BAD-ZONE",
          carrierCode: "parcel_post",
          dispatchedAtIso: "2024-06-12T10:00:00", // missing timezone
        },
        {
          fulfillmentId: "valid-parcel",
          trackingNumber: "TRK-VALID",
          carrierCode: "parcel_post",
          dispatchedAtIso: "2024-06-12T10:00:00Z",
        },
      ],
      recordDelivery,
    });

    expect(recordDelivery).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      examined: 1,
      stillInTransit: 1,
      errors: 1,
      lastExamined: {
        fulfillmentId: "valid-parcel",
        dispatchedAtIso: "2024-06-12T10:00:00Z",
      },
    });
    expect(result.anomalies.map((a) => a.kind)).toEqual(["invalid_dispatched_at"]);
  });

  it("never references operator replacement attestation in the sweep module", () => {
    const source = readFileSync(
      new URL("../../src/shipping/carrierTrackingSweep.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("confirm_replacement");
  });
});

describe("optional sweep controls", () => {
  const candidate = { fulfillmentId: "group", trackingNumber: "A", carrierCode: "parcel_post",
    dispatchedAtIso: "2024-06-15T00:00:00Z", trackingNumbers: ["A", "B", "C"] };
  it("requires a distinct later replacement and the last active parcel, independently of order", async () => {
    const recordDelivery = vi.fn();
    const run = (numbers: string[], replacements: Record<string, string>, third: CarrierTrackingStatus, arrival: string) =>
      runCarrierTrackingSweep({ now: NOW_ISO, recordDelivery, multiParcel: true,
        listCandidates: async () => [{ ...candidate, trackingNumbers: numbers, replacements }],
        buildIdempotencyKey: (id, number) => id + "/" + number,
        trackingPort: createStubTrackingPort(number => ({ ok: true, snapshot: makeSnapshot(number,
          number === "A" ? "return_to_sender" : number === "B" ? "delivered" : third,
          { deliveredAtIso: number === "B" ? arrival : "2024-06-20T09:00:00Z" }) })),
      });
    const later = "2024-06-19T10:00:00Z";
    await run(["A", "B", "C"], { A: "B" }, "in_transit", later);
    await run(["A", "B", "C"], {}, "delivered", later);
    await run(["A", "B", "C"], { A: "B", C: "B" }, "return_to_sender", later);
    await run(["A", "B", "C"], { A: "B" }, "delivered", "2024-06-18T10:00:00Z");
    await run(["A", "B", "B"], { A: "B" }, "delivered", later);
    await run([], {}, "delivered", later);
    expect(recordDelivery).not.toHaveBeenCalled();
    for (const numbers of [["A", "B", "C"], ["C", "B", "A"]]) {
      expect((await run(numbers, { A: "B" }, "delivered", later)).deliveredRecorded).toBe(1);
      expect(recordDelivery).toHaveBeenLastCalledWith(expect.objectContaining({
        deliveredAtIso: "2024-06-20T09:00:00Z", trackingNumber: "C", idempotencyKey: "group/C",
      }));
    }
    expect(recordDelivery).toHaveBeenCalledTimes(2);
  });

  it.each([["A", "B"], ["B", "A"]])("orders sub-millisecond deliveries and replacements starting with %s", async (a, b) => {
    const recordDelivery = vi.fn();
    const earlier = "2024-06-19T11:00:00.123100+01:00";
    const later = "2024-06-19T10:00:00.123999Z";
    const run = (returned: boolean, arrival: string) => runCarrierTrackingSweep({
      now: NOW_ISO, multiParcel: true, recordDelivery,
      listCandidates: async () => [{ ...candidate, trackingNumbers: [a, b], replacements: returned ? { A: "B" } : undefined }],
      trackingPort: createStubTrackingPort(number => ({ ok: true, snapshot: returned && number === "A"
        ? makeSnapshot(number, "return_to_sender", { checkpoints: [
          { occurredAtIso: earlier, status: "return_to_sender", message: "returned" },
        ] })
        : makeSnapshot(number, "delivered", { deliveredAtIso: number === "A" ? earlier : arrival }) })),
    });
    expect((await run(true, "2024-06-19T10:00:00.1231Z")).deliveredRecorded).toBe(0);
    for (const returned of [false, true]) {
      expect((await run(returned, later)).deliveredRecorded).toBe(1);
      expect(recordDelivery).toHaveBeenLastCalledWith(expect.objectContaining({
        deliveredAtIso: later, idempotencyKey: "carrier-tracking-sweep:group:B:delivered",
      }));
    }
  });

  it("advances in page order across skipped rows and repeated outages", async () => {
    const recordDelivery = vi.fn();
    const rows = ["B", "A", "skip", "C"].map(fulfillmentId =>
      ({ ...candidate, fulfillmentId, trackingNumber: fulfillmentId, superseded: fulfillmentId === "skip" }));
    const sweep = (offset: number) => runCarrierTrackingSweep({ now: NOW_ISO, recordDelivery,
      offset, limit: 2, maxConsecutiveErrors: 1, listCandidates: async () => rows.slice(offset, offset + 2),
      trackingPort: createStubTrackingPort(number => {
        if (number !== "B") throw Error("offline");
        return { ok: true, snapshot: makeSnapshot(number, "delivered", { deliveredAtIso: "2024-06-19T10:00:00Z" }) };
      }) });
    const first = await sweep(0);
    expect(first).toMatchObject({ nextOffset: 2, deliveredRecorded: 1 });
    const second = await sweep(first.nextOffset!);
    expect(second).toMatchObject({ nextOffset: 4, examined: 1 });
    expect((await sweep(second.nextOffset!)).nextOffset).toBe(0);
    expect(recordDelivery).toHaveBeenCalledTimes(1);
  });

  it("rotates after consecutive provider errors and reports silence without a delivery", async () => {
    const recordDelivery = vi.fn(), onSilent = vi.fn();
    const listCandidates = vi.fn(async () => ["A","B","C","D","E"].map(fulfillmentId =>
      ({ ...candidate, fulfillmentId, trackingNumber: fulfillmentId })));
    const result = await runCarrierTrackingSweep({ now: NOW_ISO, recordDelivery, onSilent, listCandidates,
      offset: 10, limit: 5, maxConsecutiveErrors: 2,
      trackingPort: createStubTrackingPort(number => {
        if (number === "A" || number === "D") throw Error("offline");
        if (number === "C") return { ok: false, reason: "rate_limited", retryable: true, message: "limited" };
        return { ok: true, snapshot: makeSnapshot(number, "unknown", { checkpoints: [] }) };
      }) });
    expect(listCandidates).toHaveBeenCalledWith(expect.objectContaining({ offset: 10 }));
    expect(result).toMatchObject({ examined: 4, errors: 3, nextOffset: 14, stoppedBy: "circuit" });
    expect(onSilent).toHaveBeenCalledWith(expect.objectContaining({ kind: "silent", trackingNumber: "B" }));
    expect(recordDelivery).not.toHaveBeenCalled();
  });

  it.each([["bad", "good"], ["good", "bad"], ["bad", "bad"]])(
    "resumes validation in source order after a slow write for %s then %s", async (first, second) => {
      let elapsed = 0;
      const writes: string[] = [];
      const write = (value: string) => { writes.push(value); elapsed += 30; };
      const rows = [{ ...candidate, superseded: true }, ...[first, second].map((kind, index) => ({
        ...candidate, fulfillmentId: String(index), dispatchedAtIso: kind === "bad" ? "invalid" : candidate.dispatchedAtIso,
      }))];
      const sweep = (offset: number) => runCarrierTrackingSweep({ now: NOW_ISO, offset, limit: 3,
        budgetMs: 20, clockMs: () => elapsed, listCandidates: async () => rows.slice(offset),
        recordAnomaly: async row => write("bad" + row.fulfillmentId),
        recordDelivery: async row => write("good" + row.fulfillmentId),
        trackingPort: createStubTrackingPort(number => ({ ok: true,
          snapshot: makeSnapshot(number, "delivered", { deliveredAtIso: "2024-06-19T10:00:00Z" }) })) });
      const result = await sweep(0);
      expect(writes).toEqual([first + "0"]);
      expect(result).toMatchObject({ nextOffset: 2, stoppedBy: "budget", skippedSuperseded: 1 });
      expect(await sweep(result.nextOffset!)).toMatchObject({ nextOffset: 3, stoppedBy: "budget" });
      expect(writes).toEqual([first + "0", second + "1"]);
    });

  it("preserves source progress on external abort and bounds oversized pages", async () => {
    const controller = new AbortController();
    const recordAnomaly = vi.fn(async () => controller.abort());
    const rows = [{ ...candidate, deliveredAt: NOW_ISO }, { ...candidate, dispatchedAtIso: "invalid" }, candidate];
    const recordDelivery = vi.fn();
    const common = { now: NOW_ISO, offset: 7, listCandidates: async () => rows, recordAnomaly, recordDelivery,
      trackingPort: createStubTrackingPort(() => { throw Error("unexpected lookup"); }) };
    expect(await runCarrierTrackingSweep({ ...common, limit: 1 })).toMatchObject({ nextOffset: 8, errors: 0 });
    expect(recordAnomaly).not.toHaveBeenCalled();
    const result = await runCarrierTrackingSweep({ ...common, signal: controller.signal, limit: 3 });
    expect(result).toMatchObject({ nextOffset: 9, errors: 1, examined: 0 });
    expect(result).not.toHaveProperty("stoppedBy");
    expect(recordAnomaly).toHaveBeenCalledTimes(1);
    expect(recordDelivery).not.toHaveBeenCalled();
  });

  it("checks the deadline after a custom key and retains the breaker anomaly", async () => {
    let elapsed = 0;
    const recordDelivery = vi.fn(), recordAnomaly = vi.fn();
    const common = { now: NOW_ISO, recordDelivery, recordAnomaly, budgetMs: 20, clockMs: () => elapsed,
      listCandidates: async () => [candidate] };
    expect(await runCarrierTrackingSweep({ ...common, buildIdempotencyKey: () => { elapsed += 30; return "key"; },
      trackingPort: createStubTrackingPort(number => ({ ok: true,
        snapshot: makeSnapshot(number, "delivered", { deliveredAtIso: "2024-06-19T10:00:00Z" }) })) }))
      .toMatchObject({ stoppedBy: "budget", deliveredRecorded: 0 });
    expect(recordDelivery).not.toHaveBeenCalled();
    expect(await runCarrierTrackingSweep({ ...common, maxConsecutiveErrors: 1,
      trackingPort: createStubTrackingPort(() => { throw Error("offline"); }) })).toMatchObject({ stoppedBy: "circuit" });
    expect(recordAnomaly).toHaveBeenCalledTimes(1);
  });

  it("stops an incomplete group when the run budget expires", async () => {
    let elapsed = 0;
    const recordDelivery = vi.fn();
    const result = await runCarrierTrackingSweep({ now: NOW_ISO, recordDelivery, multiParcel: true,
      budgetMs: 20, clockMs: () => elapsed, listCandidates: async () => [candidate],
      trackingPort: createStubTrackingPort(number => {
        elapsed += 25;
        return { ok: true, snapshot: makeSnapshot(number, "delivered", { deliveredAtIso: "2024-06-19T10:00:00Z" }) };
      }) });
    expect(elapsed).toBe(25);
    expect(result.stoppedBy).toBe("budget");
    expect(recordDelivery).not.toHaveBeenCalled();
  });
});

it("bounds a stalled provider read without allowing a late delivery effect", async () => {
  const recordDelivery = vi.fn();
  const result = await runCarrierTrackingSweep({ now: NOW_ISO, budgetMs: 25, recordDelivery,
    listCandidates: async () => [{ fulfillmentId: "x", trackingNumber: "A", carrierCode: "parcel_post",
      dispatchedAtIso: "2024-06-15T00:00:00Z" }],
    trackingPort: createStubTrackingPort(() => new Promise<CarrierTrackingResult>(() => {})) });
  expect(result.stoppedBy).toBe("budget");
  expect(recordDelivery).not.toHaveBeenCalled();
});
