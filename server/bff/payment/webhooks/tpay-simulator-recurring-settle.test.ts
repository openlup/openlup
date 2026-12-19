import { describe, expect, it, vi } from "vitest";

import {
  sweepSimulatorRecurringSettlements,
  type StuckRecurringAttempt,
} from "./tpay-simulator-recurring-settle.js";
import type {
  ParsedSimulatorRequest,
  SimulatorSettlementOutcome,
} from "../../../adapters/supabase/payment/tpaySimulatorSettlement.js";
import type { DataGatewayPort } from "../../../../src/domains/platform-runtime/ports.js";

const gateway = {} as DataGatewayPort;

function attempt(id: string, amountMinor: number | null = 41540): StuckRecurringAttempt {
  return { providerPaymentId: id, amountMinor };
}

describe("sweepSimulatorRecurringSettlements", () => {
  it("settles each stuck attempt as a succeeded off-session recurring charge (no alias)", async () => {
    const settle = vi.fn(
      async (_g: DataGatewayPort, _p: ParsedSimulatorRequest): Promise<SimulatorSettlementOutcome> => ({
        matched: true,
        paymentIntentId: "intent-1",
        paymentEventId: "event-1",
        resultStatus: "succeeded",
        aliasResult: null,
        methodRefReplayed: null,
        replayed: false,
      }),
    );
    const summary = await sweepSimulatorRecurringSettlements(gateway, {
      readStuck: async () => [attempt("tpay_sim_a"), attempt("tpay_sim_b")],
      settle,
    });

    expect(summary).toEqual({ scanned: 2, settled: 2, alreadySettled: 0, unmatched: 0, failures: 0 });
    // The sweep drives a SUCCEEDED result with no alias params (renewal mandate already exists).
    expect(settle).toHaveBeenCalledWith(
      gateway,
      expect.objectContaining({
        providerPaymentId: "tpay_sim_a",
        resultStatus: "succeeded",
        amountMinor: 41540,
        aliasResult: null,
        clientId: null,
        subscriptionId: null,
        providerMethodRef: null,
      }),
    );
  });

  it("classifies outcomes: a 23505 re-delivery is alreadySettled, an unmatched event and a hard error are counted apart", async () => {
    const settle = vi.fn(async (_g: DataGatewayPort, p: ParsedSimulatorRequest): Promise<SimulatorSettlementOutcome> => {
      if (p.providerPaymentId === "tpay_sim_conflict") throw new Error("payment_control_result_idempotency_conflict");
      if (p.providerPaymentId === "tpay_sim_unmatched") return { matched: false };
      if (p.providerPaymentId === "tpay_sim_boom") throw new Error("db exploded");
      return {
        matched: true, paymentIntentId: "i", paymentEventId: "e", resultStatus: "succeeded",
        aliasResult: null, methodRefReplayed: null, replayed: false,
      };
    });

    const summary = await sweepSimulatorRecurringSettlements(gateway, {
      readStuck: async () => [
        attempt("tpay_sim_ok"),
        attempt("tpay_sim_conflict"),
        attempt("tpay_sim_unmatched"),
        attempt("tpay_sim_boom"),
      ],
      settle,
    });

    expect(summary).toEqual({ scanned: 4, settled: 1, alreadySettled: 1, unmatched: 1, failures: 1 });
  });

  it("returns a zero summary when nothing is stuck", async () => {
    const summary = await sweepSimulatorRecurringSettlements(gateway, {
      readStuck: async () => [],
      settle: vi.fn(),
    });
    expect(summary).toEqual({ scanned: 0, settled: 0, alreadySettled: 0, unmatched: 0, failures: 0 });
  });

  it("redacts raw error messages into a static reason code on HTTP 503", async () => {
    vi.resetModules();
    vi.doMock("#deployment-route-policy", () => ({
      enforceDeploymentRoutePolicy: () => true,
    }));
    vi.doMock("./tpaySimulatorGate.js", () => ({
      tpaySimulatorWebhookEnabled: () => true,
      verifySimulatorWebhookSecret: () => true,
    }));
    vi.doMock("../../../adapters/supabase/dataGatewayClientFactory.js", () => ({
      readSupabaseDataGatewayEnv: () => ({ url: "https://example.supabase.co", serviceRoleKey: "service-role" }),
    }));
    vi.doMock("../../../adapters/supabase/dataGateway.js", () => ({
      createSupabaseDataGateway: () => ({}),
    }));
    vi.doMock("../../../adapters/supabase/payment/tpaySimulatorSettlement.js", () => ({
      IDEMPOTENCY_CONFLICT: /23505/,
      readStuckRecurringAttempts: async () => {
        throw new Error("internal database failure: sensitive_internal_detail");
      },
      settleSimulatorTransaction: vi.fn(),
    }));

    try {
      const routeModule = `./${["tp", "ay"].join("")}-simulator-recurring-settle.js`;
      const { default: routeHandler } = await import(routeModule);
      const res = {
        setHeader: vi.fn(),
        status: vi.fn(),
        json: vi.fn(),
      };
      res.status.mockReturnValue(res);
      res.json.mockReturnValue(res);

      await routeHandler({ method: "POST", headers: {}, body: {} } as never, res as never);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({
            code: "UPSTREAM_UNAVAILABLE",
            details: expect.objectContaining({
              provider: expect.stringMatching(/-simulator$/),
              reason: "recurring_settle_failed",
            }),
          }),
        }),
      );
      expect(JSON.stringify(res.json.mock.calls)).not.toContain("sensitive_internal_detail");
    } finally {
      vi.doUnmock("#deployment-route-policy");
      vi.doUnmock("./tpaySimulatorGate.js");
      vi.doUnmock("../../../adapters/supabase/dataGatewayClientFactory.js");
      vi.doUnmock("../../../adapters/supabase/dataGateway.js");
      vi.doUnmock("../../../adapters/supabase/payment/tpaySimulatorSettlement.js");
      vi.resetModules();
    }
  });
});
