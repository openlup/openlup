import { describe, expect, it } from "vitest";
import {
  runHelpdeskPortConformance,
  type CreateHelpdeskTicketRequest,
  type CreateHelpdeskTicketResult,
  type GetHelpdeskTicketRequest,
  type GetHelpdeskTicketResult,
  type HelpdeskPort,
  type HelpdeskPortCapabilities,
  type HelpdeskPortTestSubject,
  type HelpdeskTicketSnapshot,
  type SyncHelpdeskCustomerContextRequest,
  type SyncHelpdeskCustomerContextResult,
} from "../../src/account-support/index.js";
import type { HelpdeskPort as ContractHelpdeskPort } from "../../src/account-support/contracts/index.js";

const CANARY_SECRET = "synthetic-canary/token+42";
const SIMPLE_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const SAFE_TICKET_REF_PATTERN = /^[a-zA-Z0-9._-]{1,160}$/u;

interface SyntheticAdapterOptions {
  readonly capabilities?: Partial<HelpdeskPortCapabilities>;
  readonly omitSyncMethod?: boolean;
  readonly nonIdempotentCreate?: boolean;
  readonly nonIdempotentSync?: boolean;
  readonly ignoreCreateValidationIo?: boolean;
  readonly ignoreUnsafeRefIo?: boolean;
  readonly leakCanaryOnTransient?: boolean;
  readonly throwOnTransient?: boolean;
  readonly nonRetryableTransient?: boolean;
  readonly transientMode?: boolean;
  readonly nonMonotonicReadback?: boolean;
  readonly mismatchReadbackSubject?: boolean;
}

function createSyntheticHelpdeskAdapter(options?: SyntheticAdapterOptions): {
  readonly adapter: HelpdeskPort;
  readonly readIoCount: () => number;
} {
  let ioCount = 0;
  let ticketCounter = 0;
  let customerCounter = 0;
  const ticketsByIdempotencyKey = new Map<string, HelpdeskTicketSnapshot>();
  const ticketsByRef = new Map<string, HelpdeskTicketSnapshot>();
  const syncedByIdempotencyKey = new Map<string, string>();

  const resolvedCapabilities: HelpdeskPortCapabilities = {
    providerKind: options?.capabilities?.providerKind ?? "synthetic_helpdesk",
    supportsTicketCreate: options?.capabilities?.supportsTicketCreate ?? true,
    supportsTicketReply: options?.capabilities?.supportsTicketReply ?? true,
    supportsCustomerContextSync: options?.capabilities?.supportsCustomerContextSync ?? true,
    supportsOrderTimelineLink: options?.capabilities?.supportsOrderTimelineLink ?? true,
    supportsWebhookVerification: options?.capabilities?.supportsWebhookVerification ?? false,
  };

  const baseAdapter: HelpdeskPort = {
    capabilities: () => ({ ...resolvedCapabilities }),

    async createTicket(request: CreateHelpdeskTicketRequest): Promise<CreateHelpdeskTicketResult> {
      const idempotencyKey = request.idempotencyKey.trim();
      const subject = request.subject.trim();
      const body = request.body.trim();
      const customerEmail = request.customerEmail.trim();

      if (
        idempotencyKey.length === 0 ||
        subject.length === 0 ||
        body.length === 0 ||
        !SIMPLE_EMAIL_PATTERN.test(customerEmail)
      ) {
        if (options?.ignoreCreateValidationIo) {
          ioCount += 1;
        }
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Ticket request failed input validation.",
        };
      }

      ioCount += 1;

      if (options?.transientMode) {
        if (options.throwOnTransient) {
          throw new Error(
            options.leakCanaryOnTransient
              ? `Upstream transport failure with ${CANARY_SECRET}`
              : "Simulated upstream transport failure",
          );
        }
        if (options.leakCanaryOnTransient) {
          return {
            outcome: "refused",
            reason: "provider_unavailable",
            retryable: true,
            message: `Upstream gateway rejected credentials ${CANARY_SECRET}`,
          };
        }
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: !options.nonRetryableTransient,
          message: "Helpdesk provider rate limit exceeded; retry later.",
        };
      }

      const existing = ticketsByIdempotencyKey.get(idempotencyKey);
      if (existing && !options?.nonIdempotentCreate) {
        return {
          outcome: "created",
          ticketReference: existing.ticketReference,
          status: existing.status,
          ticketUrl: existing.ticketUrl,
          retryable: false,
        };
      }

      ticketCounter += 1;
      const ticketReference = `tkt_${ticketCounter}`;
      const snapshot: HelpdeskTicketSnapshot = {
        ticketReference,
        subject: options?.mismatchReadbackSubject ? "Corrupted subject" : subject,
        status: "open",
        priority: request.priority ?? "normal",
        customerEmail,
        orderRef: request.orderRef,
        subscriptionRef: request.subscriptionRef,
        tags: request.tags,
        ticketUrl: `https://support.example.com/tickets/${ticketReference}`,
        createdAtIso: "2026-12-07T10:00:00Z",
        updatedAtIso: options?.nonMonotonicReadback
          ? "2026-12-07T09:55:00Z"
          : "2026-12-07T10:00:05Z",
      };
      ticketsByIdempotencyKey.set(idempotencyKey, snapshot);
      ticketsByRef.set(ticketReference, snapshot);

      return {
        outcome: "created",
        ticketReference,
        status: snapshot.status,
        ticketUrl: snapshot.ticketUrl,
        retryable: false,
      };
    },

    async getTicket(request: GetHelpdeskTicketRequest): Promise<GetHelpdeskTicketResult> {
      const ref = request.ticketReference;
      if (!SAFE_TICKET_REF_PATTERN.test(ref)) {
        if (options?.ignoreUnsafeRefIo) {
          ioCount += 1;
        }
        return {
          outcome: "refused",
          reason: "invalid_request",
          retryable: false,
          message: "Ticket reference contains invalid or unsafe characters.",
        };
      }

      ioCount += 1;
      const found = ticketsByRef.get(ref);
      if (!found) {
        return {
          outcome: "not_found",
          retryable: false,
          message: "Ticket reference was not found.",
        };
      }

      return {
        outcome: "found",
        ticket: found,
        retryable: false,
      };
    },
  };

  if (resolvedCapabilities.supportsCustomerContextSync && !options?.omitSyncMethod) {
    return {
      adapter: {
        ...baseAdapter,
        async syncCustomerContext(
          request: SyncHelpdeskCustomerContextRequest,
        ): Promise<SyncHelpdeskCustomerContextResult> {
          const idempotencyKey = request.idempotencyKey.trim();
          const customerEmail = request.customerEmail.trim();
          if (idempotencyKey.length === 0 || !SIMPLE_EMAIL_PATTERN.test(customerEmail)) {
            return {
              outcome: "refused",
              reason: "invalid_request",
              retryable: false,
              message: "Customer context sync request failed input validation.",
            };
          }

          ioCount += 1;
          const existing = syncedByIdempotencyKey.get(idempotencyKey);
          if (existing && !options?.nonIdempotentSync) {
            return {
              outcome: "synced",
              externalCustomerReference: existing,
              retryable: false,
            };
          }

          customerCounter += 1;
          const externalCustomerReference = `cust_${customerCounter}`;
          syncedByIdempotencyKey.set(idempotencyKey, externalCustomerReference);
          return {
            outcome: "synced",
            externalCustomerReference,
            retryable: false,
          };
        },
      },
      readIoCount: () => ioCount,
    };
  }

  return { adapter: baseAdapter, readIoCount: () => ioCount };
}

function defaultCreateRequest(): CreateHelpdeskTicketRequest {
  return {
    idempotencyKey: "idem-ticket-de-001",
    subject: "Delivery date question for order ORD-2026-1001",
    body: "Could you confirm the scheduled dispatch window for my upcoming subscription box?",
    customerEmail: "alex.buyer@example.com",
    customerName: "Alex Buyer",
    orderRef: "ORD-2026-1001",
    subscriptionRef: "SUB-2026-0042",
    tags: ["subscription", "delivery"],
    priority: "normal",
    channel: "web",
  };
}

function defaultSyncRequest(): SyncHelpdeskCustomerContextRequest {
  return {
    idempotencyKey: "idem-sync-de-001",
    customerEmail: "alex.buyer@example.com",
    customerRef: "CUS-2026-001",
    displayName: "Alex Buyer",
    locale: "de-DE",
    countryCode: "DE",
    activeSubscriptionCount: 1,
    totalOrderCount: 4,
    recentOrderRefs: ["ORD-2026-1001"],
    tags: ["active-subscriber"],
  };
}

function createSubject(
  options?: SyntheticAdapterOptions,
  overrides?: Partial<HelpdeskPortTestSubject>,
): HelpdeskPortTestSubject {
  const supportsSync = options?.capabilities?.supportsCustomerContextSync ?? true;
  return {
    id: "synthetic-helpdesk-subject",
    createTicket: () => {
      const { adapter, readIoCount } = createSyntheticHelpdeskAdapter(options);
      return { adapter, request: defaultCreateRequest(), readIoCount };
    },
    notFoundTicket: () => {
      const { adapter, readIoCount } = createSyntheticHelpdeskAdapter(options);
      return { adapter, request: { ticketReference: "tkt_missing_404" }, readIoCount };
    },
    transientError: () => {
      const { adapter, readIoCount } = createSyntheticHelpdeskAdapter({
        ...options,
        transientMode: true,
      });
      return { adapter, request: defaultCreateRequest(), readIoCount };
    },
    ...(supportsSync
      ? {
          syncCustomerContext: () => {
            const { adapter, readIoCount } = createSyntheticHelpdeskAdapter(options);
            return { adapter, request: defaultSyncRequest(), readIoCount };
          },
        }
      : {}),
    sensitiveValues: [CANARY_SECRET],
    ...overrides,
  };
}

describe("HelpdeskPort conformance runner", () => {
  it("passes a conformant synthetic adapter with full capabilities and records evidence", async () => {
    const { adapter } = createSyntheticHelpdeskAdapter();
    const contractCheck: ContractHelpdeskPort = adapter;
    expect(contractCheck.capabilities().providerKind).toBe("synthetic_helpdesk");

    const evidence = await runHelpdeskPortConformance(createSubject());

    expect(evidence.subjectId).toBe("synthetic-helpdesk-subject");
    expect(evidence.providerKind).toBe("synthetic_helpdesk");
    expect(evidence.capabilities.supportsCustomerContextSync).toBe(true);
    expect(evidence.ledger.some((entry) => entry.scenario === "create-ticket" && entry.role === "happy")).toBe(true);
    expect(
      evidence.ledger.some((entry) => entry.scenario === "create-ticket-idempotency" && entry.role === "idempotency"),
    ).toBe(true);
    expect(
      evidence.ledger.some((entry) => entry.scenario === "get-ticket-readback" && entry.role === "readback"),
    ).toBe(true);
    expect(
      evidence.ledger.some((entry) => entry.scenario === "transient-error" && entry.role === "transient-error"),
    ).toBe(true);
    expect(
      evidence.ledger.some(
        (entry) => entry.scenario === "sync-customer-context-idempotency" && entry.role === "context-sync",
      ),
    ).toBe(true);

    const zeroIoEntries = evidence.ledger.filter((entry) => entry.role === "zero-io-refusal");
    expect(zeroIoEntries.length).toBeGreaterThanOrEqual(18);
    expect(zeroIoEntries.every((entry) => entry.ioDelta === 0)).toBe(true);
  });

  it("passes a conformant adapter that does not support customer context sync", async () => {
    const evidence = await runHelpdeskPortConformance(
      createSubject({ capabilities: { supportsCustomerContextSync: false } }),
    );

    expect(evidence.capabilities.supportsCustomerContextSync).toBe(false);
    expect(evidence.ledger.some((entry) => entry.role === "context-sync")).toBe(false);
  });

  it("rejects invalid providerKind in capabilities projection", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ capabilities: { providerKind: "INVALID SPACE!" } })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:invalid_capabilities");
  });

  it("rejects capability drift across scenario harnesses", async () => {
    await expect(
      runHelpdeskPortConformance(
        createSubject(undefined, {
          notFoundTicket: () => {
            const { adapter, readIoCount } = createSyntheticHelpdeskAdapter({
              capabilities: { supportsWebhookVerification: true },
            });
            return { adapter, request: { ticketReference: "tkt_missing_404" }, readIoCount };
          },
        }),
      ),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:capability_drift");
  });

  it("rejects non-idempotent createTicket implementations", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ nonIdempotentCreate: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:create_idempotency_reference_mismatch");
  });

  it("rejects readback with non-monotonic timestamps", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ nonMonotonicReadback: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:readback_non_monotonic_timestamps");
  });

  it("rejects readback with mismatched subject", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ mismatchReadbackSubject: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:readback_subject_mismatch");
  });

  it("rejects createTicket validation refusal that performs I/O", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ ignoreCreateValidationIo: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects unsafe ticketReference refusal that performs I/O", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ ignoreUnsafeRefIo: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:refusal_performed_io");
  });

  it("rejects secret canary leaks in refusal messages", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ leakCanaryOnTransient: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:secret_leak");
  });

  it("rejects secret canary leaks in thrown exceptions", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ throwOnTransient: true, leakCanaryOnTransient: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:secret_leak");
  });

  it("rejects uncaught exceptions on transient provider errors", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ throwOnTransient: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:uncaught_throw");
  });

  it("rejects transient errors marked non-retryable", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ nonRetryableTransient: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:invalid_transient_error_result");
  });

  it("rejects missing syncCustomerContext method when capability is declared true", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ omitSyncMethod: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:missing_sync_customer_context_method");
  });

  it("rejects non-idempotent syncCustomerContext implementations", async () => {
    await expect(
      runHelpdeskPortConformance(createSubject({ nonIdempotentSync: true })),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:sync_idempotency_reference_mismatch");
  });

  it("rejects Proxy adapters", async () => {
    await expect(
      runHelpdeskPortConformance(
        createSubject(undefined, {
          createTicket: () => {
            const { adapter, readIoCount } = createSyntheticHelpdeskAdapter();
            return {
              adapter: new Proxy(adapter, {}),
              request: defaultCreateRequest(),
              readIoCount,
            };
          },
        }),
      ),
    ).rejects.toThrow("HELPDESK_PORT_CONFORMANCE:proxy_rejected");
  });
});
