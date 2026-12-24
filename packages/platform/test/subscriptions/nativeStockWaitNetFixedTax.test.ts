import { describe, expect, it, vi } from "vitest";
import { createNativeSubscriptionBinding } from "../../src/subscriptions/nativeSubscriptionBinding.js";
import type { NativeRenewalCodec, SubscriptionQueryExecutor } from "../../src/subscriptions/postgresRenewalStore.js";
import type { RenewalFrozenSnapshot, RenewalReadback } from "../../src/subscriptions/contracts/renewal.js";
import { effectsFixture } from "./renewalEffectsFixture.js";

function netFixedCandidateFixture(options: {
  now: string;
  taxCalculationExpiresAt?: string;
  operationState: RenewalReadback["state"];
  terminalReason?: string | null;
  claimAcquired?: boolean;
  predecessor?: boolean;
  skipSubscription?: (id: string) => Promise<boolean>;
  caseId?: null;
}) {
  const f = effectsFixture();
  const scheduledAt = "2026-10-20T12:00:00.000Z";
  const snapshot: RenewalFrozenSnapshot = {
    ...f.snapshot,
    scheduledAt,
    scheduledInstant: Date.parse(scheduledAt),
    pricingSnapshot: {
      ...f.snapshot.pricingSnapshot,
      pricingMode: "net_fixed",
      taxAmountMinor: 80,
      taxCalculationRef: "taxcalc_stock_wait_1",
      taxEvidenceDigest: "a".repeat(64),
      ...(options.taxCalculationExpiresAt !== undefined
        ? { taxCalculationExpiresAt: options.taxCalculationExpiresAt }
        : {}),
    },
  };
  const operation: RenewalReadback = {
    ...f.op,
    scheduledAt,
    scheduledInstant: Date.parse(scheduledAt),
    state: options.operationState,
    terminalOutcome: options.operationState === "refused" ? "refused" : null,
    terminalReason: options.terminalReason ?? null,
    cycleSnapshot: snapshot,
    acquired: options.claimAcquired ?? true,
  };
  const wire = { wire: "net-fixed-stock-wait", scheduledAt };
  const bindingRef = {
    caseId: options.caseId === null ? null : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    cycleId: null,
    orderId: null,
    paymentId: null,
    engineIdempotencyKey: operation.identityKey,
  };
  const calls: Array<{ sql: string; values: unknown[] | undefined }> = [];
  const query = vi.fn<SubscriptionQueryExecutor["query"]>(async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("FROM public.subscription_retry_obligations")) return { rows: [] };
    if (sql.includes("to_regprocedure('public.subscription_stock_wait_job_candidates")) return { rows: [{ available: !options.predecessor }] };
    if (sql.includes("subscription_stock_wait_candidates(")) return { rows: [{ response: [] }] };
    if (sql.includes("subscription_stock_wait_job_candidates")) {
      return { rows: [{ response: { snapshot: wire, binding: bindingRef } }] };
    }
    if (sql.includes("subscription_read_renewal")) {
      return { rows: [{ response: operation }] };
    }
    if (sql.includes("subscription_claim_due_renewal")) {
      return {
        rows: [{
          response: {
            ...operation,
            claimToken: "claimed-token-2",
            claimGeneration: 2,
            acquired: options.claimAcquired ?? true,
            reason: (options.claimAcquired ?? true) ? "lease_taken_over" : "lease_active",
          },
        }],
      };
    }
    if (sql.includes("subscription_refuse_renewal_preflight")) {
      return {
        rows: [{
          response: {
            ...operation,
            state: "refused",
            terminalOutcome: "refused",
            terminalReason: String(values?.[2] ?? "tax_deferral_cap_exceeded"),
            replayed: false,
            acquired: false,
          },
        }],
      };
    }
    if (sql.includes("subscription_stock_wait_admit")) {
      return {
        rows: [{
          response: {
            ...operation,
            state: "reserved",
            terminalOutcome: null,
            terminalReason: null,
            acquired: true,
            replayed: false,
            waiting: false,
            caseId: bindingRef.caseId,
            reservationId: "res-acquired",
          },
        }],
      };
    }
    if (sql.includes("subscription_delivery_alignment_get_mode")) {
      return { rows: [{ existing_cycle: false, mode: "off", captured_case: false }] };
    }
    if (sql.includes("subscription_delivery_alignment_admit_renewal")) {
      return { rows: [{ response: { allowed: true, state: "off", reason: "off" } }] };
    }
    if (sql.includes("SELECT t.delivery_admission")) {
      return { rows: [{ delivery_admission: "allowed", delivery_block_reason: null }] };
    }
    if (sql.includes("SELECT t.authorization_ref")) {
      return {
        rows: [{
          authorization_ref: snapshot.authorizationRef,
          unattended_charge_authorized_at: snapshot.unattendedChargeAuthorizedAt,
          method_authorized: true,
        }],
      };
    }
    if (sql.includes("FROM public.subscription_renewal_operations") && sql.includes("WHERE id=$1::uuid")) {
      return { rows: [{ identity_key: operation.identityKey }] };
    }
    if (sql.includes("subscription_stock_wait_normal_due")) {
      return { rows: [] };
    }
    return { rows: [] };
  });

  const codec: NativeRenewalCodec = {
    due: () => ({ ...f.due, scheduledAt, scheduledInstant: Date.parse(scheduledAt) }),
    freeze: () => snapshot,
    encode: () => wire,
    decode: () => snapshot,
    readback: row => row as unknown as RenewalReadback,
    identity: () => operation.identityKey,
    fingerprint: () => snapshot.frozenFingerprint,
  };
  const unused = async (): Promise<never> => { throw new Error("unexpected_retry_call"); };
  const binding = createNativeSubscriptionBinding({
    enabled: true,
    population: "net-fixed-stock-wait",
    executor: { query },
    ...(options.skipSubscription ? { skipSubscription: options.skipSubscription } : {}),
    withTransaction: async work => work({ query }),
    withRunLease: async (_population, work) => work(),
    codec,
    settlement: () => f.deps.settlement,
    inventory: f.deps.inventory,
    paymentRails: f.deps.paymentRails,
    policy: f.deps.policy,
    retry: {
      readFrozenMandate: unused,
      retryInput: () => { throw new Error("unexpected_retry_input"); },
      payments: { execute: unused, readOutcome: unused },
      recoveredTemplate: "recovered",
    },
    failureTemplate: "failed",
    recoveryPath: "/recover",
    workerId: "stock-wait-worker",
    now: () => options.now,
    catalogue: { version: "test", migration: "test" },
    readiness: async () => ({
      state: "ready",
      candidate: { artifact: "test", configuration: "test", environment: "disposable", database: "test", schema: "complete" },
      loadedPackages: [],
      issues: [],
    }),
  });
  return { binding, calls, operation, snapshot, f };
}

describe("SUB-3: native stock-wait recovery for net_fixed renewals with expired frozen tax quotes", () => {
  it("keeps the original selector and skips separate cleanup on an admitted predecessor schema", async () => {
    const fx = netFixedCandidateFixture({ now: "2026-10-20T14:00:00.000Z", operationState: "refused", predecessor: true });
    expect(await fx.binding.services.run()).toEqual({ retries: [], renewals: [] });
    expect(fx.calls.filter(c => c.sql.includes("subscription_stock_wait_candidates("))).toHaveLength(1);
    expect(fx.calls.filter(c => c.sql.startsWith("SELECT public.subscription_stock_wait_job_"))).toHaveLength(0);
  });

  it.each([
    ["a waiting case", undefined, "UPDATE public.subscription_stock_wait_cases SET last_selected_at", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    ["an operation without a case", null, "UPDATE public.subscription_renewal_operations SET updated_at", undefined],
  ] as const)("moves %s to the end of the queue only when it is not skipped", async (_name, caseId, statement, id) => {
    for (const skipped of [false, true]) {
      const now = "2026-10-20T14:00:00.000Z";
      const fx = netFixedCandidateFixture({ now, taxCalculationExpiresAt: "2026-10-20T13:00:00.000Z", operationState: "refused",
        terminalReason: "inventory_unavailable", skipSubscription: async () => skipped, ...(caseId === null ? { caseId } : {}) });
      expect((await fx.binding.services.run() as { renewals: unknown[] }).renewals).toHaveLength(skipped ? 0 : 1);
      // The selection itself is undone each time that it has run.
      const selection = fx.calls.map(c => c.sql).filter(sql => sql.includes("SAVEPOINT") || sql.startsWith("SELECT public.subscription_stock_wait_job_candidates"));
      expect(selection[0]).toBe("SAVEPOINT stock_wait_selection");
      expect(selection.at(-1)).toBe("ROLLBACK TO SAVEPOINT stock_wait_selection");
      expect(fx.calls.filter(c => c.sql.startsWith(statement)).map(c => c.values)).toEqual(skipped ? [] : [[[id ?? fx.operation.identityKey], now]]);
    }
  });

  it.each(["refused", "reserved"] as const)(
    "defers before stock.admit within 72h when frozen tax quote expired (operation state=%s)",
    async operationState => {
      const fx = netFixedCandidateFixture({
        now: "2026-10-20T14:00:00.000Z",
        taxCalculationExpiresAt: "2026-10-20T13:00:00.000Z",
        operationState,
        terminalReason: operationState === "refused" ? "inventory_unavailable" : null,
      });

      const outcome = await fx.binding.services.run();
      expect(outcome).toMatchObject({
        renewals: [{
          subscriptionId: fx.snapshot.subscriptionId,
          operationId: fx.operation.operationId,
          identityKey: fx.operation.identityKey,
          status: "deferred",
          reason: "tax_calculation_expired",
          replayed: false,
        }],
      });
      expect(fx.calls.some(c => c.sql.includes("subscription_stock_wait_admit"))).toBe(false);
      expect(fx.calls.some(c => c.sql.includes("subscription_claim_due_renewal"))).toBe(false);
      expect(fx.calls.some(c => c.sql.includes("subscription_refuse_renewal_preflight"))).toBe(false);
      expect(fx.calls.some(c => c.sql.includes("subscription_delivery_alignment_admit_renewal"))).toBe(false);
    },
  );

  it("refuses past 72h cap directly for inventory_unavailable stock-wait operations without calling stock.admit", async () => {
    const now = "2026-10-23T12:00:01.000Z";
    const fx = netFixedCandidateFixture({
      now,
      taxCalculationExpiresAt: "2026-10-20T13:00:00.000Z",
      operationState: "refused",
      terminalReason: "inventory_unavailable",
    });

    const outcome = await fx.binding.services.run();
    expect(outcome).toMatchObject({
      renewals: [{
        subscriptionId: fx.snapshot.subscriptionId,
        operationId: fx.operation.operationId,
        status: "refused",
        reason: "tax_deferral_cap_exceeded",
      }],
    });
    expect(fx.calls.some(c => c.sql.includes("subscription_stock_wait_admit"))).toBe(false);
    expect(fx.calls.some(c => c.sql.includes("subscription_claim_due_renewal"))).toBe(false);
    const refuseCall = fx.calls.find(c => c.sql.includes("subscription_refuse_renewal_preflight"));
    expect(refuseCall?.values).toEqual([fx.operation.operationId, fx.operation.claimToken, "tax_deferral_cap_exceeded", now]);
  });

  it("takes over lease via claimDue and refuses past 72h cap for reserved stock_secured operations without calling stock.admit", async () => {
    const now = "2026-10-23T12:00:01.000Z";
    const fx = netFixedCandidateFixture({
      now,
      taxCalculationExpiresAt: "2026-10-20T13:00:00.000Z",
      operationState: "reserved",
      terminalReason: null,
    });

    const outcome = await fx.binding.services.run();
    expect(outcome).toMatchObject({
      renewals: [{
        subscriptionId: fx.snapshot.subscriptionId,
        operationId: fx.operation.operationId,
        status: "refused",
        reason: "tax_deferral_cap_exceeded",
      }],
    });
    expect(fx.calls.some(c => c.sql.includes("subscription_stock_wait_admit"))).toBe(false);
    expect(fx.calls.some(c => c.sql.includes("subscription_claim_due_renewal"))).toBe(true);
    const refuseCall = fx.calls.find(c => c.sql.includes("subscription_refuse_renewal_preflight"));
    expect(refuseCall?.values).toEqual([fx.operation.operationId, "claimed-token-2", "tax_deferral_cap_exceeded", now]);
  });

  it("still calls stock.admit normally when net_fixed frozen tax quote is not yet expired", async () => {
    const fx = netFixedCandidateFixture({
      now: "2026-10-20T12:30:00.000Z",
      taxCalculationExpiresAt: "2026-10-20T13:00:00.000Z",
      operationState: "refused",
      terminalReason: "inventory_unavailable",
    });

    const outcome = await fx.binding.services.run();
    expect(outcome).toMatchObject({
      renewals: [{ status: "succeeded" }],
    });
    expect(fx.calls.some(c => c.sql.includes("subscription_stock_wait_admit"))).toBe(true);
  });

  it("returns terminal_replay without stock.admit or preflight refusal when operation already terminated for a non-stock reason", async () => {
    const fx = netFixedCandidateFixture({
      now: "2026-10-23T12:00:01.000Z",
      taxCalculationExpiresAt: "2026-10-20T13:00:00.000Z",
      operationState: "refused",
      terminalReason: "tax_deferral_cap_exceeded",
    });

    const outcome = await fx.binding.services.run();
    expect(outcome).toMatchObject({
      renewals: [{ status: "terminal_replay", reason: "tax_deferral_cap_exceeded" }],
    });
    expect(fx.calls.some(c => c.sql.includes("subscription_stock_wait_admit"))).toBe(false);
    expect(fx.calls.some(c => c.sql.includes("subscription_refuse_renewal_preflight"))).toBe(false);
  });
});
