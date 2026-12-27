import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { CarrierTrackingPort, CarrierTrackingResult } from "@openlup/platform/shipping";
import type { VercelRequest } from "../../server/_lib/types/vercel.js";
import { runCarrierTrackingSweepCron } from "./carrier-tracking-sweep.js";

const BASE_ENV = {
  CRON_SECRET: "s3cr3t-value",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
};

function authedReq(method = "POST"): VercelRequest {
  return { method, headers: { authorization: "Bearer s3cr3t-value" } } as never;
}

function createFakeQuery(
  rowsByCall: Array<{ table: string; data: unknown; error?: { code?: string; message?: string } | null }>,
) {
  let index = 0;
  return {
    from: vi.fn((table: string) => {
      const entry = rowsByCall[index++];
      const resolved = entry && entry.table === table
        ? { data: entry.data, error: entry.error ?? null }
        : { data: [], error: null };
      const builder: Record<string, unknown> = {
        select: vi.fn(() => builder),
        eq: vi.fn(() => builder),
        in: vi.fn(() => builder),
        is: vi.fn(() => builder),
        gte: vi.fn(() => builder),
        order: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        then: (resolve: (val: unknown) => unknown) => Promise.resolve(resolved).then(resolve),
      };
      return builder;
    }),
  };
}

function fakeGatewayFactory(client: unknown) {
  const asService = vi.fn(async (callback: (serviceClient: unknown) => unknown) => callback(client));
  const factory = vi.fn(() => ({ asService }));
  return { factory, asService };
}

describe("carrier-tracking-sweep cron", () => {
  it("keeps composition free of direct Supabase client construction and replacement attestation", () => {
    const cronSource = readFileSync("api/cron/carrier-tracking-sweep.ts", "utf8");
    const storeSource = readFileSync("api/_cron/carrierTrackingSweepStore.ts", "utf8");
    expect(cronSource).not.toMatch(/@supabase\/supabase-js|createClient\s*\(/);
    expect(cronSource).toContain("createSupabaseDataGateway");
    expect(cronSource).toContain(".asService(");
    expect(cronSource).not.toContain("confirm_replacement");
    expect(storeSource).not.toContain("confirm_replacement");
    expect(storeSource).toContain("fulfillment_record_alignment_arrival");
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

  it("claims job lease, polls CarrierTrackingPort, records confirmed arrival only, and finishes run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T12:00:00Z"));
    try {
      const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const query = createFakeQuery([
        {
          table: "fulfillment_shipments",
          data: [
            {
              id: "ship-delivered",
              order_id: "ord-1",
              handed_over_at: "2026-12-15T10:00:00Z",
              delivered_at: null,
              created_at: "2026-12-15T09:00:00Z",
            },
            {
              id: "ship-rts",
              order_id: "ord-2",
              handed_over_at: "2026-12-16T10:00:00Z",
              delivered_at: null,
              created_at: "2026-12-16T09:00:00Z",
            },
            {
              id: "ship-superseded",
              order_id: "ord-3",
              handed_over_at: "2026-12-14T10:00:00Z",
              delivered_at: null,
              created_at: "2026-12-14T09:00:00Z",
            },
          ],
        },
        {
          table: "fulfillment_shipments",
          data: [{ replaces_shipment_id: "ship-superseded" }],
        },
        {
          table: "shipment_external_refs",
          data: [
            {
              shipment_id: "ship-delivered",
              external_id: "TRK-DEL",
              carrier_ref: "parcel_post",
              provider_kind: "synthetic",
              recorded_at: "2026-12-15T10:00:00Z",
            },
            {
              shipment_id: "ship-rts",
              external_id: "TRK-RTS",
              carrier_ref: "parcel_post",
              provider_kind: "synthetic",
              recorded_at: "2026-12-16T10:00:00Z",
            },
            {
              shipment_id: "ship-superseded",
              external_id: "TRK-SUP",
              carrier_ref: "parcel_post",
              provider_kind: "synthetic",
              recorded_at: "2026-12-14T10:00:00Z",
            },
          ],
        },
      ]);

      const client = {
        from: query.from,
        rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
          rpcCalls.push({ name, args });
          if (name === "platform_claim_job_run") {
            return { data: [{ acquired: true, run_id: "run-ct-1" }], error: null };
          }
          if (name === "fulfillment_record_alignment_arrival") {
            return { data: { replayed: false }, error: null };
          }
          if (name === "platform_finish_job_run_v2") {
            return { data: {}, error: null };
          }
          throw new Error(`unexpected rpc ${name}`);
        }),
      };

      const trackingPort: CarrierTrackingPort = {
        providerKind: "synthetic_tracker",
        capabilities: {
          registerTracking: false,
          lookupTracking: true,
          webhookNormalization: false,
        },
        lookupTracking: vi.fn<CarrierTrackingPort["lookupTracking"]>(async (req): Promise<CarrierTrackingResult> => {
          if (req.trackingNumber === "TRK-DEL") {
            return {
              ok: true,
              snapshot: {
                trackingNumber: "TRK-DEL",
                carrierCode: "parcel_post",
                status: "delivered",
                deliveredAtIso: "2026-12-18T14:00:00Z",
                checkpoints: [
                  {
                    occurredAtIso: "2026-12-18T14:00:00Z",
                    status: "delivered",
                    message: "Delivered",
                  },
                ],
              },
            };
          }
          return {
            ok: true,
            snapshot: {
              trackingNumber: req.trackingNumber,
              carrierCode: "parcel_post",
              status: "return_to_sender",
              checkpoints: [
                {
                  occurredAtIso: "2026-12-18T11:00:00Z",
                  status: "return_to_sender",
                  message: "Returning to sender",
                },
              ],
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
        skippedSuperseded: 1,
        errors: 0,
      });
      expect(asService).toHaveBeenCalledOnce();
      expect(trackingPort.lookupTracking).toHaveBeenCalledTimes(2);

      const arrivalCalls = rpcCalls.filter((c) => c.name === "fulfillment_record_alignment_arrival");
      expect(arrivalCalls).toHaveLength(1);
      expect(arrivalCalls[0]?.args).toEqual({
        p_key: "carrier-tracking-sweep:ship-delivered:TRK-DEL:delivered",
        p_shipment: "ship-delivered",
        p_arrived: "2026-12-18T14:00:00Z",
        p_evidence: "evidence:carrier-tracking-sweep:ship-delivered:TRK-DEL",
      });

      const finishCall = rpcCalls.find((c) => c.name === "platform_finish_job_run_v2");
      expect(finishCall?.args).toMatchObject({
        p_job_name: "carrier-tracking-sweep",
        p_run_id: "run-ct-1",
        p_status: "success",
        p_checked: 2,
        p_updated: 1,
        p_metadata: {
          failures: 0,
          returnToSenderObserved: 1,
          skippedSuperseded: 1,
          anomalyCount: 1,
        },
      });
    } finally {
      warn.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("no-ops when the platform_job_runs lease is not acquired", async () => {
    const client = {
      from: vi.fn(),
      rpc: vi.fn(async (name: string) => {
        if (name === "platform_claim_job_run") {
          return { data: [{ acquired: false, reason: "leased_elsewhere" }], error: null };
        }
        throw new Error(`unexpected rpc ${name}`);
      }),
    };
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
      const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const query = createFakeQuery([
        {
          table: "fulfillment_shipments",
          data: null,
          error: { code: "57014", message: "statement timeout" },
        },
      ]);
      const client = {
        from: query.from,
        rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
          rpcCalls.push({ name, args });
          if (name === "platform_claim_job_run") {
            return { data: [{ acquired: true, run_id: "run-ct-err" }], error: null };
          }
          if (name === "platform_finish_job_run_v2") {
            return { data: {}, error: null };
          }
          throw new Error(`unexpected rpc ${name}`);
        }),
      };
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
      const finishCall = rpcCalls.find((c) => c.name === "platform_finish_job_run_v2");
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
