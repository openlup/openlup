import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { CarrierTrackingPort, CarrierTrackingResult } from "@openlup/platform/shipping";
import type { VercelRequest } from "../../server/_lib/types/vercel.js";
import {
  compareIsoTimestamps,
  createSupabaseCarrierTrackingSweepStore,
  normalizeIsoUtcPreservingPrecision,
} from "../../server/adapters/supabase/carrierTrackingSweepStore.js";
import { runCarrierTrackingSweepCron } from "./carrier-tracking-sweep.js";

const BASE_ENV = {
  CRON_SECRET: "s3cr3t-value",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
};

const NOW_MS = Date.parse("2024-06-20T12:00:00Z");

type TableRow = Record<string, unknown>;

interface FakeManagedDb {
  commerce_fulfillment_orders: TableRow[];
  shipment_external_refs: TableRow[];
  platform_job_runs: TableRow[];
}

function authedReq(method = "POST"): VercelRequest {
  return { method, headers: { authorization: "Bearer s3cr3t-value" } } as never;
}

function compareTimestampValues(aRaw: string, bRaw: string): number {
  const aNorm = normalizeIsoUtcPreservingPrecision(aRaw);
  const bNorm = normalizeIsoUtcPreservingPrecision(bRaw);
  if (aNorm && bNorm) return compareIsoTimestamps(aNorm.iso, bNorm.iso);
  return aRaw < bRaw ? -1 : aRaw > bRaw ? 1 : 0;
}

function parseOrExpression(expr: string, row: TableRow): boolean {
  // Supports `<col>.gt.<val>,and(<col>.eq.<val>,<col2>.gt.<val2>)` used for keyset pagination.
  const match = /^([a-z_]+)\.gt\.([^,]+),and\(([a-z_]+)\.eq\.([^,]+),([a-z_]+)\.gt\.([^)]+)\)$/u.exec(expr);
  if (!match) return true;
  const [, c1, v1, c2, v2, c3, v3] = match;
  const row1 = String(row[c1!] ?? "");
  const row2 = String(row[c2!] ?? "");
  const row3 = String(row[c3!] ?? "");
  const cmp1 = compareTimestampValues(row1, v1!);
  if (cmp1 > 0) return true;
  const cmp2 = compareTimestampValues(row2, v2!);
  return cmp2 === 0 && row3 > v3!;
}

function createFakeManagedClient(
  db: FakeManagedDb,
  options?: {
    claimLease?: { acquired: boolean; run_id?: string; reason?: string };
    ordersError?: { code: string; message: string };
    onRpc?: (name: string, args: Record<string, unknown>) => void;
  },
) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tableCalls: Array<{ table: string; selected?: string }> = [];
  const orExpressions: string[] = [];

  const from = vi.fn((table: string) => {
    const filters: Array<(row: TableRow) => boolean> = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let limitCount: number | null = null;
    let isSingle = false;
    let selectedCols = "";

    const execute = (): { data: unknown; error: { code?: string; message?: string } | null } => {
      tableCalls.push({ table, selected: selectedCols });
      if (table === "commerce_fulfillment_orders" && options?.ordersError) {
        return { data: null, error: options.ordersError };
      }
      const sourceRows = (db[table as keyof FakeManagedDb] ?? []).map((r) => ({ ...r }));
      let rows = sourceRows.filter((row) => filters.every((fn) => fn(row)));
      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const ord of orders) {
            const av = a[ord.column];
            const bv = b[ord.column];
            if (av === bv) continue;
            if (av == null) return ord.ascending ? 1 : -1;
            if (bv == null) return ord.ascending ? -1 : 1;
            const cmp =
              typeof av === "string" && typeof bv === "string"
                ? compareTimestampValues(av, bv)
                : String(av) < String(bv) ? -1 : 1;
            if (cmp !== 0) return ord.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }
      if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }
      if (isSingle) {
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null };
    };

    const builder: Record<string, unknown> = {
      select: vi.fn((cols: string) => {
        selectedCols = cols;
        return builder;
      }),
      eq: vi.fn((col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return builder;
      }),
      in: vi.fn((col: string, vals: readonly unknown[]) => {
        const set = new Set(vals);
        filters.push((row) => set.has(row[col]));
        return builder;
      }),
      is: vi.fn((col: string, val: null) => {
        filters.push((row) => row[col] === val || row[col] === undefined);
        return builder;
      }),
      gte: vi.fn((col: string, val: string) => {
        filters.push((row) => {
          const raw = row[col];
          if (typeof raw !== "string") return false;
          return compareTimestampValues(raw, val) >= 0;
        });
        return builder;
      }),
      lte: vi.fn((col: string, val: string) => {
        filters.push((row) => {
          const raw = row[col];
          if (typeof raw !== "string") return false;
          return compareTimestampValues(raw, val) <= 0;
        });
        return builder;
      }),
      or: vi.fn((expr: string) => {
        orExpressions.push(expr);
        filters.push((row) => parseOrExpression(expr, row));
        return builder;
      }),
      order: vi.fn((column: string, opts?: { ascending?: boolean }) => {
        orders.push({ column, ascending: opts?.ascending ?? true });
        return builder;
      }),
      limit: vi.fn((count: number) => {
        limitCount = count;
        return builder;
      }),
      maybeSingle: vi.fn(() => {
        isSingle = true;
        return Promise.resolve(execute());
      }),
      then: (resolve: (val: unknown) => unknown) => Promise.resolve(execute()).then(resolve),
    };
    return builder;
  });

  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    rpcCalls.push({ name, args });
    options?.onRpc?.(name, args);
    if (name === "platform_claim_job_run") {
      const claim = options?.claimLease ?? { acquired: true, run_id: "run-ct-1" };
      return { data: [claim], error: null };
    }
    if (name === "commerce_fulfillment_record_tracking_event") {
      const target = db.commerce_fulfillment_orders.find((row) => row.id === args.p_fulfillment_order_id);
      if (!target) {
        return { data: null, error: { code: "22023", message: "commerce_fulfillment_not_found" } };
      }
      if (
        (args.p_status === "in_transit" || args.p_status === "delivered") &&
        target.status !== "handed_over" &&
        target.status !== "in_transit"
      ) {
        return {
          data: null,
          error: { code: "22023", message: "commerce_fulfillment_tracking_before_handoff_forbidden" },
        };
      }
      return { data: { status: args.p_status, replayed: false }, error: null };
    }
    if (name === "platform_finish_job_run_v2") {
      if (args.p_status === "success") {
        db.platform_job_runs.push({
          id: args.p_run_id,
          job_name: args.p_job_name,
          status: "success",
          started_at: new Date(NOW_MS).toISOString(),
          metadata: args.p_metadata,
        });
      }
      return { data: true, error: null };
    }
    throw new Error(`unexpected rpc ${name}`);
  });

  return { from, rpc, rpcCalls, tableCalls, orExpressions };
}

function fakeGatewayFactory(client: unknown) {
  const asService = vi.fn(async (callback: (serviceClient: unknown) => unknown) => callback(client));
  const factory = vi.fn(() => ({ asService }));
  return { factory, asService };
}

describe("carrier-tracking-sweep cron", () => {
  it("aligns strictly with the managed Supabase schema rail and never touches portable tables or replacement attestation", () => {
    const cronSource = readFileSync("api/cron/carrier-tracking-sweep.ts", "utf8");
    const storeSource = readFileSync("server/adapters/supabase/carrierTrackingSweepStore.ts", "utf8");
    expect(cronSource).not.toMatch(/@supabase\/supabase-js|createClient\s*\(/);
    expect(cronSource).toContain("createSupabaseDataGateway");
    expect(cronSource).toContain(".asService(");
    expect(cronSource).not.toContain("confirm_replacement");
    expect(storeSource).not.toContain("confirm_replacement");
    expect(storeSource).not.toContain("fulfillment_shipments");
    expect(storeSource).not.toContain("replaces_shipment_id");
    expect(storeSource).not.toContain("fulfillment_record_alignment_arrival");

    expect(storeSource).toContain("commerce_fulfillment_orders");
    expect(storeSource).toContain("replaces_fulfillment_order_id");
    expect(storeSource).toContain("shipment_external_refs");
    expect(storeSource).toContain("fulfillment_order_id");
    expect(storeSource).toContain("provider_tracking_id");
    expect(storeSource).toContain("carrier_kind");
    expect(storeSource).toContain("handed_over_at");
    expect(storeSource).toContain("commerce_fulfillment_record_tracking_event");

    const baselineSql = readFileSync(
      "supabase/migrations/00000000000000_platform_schema_baseline.sql",
      "utf8",
    );
    expect(baselineSql).toContain("CREATE TABLE public.commerce_fulfillment_orders");
    expect(baselineSql).toContain("replaces_fulfillment_order_id uuid");
    expect(baselineSql).toContain("CREATE TABLE public.shipment_external_refs");
    expect(baselineSql).toContain("provider_tracking_id text NOT NULL");
    expect(baselineSql).toContain("carrier_kind text");
    expect(baselineSql).toContain("fulfillment_order_id uuid");
    expect(baselineSql).toContain("CREATE FUNCTION public.commerce_fulfillment_record_tracking_event(");
  });

  it("rejects non GET/POST methods", async () => {
    const result = await runCarrierTrackingSweepCron(
      { method: "PUT", headers: {} } as never,
      BASE_ENV,
      vi.fn() as never,
    );
    expect(result.status).toBe(405);
    expect(result.headers?.allow).toBe("GET, POST");
  });

  it("fails closed when CRON_SECRET is unset", async () => {
    const result = await runCarrierTrackingSweepCron(
      { method: "POST", headers: {} } as never,
      {},
      vi.fn() as never,
    );
    expect(result.status).toBe(503);
  });

  it("rejects an invalid bearer token", async () => {
    const result = await runCarrierTrackingSweepCron(
      { method: "POST", headers: { authorization: "Bearer wrong" } } as never,
      BASE_ENV,
      vi.fn() as never,
    );
    expect(result.status).toBe(401);
  });

  it("skips fail-closed by default when CARRIER_TRACKING_SWEEP_ENABLED is unset or false", async () => {
    const factory = vi.fn();
    const portFactory = vi.fn();

    const unsetResult = await runCarrierTrackingSweepCron(
      authedReq(),
      BASE_ENV,
      factory as never,
      portFactory,
    );
    expect(unsetResult.status).toBe(200);
    expect(unsetResult.body).toMatchObject({ ok: true, skipped: "sweep_disabled" });
    expect(factory).not.toHaveBeenCalled();
    expect(portFactory).not.toHaveBeenCalled();

    const falseResult = await runCarrierTrackingSweepCron(
      authedReq("GET"),
      { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "false" },
      factory as never,
      portFactory,
    );
    expect(falseResult.status).toBe(200);
    expect(falseResult.body).toMatchObject({ ok: true, skipped: "sweep_disabled" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when enabled without a configured CarrierTrackingPort", async () => {
    const factory = vi.fn();
    const result = await runCarrierTrackingSweepCron(
      authedReq(),
      { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
      factory as never,
    );
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ ok: false, error: "carrier_tracking_port_unconfigured" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("filters window on handed_over_at (even if created_at > 45d ago) and writes delivered via commerce_fulfillment_record_tracking_event", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      const db: FakeManagedDb = {
        commerce_fulfillment_orders: [
          {
            id: "ful-old-order-recent-handoff",
            order_id: "ord-1",
            status: "handed_over",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-15T10:00:00Z",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-01-01T00:00:00Z",
            replaces_fulfillment_order_id: null,
          },
          {
            id: "ful-rts",
            order_id: "ord-2",
            status: "in_transit",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-16T10:00:00Z",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-16T09:00:00Z",
            replaces_fulfillment_order_id: null,
          },
          {
            id: "ful-superseded",
            order_id: "ord-3",
            status: "in_transit",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-14T10:00:00Z",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-14T09:00:00Z",
            replaces_fulfillment_order_id: null,
          },
          {
            id: "ful-replacement",
            order_id: "ord-3",
            status: "created",
            provider_kind: "parcel_post",
            handed_over_at: null,
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-17T09:00:00Z",
            replaces_fulfillment_order_id: "ful-superseded",
          },
        ],
        shipment_external_refs: [
          {
            order_id: "ord-1",
            fulfillment_order_id: "ful-old-order-recent-handoff",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-DEL",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-15T10:00:00Z",
          },
          {
            order_id: "ord-2",
            fulfillment_order_id: "ful-rts",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-RTS",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-16T10:00:00Z",
          },
          {
            order_id: "ord-3",
            fulfillment_order_id: "ful-superseded",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-SUP",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-14T10:00:00Z",
          },
        ],
        platform_job_runs: [],
      };

      const client = createFakeManagedClient(db);
      const trackingPort: CarrierTrackingPort = {
        providerKind: "synthetic_tracker",
        capabilities: { registerTracking: false, lookupTracking: true, webhookNormalization: false },
        lookupTracking: vi.fn<CarrierTrackingPort["lookupTracking"]>(async (req): Promise<CarrierTrackingResult> => {
          if (req.trackingNumber === "TRK-DEL") {
            return {
              ok: true,
              snapshot: {
                trackingNumber: "TRK-DEL",
                carrierCode: "parcel_post",
                status: "delivered",
                deliveredAtIso: "2024-06-18T14:00:00Z",
                checkpoints: [{ occurredAtIso: "2024-06-18T14:00:00Z", status: "delivered", message: "Delivered" }],
              },
            };
          }
          return {
            ok: true,
            snapshot: {
              trackingNumber: req.trackingNumber,
              carrierCode: "parcel_post",
              status: "return_to_sender",
              checkpoints: [{ occurredAtIso: "2024-06-18T11:00:00Z", status: "return_to_sender", message: "Returning to sender" }],
            },
          };
        }),
      };

      const { factory, asService } = fakeGatewayFactory(client);
      const result = await runCarrierTrackingSweepCron(
        authedReq(),
        {
          ...BASE_ENV,
          CARRIER_TRACKING_SWEEP_ENABLED: "true",
          CARRIER_TRACKING_SWEEP_MIN_TRANSIT_HOURS: "24",
          CARRIER_TRACKING_SWEEP_MAX_AGE_DAYS: "45",
        },
        factory as never,
        () => trackingPort,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        ok: true,
        minTransitHours: 24,
        maxAgeDays: 45,
        examined: 2,
        deliveredRecorded: 1,
        returnToSenderObserved: 1,
        errors: 0,
      });
      expect(asService).toHaveBeenCalledOnce();
      expect(trackingPort.lookupTracking).toHaveBeenCalledTimes(2);

      const trackingEvents = client.rpcCalls.filter((c) => c.name === "commerce_fulfillment_record_tracking_event");
      expect(trackingEvents).toHaveLength(1);
      expect(trackingEvents[0]?.args).toEqual({
        p_idempotency_key: "carrier-tracking-sweep:ful-old-order-recent-handoff:TRK-DEL:delivered",
        p_fulfillment_order_id: "ful-old-order-recent-handoff",
        p_status: "delivered",
        p_provider_tracking_id: "TRK-DEL",
        p_raw_event: {
          occurredAt: "2024-06-18T14:00:00Z",
          carrierCode: "parcel_post",
          status: "delivered",
          providerTrackingId: null,
        },
        p_actor_user_id: null,
        p_metadata: {
          source: "carrier_tracking_sweep",
          carrierCode: "parcel_post",
        },
      });

      const finishCall = client.rpcCalls.find((c) => c.name === "platform_finish_job_run_v2");
      expect(finishCall?.args).toMatchObject({
        p_job_name: "carrier-tracking-sweep",
        p_run_id: "run-ct-1",
        p_status: "success",
        p_checked: 2,
        p_updated: 1,
        p_metadata: {
          failures: 0,
          filteredSuperseded: 1,
          filteredUntracked: 0,
          returnToSenderObserved: 1,
          anomalyCount: 1,
        },
      });
    } finally {
      warn.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("excludes status='exception' rows from sweep candidates so delivered RPC never fails with before_handoff_forbidden", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      const db: FakeManagedDb = {
        commerce_fulfillment_orders: [
          {
            id: "ful-exception",
            order_id: "ord-exc",
            status: "exception",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-14T10:00:00Z",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-14T09:00:00Z",
            replaces_fulfillment_order_id: null,
          },
          {
            id: "ful-handed-over",
            order_id: "ord-ok",
            status: "handed_over",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-15T10:00:00Z",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-15T09:00:00Z",
            replaces_fulfillment_order_id: null,
          },
        ],
        shipment_external_refs: [
          {
            order_id: "ord-exc",
            fulfillment_order_id: "ful-exception",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-EXC",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-14T10:00:00Z",
          },
          {
            order_id: "ord-ok",
            fulfillment_order_id: "ful-handed-over",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-OK",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-15T10:00:00Z",
          },
        ],
        platform_job_runs: [],
      };

      const client = createFakeManagedClient(db);
      const { factory } = fakeGatewayFactory(client);
      const trackingPort: CarrierTrackingPort = {
        providerKind: "synthetic_tracker",
        capabilities: { registerTracking: false, lookupTracking: true, webhookNormalization: false },
        lookupTracking: vi.fn<CarrierTrackingPort["lookupTracking"]>(async (req): Promise<CarrierTrackingResult> => ({
          ok: true,
          snapshot: {
            trackingNumber: req.trackingNumber,
            carrierCode: "parcel_post",
            status: "delivered",
            deliveredAtIso: "2024-06-18T14:00:00Z",
            checkpoints: [{ occurredAtIso: "2024-06-18T14:00:00Z", status: "delivered", message: "Delivered" }],
          },
        })),
      };

      const result = await runCarrierTrackingSweepCron(
        authedReq(),
        { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
        factory as never,
        () => trackingPort,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        ok: true,
        examined: 1,
        deliveredRecorded: 1,
        errors: 0,
      });
      expect(trackingPort.lookupTracking).toHaveBeenCalledTimes(1);
      expect(trackingPort.lookupTracking).toHaveBeenCalledWith(
        expect.objectContaining({ trackingNumber: "TRK-OK" }),
      );
      const events = client.rpcCalls.filter((c) => c.name === "commerce_fulfillment_record_tracking_event");
      expect(events).toHaveLength(1);
      expect(events[0]?.args.p_fulfillment_order_id).toBe("ful-handed-over");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves full PostgreSQL microsecond precision in scanCursor and PostgREST .or() filters", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      const db: FakeManagedDb = {
        commerce_fulfillment_orders: [
          {
            id: "ful-micro-1",
            order_id: "ord-m1",
            status: "in_transit",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-15T10:15:30.123456+00:00",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-15T10:00:00+00:00",
            replaces_fulfillment_order_id: null,
          },
          {
            id: "ful-micro-2",
            order_id: "ord-m2",
            status: "in_transit",
            provider_kind: "parcel_post",
            handed_over_at: "2024-06-15T10:15:30.123789+00:00",
            delivered_at: null,
            cancelled_at: null,
            created_at: "2024-06-15T10:00:00+00:00",
            replaces_fulfillment_order_id: null,
          },
        ],
        shipment_external_refs: [
          {
            order_id: "ord-m1",
            fulfillment_order_id: "ful-micro-1",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-M1",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-15T10:15:30.123456+00:00",
          },
          {
            order_id: "ord-m2",
            fulfillment_order_id: "ful-micro-2",
            provider_kind: "synthetic",
            provider_tracking_id: "TRK-M2",
            carrier_kind: "parcel_post",
            active: true,
            updated_at: "2024-06-15T10:15:30.123789+00:00",
          },
        ],
        platform_job_runs: [],
      };

      // Simulate page size 1 (limit 1) so ful-micro-1 is the cursor before ful-micro-2 (same millisecond).
      const client1 = createFakeManagedClient(db);
      const store1 = createSupabaseCarrierTrackingSweepStore(client1 as never, { pageSize: 1, maxPages: 1 });
      const candidates1 = await store1.listCandidates({
        dispatchedAfterIso: "2024-05-06T12:00:00.000Z",
        dispatchedBeforeIso: "2024-06-19T12:00:00.000Z",
        limit: 1,
      }, null);

      expect(candidates1).toHaveLength(1);
      expect(candidates1[0]).toMatchObject({
        fulfillmentId: "ful-micro-1",
        dispatchedAtIso: "2024-06-15T10:15:30.123456Z",
      });

      const nextCursor = store1.computeNextCursor({
        fulfillmentId: candidates1[0]!.fulfillmentId,
        dispatchedAtIso: candidates1[0]!.dispatchedAtIso,
      });
      expect(nextCursor).toEqual({
        fulfillmentId: "ful-micro-1",
        handedOverAtIso: "2024-06-15T10:15:30.123456Z",
      });

      db.platform_job_runs.push({
        id: "run-micro-1",
        job_name: "carrier-tracking-sweep",
        status: "success",
        started_at: "2024-06-20T11:00:00Z",
        metadata: { scanCursor: nextCursor },
      });

      const client2 = createFakeManagedClient(db);
      const store2 = createSupabaseCarrierTrackingSweepStore(client2 as never, { pageSize: 10, maxPages: 2 });
      const loadedCursor = await store2.readScanCursor();
      expect(loadedCursor).toEqual({
        fulfillmentId: "ful-micro-1",
        handedOverAtIso: "2024-06-15T10:15:30.123456Z",
      });

      const candidates2 = await store2.listCandidates({
        dispatchedAfterIso: "2024-05-06T12:00:00.000Z",
        dispatchedBeforeIso: "2024-06-19T12:00:00.000Z",
        limit: 10,
      }, loadedCursor);

      expect(client2.orExpressions[0]).toBe(
        "handed_over_at.gt.2024-06-15T10:15:30.123456Z,and(handed_over_at.eq.2024-06-15T10:15:30.123456Z,id.gt.ful-micro-1)",
      );
      expect(candidates2.map((c) => c.fulfillmentId)).toEqual(["ful-micro-2"]);
      expect(candidates2[0]?.dispatchedAtIso).toBe("2024-06-15T10:15:30.123789Z");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("matches legacy fulfillment_order_id IS NULL refs only for single-parcel orders and never guesses multi-parcel orders", async () => {
    const db: FakeManagedDb = {
      commerce_fulfillment_orders: [
        {
          id: "ful-single",
          order_id: "ord-single",
          status: "handed_over",
          provider_kind: "parcel_post",
          handed_over_at: "2024-06-15T10:00:00Z",
          delivered_at: null,
          cancelled_at: null,
          created_at: "2024-06-15T09:00:00Z",
          replaces_fulfillment_order_id: null,
        },
        {
          id: "ful-multi-a",
          order_id: "ord-multi",
          status: "handed_over",
          provider_kind: "parcel_post",
          handed_over_at: "2024-06-15T11:00:00Z",
          delivered_at: null,
          cancelled_at: null,
          created_at: "2024-06-15T09:00:00Z",
          replaces_fulfillment_order_id: null,
        },
        {
          id: "ful-multi-b",
          order_id: "ord-multi",
          status: "in_transit",
          provider_kind: "parcel_post",
          handed_over_at: "2024-06-15T12:00:00Z",
          delivered_at: null,
          cancelled_at: null,
          created_at: "2024-06-15T09:00:00Z",
          replaces_fulfillment_order_id: null,
        },
      ],
      shipment_external_refs: [
        {
          order_id: "ord-single",
          fulfillment_order_id: null,
          provider_kind: "synthetic",
          provider_tracking_id: "TRK-LEGACY-SINGLE",
          carrier_kind: "parcel_post",
          active: true,
          updated_at: "2024-06-15T10:00:00Z",
        },
        {
          order_id: "ord-multi",
          fulfillment_order_id: null,
          provider_kind: "synthetic",
          provider_tracking_id: "TRK-LEGACY-AMBIGUOUS",
          carrier_kind: "parcel_post",
          active: true,
          updated_at: "2024-06-15T11:00:00Z",
        },
      ],
      platform_job_runs: [],
    };

    const client = createFakeManagedClient(db);
    const store = createSupabaseCarrierTrackingSweepStore(client as never);
    const candidates = await store.listCandidates({
      dispatchedAfterIso: "2024-05-06T12:00:00.000Z",
      dispatchedBeforeIso: "2024-06-19T12:00:00.000Z",
      limit: 50,
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      fulfillmentId: "ful-single",
      trackingNumber: "TRK-LEGACY-SINGLE",
    });
    expect(store.getScanStats().filteredUntracked).toBe(2);
  });

  it("paginates past >50 superseded and untracked rows before applying the batch limit (no post-limit starvation)", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      const db: FakeManagedDb = {
        commerce_fulfillment_orders: [],
        shipment_external_refs: [],
        platform_job_runs: [],
      };

      const baseHandoverMs = Date.parse("2024-06-01T00:00:00Z");
      for (let i = 1; i <= 60; i++) {
        const id = `ful-${String(i).padStart(3, "0")}`;
        const orderId = `ord-${String(i).padStart(3, "0")}`;
        const handedOverAt = new Date(baseHandoverMs + i * 60_000).toISOString();
        db.commerce_fulfillment_orders.push({
          id,
          order_id: orderId,
          status: "in_transit",
          provider_kind: "parcel_post",
          handed_over_at: handedOverAt,
          delivered_at: null,
          cancelled_at: null,
          created_at: handedOverAt,
          replaces_fulfillment_order_id: null,
        });
        if (i <= 30) {
          db.commerce_fulfillment_orders.push({
            id: `rep-${String(i).padStart(3, "0")}`,
            order_id: orderId,
            status: "created",
            provider_kind: "parcel_post",
            handed_over_at: null,
            delivered_at: null,
            cancelled_at: null,
            created_at: handedOverAt,
            replaces_fulfillment_order_id: id,
          });
          db.shipment_external_refs.push({
            order_id: orderId,
            fulfillment_order_id: id,
            provider_kind: "synthetic",
            provider_tracking_id: `TRK-${i}`,
            carrier_kind: "parcel_post",
            active: true,
            updated_at: handedOverAt,
          });
        } else {
          db.shipment_external_refs.push({
            order_id: orderId,
            fulfillment_order_id: id,
            provider_kind: "synthetic",
            provider_tracking_id: `TRK-${i}`,
            carrier_kind: "parcel_post",
            active: false,
            updated_at: handedOverAt,
          });
        }
      }

      const targetTime = new Date(baseHandoverMs + 61 * 60_000).toISOString();
      db.commerce_fulfillment_orders.push({
        id: "ful-061",
        order_id: "ord-061",
        status: "in_transit",
        provider_kind: "parcel_post",
        handed_over_at: targetTime,
        delivered_at: null,
        cancelled_at: null,
        created_at: targetTime,
        replaces_fulfillment_order_id: null,
      });
      db.shipment_external_refs.push({
        order_id: "ord-061",
        fulfillment_order_id: "ful-061",
        provider_kind: "synthetic",
        provider_tracking_id: "TRK-061",
        carrier_kind: "parcel_post",
        active: true,
        updated_at: targetTime,
      });

      const client = createFakeManagedClient(db);
      const { factory } = fakeGatewayFactory(client);
      const trackingPort: CarrierTrackingPort = {
        providerKind: "synthetic_tracker",
        capabilities: { registerTracking: false, lookupTracking: true, webhookNormalization: false },
        lookupTracking: vi.fn<CarrierTrackingPort["lookupTracking"]>(async (req): Promise<CarrierTrackingResult> => ({
          ok: true,
          snapshot: {
            trackingNumber: req.trackingNumber,
            carrierCode: "parcel_post",
            status: "delivered",
            deliveredAtIso: "2024-06-18T14:00:00Z",
            checkpoints: [{ occurredAtIso: "2024-06-18T14:00:00Z", status: "delivered", message: "Delivered" }],
          },
        })),
      };

      const result = await runCarrierTrackingSweepCron(
        authedReq(),
        { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
        factory as never,
        () => trackingPort,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        ok: true,
        examined: 1,
        deliveredRecorded: 1,
        errors: 0,
      });
      const events = client.rpcCalls.filter((c) => c.name === "commerce_fulfillment_record_tracking_event");
      expect(events).toHaveLength(1);
      expect(events[0]?.args.p_fulfillment_order_id).toBe("ful-061");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("advances a platform_job_runs scanCursor across runs so >50 in-transit parcels never permanently starve parcel #51+", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      const db: FakeManagedDb = {
        commerce_fulfillment_orders: [],
        shipment_external_refs: [],
        platform_job_runs: [],
      };

      const baseHandoverMs = Date.parse("2024-06-01T00:00:00Z");
      for (let i = 1; i <= 56; i++) {
        const id = `ful-${String(i).padStart(3, "0")}`;
        const orderId = `ord-${String(i).padStart(3, "0")}`;
        const handedOverAt = new Date(baseHandoverMs + i * 60_000).toISOString();
        db.commerce_fulfillment_orders.push({
          id,
          order_id: orderId,
          status: "in_transit",
          provider_kind: "parcel_post",
          handed_over_at: handedOverAt,
          delivered_at: null,
          cancelled_at: null,
          created_at: handedOverAt,
          replaces_fulfillment_order_id: null,
        });
        db.shipment_external_refs.push({
          order_id: orderId,
          fulfillment_order_id: id,
          provider_kind: "synthetic",
          provider_tracking_id: `TRK-${String(i).padStart(3, "0")}`,
          carrier_kind: "parcel_post",
          active: true,
          updated_at: handedOverAt,
        });
      }

      const trackingPort: CarrierTrackingPort = {
        providerKind: "synthetic_tracker",
        capabilities: { registerTracking: false, lookupTracking: true, webhookNormalization: false },
        lookupTracking: vi.fn<CarrierTrackingPort["lookupTracking"]>(async (req): Promise<CarrierTrackingResult> => {
          if (req.trackingNumber === "TRK-056") {
            return {
              ok: true,
              snapshot: {
                trackingNumber: req.trackingNumber,
                carrierCode: "parcel_post",
                status: "delivered",
                deliveredAtIso: "2024-06-19T08:00:00Z",
                checkpoints: [{ occurredAtIso: "2024-06-19T08:00:00Z", status: "delivered", message: "Delivered" }],
              },
            };
          }
          return {
            ok: true,
            snapshot: {
              trackingNumber: req.trackingNumber,
              carrierCode: "parcel_post",
              status: "in_transit",
              checkpoints: [{ occurredAtIso: "2024-06-18T10:00:00Z", status: "in_transit", message: "In transit" }],
            },
          };
        }),
      };

      const client1 = createFakeManagedClient(db, { claimLease: { acquired: true, run_id: "run-1" } });
      const { factory: factory1 } = fakeGatewayFactory(client1);
      const run1 = await runCarrierTrackingSweepCron(
        authedReq(),
        { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
        factory1 as never,
        () => trackingPort,
      );
      expect(run1.status).toBe(200);
      expect(run1.body).toMatchObject({ ok: true, examined: 50, stillInTransit: 50, deliveredRecorded: 0 });
      expect(db.platform_job_runs).toHaveLength(1);
      expect((db.platform_job_runs[0]?.metadata as { scanCursor?: { fulfillmentId?: string } }).scanCursor?.fulfillmentId).toBe("ful-050");

      const client2 = createFakeManagedClient(db, { claimLease: { acquired: true, run_id: "run-2" } });
      const { factory: factory2 } = fakeGatewayFactory(client2);
      const run2 = await runCarrierTrackingSweepCron(
        authedReq(),
        { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
        factory2 as never,
        () => trackingPort,
      );
      expect(run2.status).toBe(200);
      expect(run2.body).toMatchObject({ ok: true, examined: 50, deliveredRecorded: 1, stillInTransit: 49 });
      const events = client2.rpcCalls.filter((c) => c.name === "commerce_fulfillment_record_tracking_event");
      expect(events).toHaveLength(1);
      expect(events[0]?.args.p_fulfillment_order_id).toBe("ful-056");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("no-ops when the platform_job_runs lease is not acquired", async () => {
    const db: FakeManagedDb = {
      commerce_fulfillment_orders: [],
      shipment_external_refs: [],
      platform_job_runs: [],
    };
    const client = createFakeManagedClient(db, {
      claimLease: { acquired: false, reason: "leased_elsewhere" },
    });
    const { factory } = fakeGatewayFactory(client);
    const trackingPort: CarrierTrackingPort = {
      providerKind: "synthetic_tracker",
      capabilities: { registerTracking: false, lookupTracking: true, webhookNormalization: false },
      lookupTracking: vi.fn(),
    };

    const result = await runCarrierTrackingSweepCron(
      authedReq(),
      { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
      factory as never,
      () => trackingPort,
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, skipped: true, reason: "leased_elsewhere" });
    expect(client.from).not.toHaveBeenCalled();
    expect(trackingPort.lookupTracking).not.toHaveBeenCalled();
  });

  it("finishes the job run as failed and returns 500 when the store query fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const db: FakeManagedDb = {
        commerce_fulfillment_orders: [],
        shipment_external_refs: [],
        platform_job_runs: [],
      };
      const client = createFakeManagedClient(db, {
        claimLease: { acquired: true, run_id: "run-ct-err" },
        ordersError: { code: "57014", message: "statement timeout" },
      });
      const { factory } = fakeGatewayFactory(client);
      const trackingPort: CarrierTrackingPort = {
        providerKind: "synthetic_tracker",
        capabilities: { registerTracking: false, lookupTracking: true, webhookNormalization: false },
        lookupTracking: vi.fn(),
      };

      const result = await runCarrierTrackingSweepCron(
        authedReq(),
        { ...BASE_ENV, CARRIER_TRACKING_SWEEP_ENABLED: "true" },
        factory as never,
        () => trackingPort,
      );

      expect(result.status).toBe(500);
      expect(result.body).toMatchObject({ ok: false, error: "rpc_failed" });
      const finishCall = client.rpcCalls.find((c) => c.name === "platform_finish_job_run_v2");
      expect(finishCall?.args).toMatchObject({
        p_job_name: "carrier-tracking-sweep",
        p_run_id: "run-ct-err",
        p_status: "failed",
      });
    } finally {
      errSpy.mockRestore();
    }
  });
});
