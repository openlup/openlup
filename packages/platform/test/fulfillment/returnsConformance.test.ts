import { describe, expect, it } from "vitest";
import type {
  CancelReturnRequest,
  CancelReturnResult,
  CreateReturnRequest,
  CreateReturnResult,
  GetReturnStatusRequest,
  GetReturnStatusResult,
  ReturnsPort,
  ReturnsPortCapabilities,
} from "../../src/fulfillment/index.js";
import type {
  ReturnsPort as ContractReturnsPort,
} from "../../src/fulfillment/contracts/index.js";
import {
  runReturnsPortConformance,
  type ReturnsPortTestSubject,
  type ReturnsScenarioHarness,
} from "../../src/fulfillment/testing/index.js";

const SAFE_RMA_REFERENCE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const CANARY_SECRET = "synthetic-canary/secret+99";
const CANARY_EMAIL = "buyer.canary@example.test";

interface SyntheticReturnsAdapterOptions {
  readonly capabilities?: ReturnsPortCapabilities;
  readonly nonDeterministicCapabilities?: boolean;
  readonly nonIdempotentCreate?: boolean;
  readonly ignoreOrderRefGuard?: boolean;
  readonly ignoreItemsGuard?: boolean;
  readonly ignoreQuantityGuard?: boolean;
  readonly ignoreIdempotencyKeyGuard?: boolean;
  readonly ignoreUnsafeRmaGuard?: boolean;
  readonly unsafeLabelUrl?: boolean;
  readonly simulateTransientFailure?: boolean;
  readonly nonRetryableTransientFailure?: boolean;
  readonly throwOnTransientFailure?: boolean;
  readonly leakCanaryOnFailure?: boolean;
  readonly leakCanaryInThrownError?: boolean;
  readonly notFoundRetryable?: boolean;
  readonly omitCancelMethod?: boolean;
  readonly ignoreCancelUnsafeRmaGuard?: boolean;
}

function createSyntheticReturnsAdapter(options?: SyntheticReturnsAdapterOptions): {
  readonly adapter: ReturnsPort;
  readonly readIoCount: () => number;
} {
  let ioCount = 0;
  let createCounter = 0;
  let capabilitiesCallCount = 0;
  const createdByKey = new Map<string, Extract<CreateReturnResult, { readonly outcome: "created" }>>();
  const cancelledByKey = new Map<string, Extract<CancelReturnResult, { readonly outcome: "cancelled" }>>();

  const baseCapabilities: ReturnsPortCapabilities = options?.capabilities ?? {
    providerKind: "synthetic_returns",
    supportsRmaCreate: true,
    supportsReturnLabel: true,
    supportsExchange: true,
    supportsInspectionWebhook: true,
    supportedCountries: ["DE", "US"],
  };

  const baseAdapter: ReturnsPort = {
    capabilities(): ReturnsPortCapabilities {
      capabilitiesCallCount += 1;
      if (options?.nonDeterministicCapabilities && capabilitiesCallCount > 1) {
        return {
          ...baseCapabilities,
          supportsExchange: !baseCapabilities.supportsExchange,
        };
      }
      return {
        ...baseCapabilities,
        ...(baseCapabilities.supportedCountries
          ? { supportedCountries: [...baseCapabilities.supportedCountries] }
          : {}),
      };
    },

    async createReturn(request: CreateReturnRequest): Promise<CreateReturnResult> {
      if (request.orderRef.trim().length === 0) {
        if (options?.ignoreOrderRefGuard) ioCount += 1;
        return {
          outcome: "refused",
          reason: "invalid_input",
          message: "orderRef must be non-blank.",
          retryable: false,
        };
      }
      if (request.idempotencyKey.trim().length === 0) {
        if (options?.ignoreIdempotencyKeyGuard) ioCount += 1;
        return {
          outcome: "refused",
          reason: "invalid_input",
          message: "idempotencyKey must be non-blank.",
          retryable: false,
        };
      }
      if (!Array.isArray(request.items) || request.items.length === 0) {
        if (options?.ignoreItemsGuard) ioCount += 1;
        return {
          outcome: "refused",
          reason: "invalid_input",
          message: "items must contain at least one return line item.",
          retryable: false,
        };
      }
      for (const item of request.items) {
        if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
          if (options?.ignoreQuantityGuard) ioCount += 1;
          return {
            outcome: "refused",
            reason: "invalid_input",
            message: "Each return item must have a positive integer quantity.",
            retryable: false,
          };
        }
      }

      ioCount += 1;

      if (options?.leakCanaryInThrownError) {
        throw new Error(`Upstream crash for ${CANARY_EMAIL} with ${CANARY_SECRET}`);
      }
      if (options?.throwOnTransientFailure) {
        throw new Error("Simulated upstream socket timeout");
      }
      if (options?.leakCanaryOnFailure) {
        return {
          outcome: "refused",
          reason: "provider_unavailable",
          message: `Upstream error for ${CANARY_EMAIL}: ${CANARY_SECRET}`,
          retryable: true,
        };
      }
      if (options?.simulateTransientFailure) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          message: "Upstream rate limit exceeded; retry with backoff.",
          retryable: options?.nonRetryableTransientFailure ? false : true,
        };
      }

      const existing = createdByKey.get(request.idempotencyKey);
      if (existing && !options?.nonIdempotentCreate) {
        return existing;
      }

      createCounter += 1;
      const rmaReference = options?.nonIdempotentCreate
        ? `rma_ref_${createCounter}`
        : `rma_${request.orderRef.trim().replace(/[^A-Za-z0-9_-]/gu, "_")}`;
      const created: Extract<CreateReturnResult, { readonly outcome: "created" }> = {
        outcome: "created",
        rmaReference,
        rmaNumber: `RMA-2026-${String(createCounter).padStart(4, "0")}`,
        status: "label_issued",
        labelUrl: options?.unsafeLabelUrl
          ? "http://insecure.example.test/labels/rma-001.pdf"
          : "https://returns.example.test/labels/rma-001.pdf",
        portalUrl: "https://returns.example.test/portal/rma-001",
        retryable: false,
      };
      createdByKey.set(request.idempotencyKey, created);
      return created;
    },

    async getReturnStatus(request: GetReturnStatusRequest): Promise<GetReturnStatusResult> {
      const ref = request.rmaReference;
      if (!SAFE_RMA_REFERENCE_PATTERN.test(ref)) {
        if (options?.ignoreUnsafeRmaGuard) ioCount += 1;
        return {
          outcome: "refused",
          reason: "invalid_input",
          message: "rmaReference contains disallowed characters or is empty.",
          retryable: false,
        };
      }
      ioCount += 1;
      if (ref === "rma_missing_404") {
        return {
          outcome: "refused",
          reason: "not_found",
          message: "Return authorization was not found.",
          retryable: options?.notFoundRetryable ?? false,
        };
      }
      return {
        outcome: "found",
        rmaReference: ref,
        rmaNumber: "RMA-2026-0001",
        status: "in_transit",
        updatedAtIso: "2026-12-05T11:30:00Z",
        labelUrl: "https://returns.example.test/labels/rma-001.pdf",
        portalUrl: "https://returns.example.test/portal/rma-001",
        retryable: false,
      };
    },
  };

  if (!options?.omitCancelMethod) {
    return {
      adapter: {
        ...baseAdapter,
        async cancelReturn(request: CancelReturnRequest): Promise<CancelReturnResult> {
          if (!SAFE_RMA_REFERENCE_PATTERN.test(request.rmaReference)) {
            if (options?.ignoreCancelUnsafeRmaGuard) ioCount += 1;
            return {
              outcome: "refused",
              reason: "invalid_input",
              message: "rmaReference contains disallowed characters or is empty.",
              retryable: false,
            };
          }
          if (request.idempotencyKey.trim().length === 0) {
            return {
              outcome: "refused",
              reason: "invalid_input",
              message: "idempotencyKey must be non-blank.",
              retryable: false,
            };
          }
          ioCount += 1;
          const existing = cancelledByKey.get(request.idempotencyKey);
          if (existing) return existing;
          const cancelled: Extract<CancelReturnResult, { readonly outcome: "cancelled" }> = {
            outcome: "cancelled",
            rmaReference: request.rmaReference,
            status: "cancelled",
            retryable: false,
          };
          cancelledByKey.set(request.idempotencyKey, cancelled);
          return cancelled;
        },
      },
      readIoCount: () => ioCount,
    };
  }

  return { adapter: baseAdapter, readIoCount: () => ioCount };
}

function makeValidCreateRequest(): CreateReturnRequest {
  return {
    idempotencyKey: "idem-return-de-1001",
    orderRef: "ORD-DE-1001",
    countryCode: "DE",
    customerEmail: CANARY_EMAIL,
    resolution: "refund",
    items: [
      {
        sku: "SKU-WIDGET-001",
        quantity: 1,
        reason: "size_mismatch",
        note: "Customer requested return within 14 days",
      },
    ],
  };
}

function createValidSubject(
  options?: SyntheticReturnsAdapterOptions,
  overrides?: Partial<ReturnsPortTestSubject>,
): ReturnsPortTestSubject {
  const validCreate = (): ReturnsScenarioHarness<CreateReturnRequest> => {
    const { adapter, readIoCount } = createSyntheticReturnsAdapter(options);
    return {
      adapter,
      request: makeValidCreateRequest(),
      readIoCount,
    };
  };

  const statusReadback = (): ReturnsScenarioHarness<GetReturnStatusRequest> => {
    const { adapter, readIoCount } = createSyntheticReturnsAdapter(options);
    return {
      adapter,
      request: { rmaReference: "rma_ORD-DE-1001" },
      readIoCount,
    };
  };

  const notFoundStatus = (): ReturnsScenarioHarness<GetReturnStatusRequest> => {
    const { adapter, readIoCount } = createSyntheticReturnsAdapter(options);
    return {
      adapter,
      request: { rmaReference: "rma_missing_404" },
      readIoCount,
    };
  };

  const transientFailure = (): ReturnsScenarioHarness<CreateReturnRequest> => {
    const { adapter, readIoCount } = createSyntheticReturnsAdapter({
      ...options,
      simulateTransientFailure: true,
    });
    return {
      adapter,
      request: makeValidCreateRequest(),
      readIoCount,
    };
  };

  const cancelReturn = (): ReturnsScenarioHarness<CancelReturnRequest> => {
    const { adapter, readIoCount } = createSyntheticReturnsAdapter(options);
    return {
      adapter,
      request: {
        rmaReference: "rma_ORD-DE-1001",
        idempotencyKey: "idem-cancel-de-1001",
        reason: "customer_changed_mind",
      },
      readIoCount,
    };
  };

  return {
    id: "synthetic-returns-adapter",
    validCreate,
    statusReadback,
    notFoundStatus,
    transientFailure,
    cancelReturn,
    sensitiveValues: [CANARY_SECRET, CANARY_EMAIL],
    ...overrides,
  };
}

describe("ReturnsPort contract & runReturnsPortConformance", () => {
  it("re-exports ReturnsPort consistently from fulfillment and fulfillment/contracts", () => {
    const { adapter } = createSyntheticReturnsAdapter();
    const fromContracts: ContractReturnsPort = adapter;
    const fromRoot: ReturnsPort = fromContracts;
    expect(fromRoot.capabilities().providerKind).toBe("synthetic_returns");
  });

  it("passes full conformance for a compliant synthetic adapter with cancelReturn and notFoundStatus", async () => {
    const evidence = await runReturnsPortConformance(createValidSubject());

    expect(evidence.subjectId).toBe("synthetic-returns-adapter");
    expect(evidence.providerKind).toBe("synthetic_returns");
    expect(evidence.capabilities).toEqual({
      providerKind: "synthetic_returns",
      supportsRmaCreate: true,
      supportsReturnLabel: true,
      supportsExchange: true,
      supportsInspectionWebhook: true,
      supportedCountries: ["DE", "US"],
    });
    expect(evidence.ledger.some((e) => e.scenario === "valid-create" && e.role === "happy")).toBe(true);
    expect(evidence.ledger.some((e) => e.scenario === "create-idempotency" && e.role === "idempotency")).toBe(true);
    expect(evidence.ledger.some((e) => e.scenario === "status-readback" && e.role === "readback")).toBe(true);
    expect(evidence.ledger.some((e) => e.scenario === "not-found-status" && e.role === "not-found")).toBe(true);
    expect(evidence.ledger.some((e) => e.scenario === "transient-failure" && e.role === "transient-failure")).toBe(true);
    expect(evidence.ledger.some((e) => e.scenario === "cancel-return-idempotency" && e.role === "cancel")).toBe(true);

    const zeroIoEntries = evidence.ledger.filter((e) => e.role === "zero-io-refusal");
    expect(zeroIoEntries.length).toBe(15);
    expect(zeroIoEntries.every((e) => e.ioDelta === 0)).toBe(true);
  });

  it("passes conformance when optional cancelReturn and notFoundStatus are omitted", async () => {
    const subject = createValidSubject(
      { omitCancelMethod: true },
      { cancelReturn: undefined, notFoundStatus: undefined },
    );
    const evidence = await runReturnsPortConformance(subject);
    expect(evidence.ledger.some((e) => e.role === "cancel")).toBe(false);
    expect(evidence.ledger.some((e) => e.role === "not-found")).toBe(false);
  });

  it("rejects non-deterministic capabilities() projection", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ nonDeterministicCapabilities: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:non_deterministic_capabilities");
  });

  it("rejects invalid capabilities schema (duplicate country codes)", async () => {
    await expect(
      runReturnsPortConformance(
        createValidSubject({
          capabilities: {
            providerKind: "synthetic_returns",
            supportsRmaCreate: true,
            supportsReturnLabel: false,
            supportsExchange: false,
            supportsInspectionWebhook: false,
            supportedCountries: ["DE", "DE"],
          },
        }),
      ),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:invalid_capabilities");
  });

  it("rejects capability drift across harnesses", async () => {
    const base = createValidSubject();
    await expect(
      runReturnsPortConformance({
        ...base,
        statusReadback: () => {
          const { adapter, readIoCount } = createSyntheticReturnsAdapter({
            capabilities: {
              providerKind: "synthetic_returns",
              supportsRmaCreate: true,
              supportsReturnLabel: false,
              supportsExchange: true,
              supportsInspectionWebhook: true,
              supportedCountries: ["DE", "US"],
            },
          });
          return { adapter, request: { rmaReference: "rma_ORD-DE-1001" }, readIoCount };
        },
      }),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:capability_drift");
  });

  it("rejects non-idempotent createReturn returning different rmaReference on retry", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ nonIdempotentCreate: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:create_idempotency_mismatch");
  });

  it("rejects non-https labelUrl in createReturn result", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ unsafeLabelUrl: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:invalid_create_result_shape");
  });

  it("rejects createReturn performing I/O on empty orderRef", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ ignoreOrderRefGuard: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects createReturn performing I/O on empty items", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ ignoreItemsGuard: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects createReturn performing I/O on non-positive quantity", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ ignoreQuantityGuard: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects createReturn performing I/O on blank idempotencyKey", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ ignoreIdempotencyKeyGuard: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects getReturnStatus performing I/O on unsafe rmaReference", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ ignoreUnsafeRmaGuard: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects cancelReturn performing I/O on unsafe rmaReference", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ ignoreCancelUnsafeRmaGuard: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects sensitive canary leak in failure response message", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ leakCanaryOnFailure: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:secret_leak");
  });

  it("rejects sensitive canary leak in thrown error", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ leakCanaryInThrownError: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:secret_leak");
  });

  it("rejects transient failure marked non-retryable", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ nonRetryableTransientFailure: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:invalid_transient_failure");
  });

  it("rejects uncaught throw on transient failure", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ throwOnTransientFailure: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:uncaught_throw");
  });

  it("rejects not_found marked retryable", async () => {
    await expect(
      runReturnsPortConformance(createValidSubject({ notFoundRetryable: true })),
    ).rejects.toThrow("RETURNS_PORT_CONFORMANCE:invalid_not_found_result");
  });

  it("rejects Proxy subject", async () => {
    const proxied = new Proxy(createValidSubject(), {});
    await expect(runReturnsPortConformance(proxied)).rejects.toThrow("RETURNS_PORT_CONFORMANCE:proxy_rejected");
  });
});
