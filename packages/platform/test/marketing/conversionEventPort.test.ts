import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertConversionConsent,
  CONVERSION_EVENT_CONTRACT_VERSION,
  evaluateConversionConsent,
  summarizeConversionEventBatch,
  validateConversionEventPayload,
  type ConversionEventCapabilities,
  type ConversionEventPayload,
  type ConversionEventPort,
  type ConversionEventResult,
} from "../../src/marketing/index.js";
import {
  hashConversionUserIdentifiers,
  normalizeAndHashEmail,
  normalizeAndHashName,
  normalizeAndHashPhone,
  normalizeAndHashPostalCode,
} from "../../src/marketing/server/index.js";
import {
  runConversionEventPortConformance,
  type ConversionEventScenarioHarness,
} from "../../src/marketing/testing/index.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeSampleEvent(overrides: Partial<ConversionEventPayload> = {}): ConversionEventPayload {
  return {
    eventId: "evt-purchase-1001",
    eventName: "purchase",
    eventTimeIso: "2026-12-07T08:00:00.000Z",
    actionSource: "server",
    currency: "USD",
    valueMinor: 4999,
    orderId: "ord-1001",
    items: [
      {
        itemId: "sku-starter-box",
        itemName: "Starter Box",
        quantity: 1,
        unitPriceMinor: 4999,
      },
    ],
    user: {
      email: "  Buyer.Example@Example.Invalid  ",
      phone: "+1 (555) 234-5678",
      firstName: "  Alex   Marie ",
      lastName: "  Rivera ",
      postalCode: " 10001-2345 ",
      countryCode: "us",
      externalId: "cust-42",
    },
    consent: {
      marketingAnalytics: true,
      adUserData: true,
      adPersonalization: false,
    },
    customData: {
      checkout_mode: "subscription",
      renewal_cycle: 1,
    },
    ...overrides,
  };
}

interface ReferenceAdapterOptions {
  readonly capabilities?: Partial<ConversionEventCapabilities>;
  readonly ignoreConsent?: boolean;
  readonly leakRawPii?: boolean;
  readonly skipValidation?: boolean;
  readonly brokenDedup?: boolean;
  readonly batchSendOnAllDenied?: boolean;
}

function createReferenceHarness(options: ReferenceAdapterOptions = {}): ConversionEventScenarioHarness {
  const capabilities: ConversionEventCapabilities = {
    providerKind: "neutral-reference-conversions",
    supportedEvents: ["purchase", "begin_checkout", "add_to_cart", "view_item", "lead", "subscribe", "refund", "custom"],
    supportsBatch: true,
    maxBatchSize: 100,
    supportsDeduplication: true,
    requiresHashedIdentifiers: true,
    ...options.capabilities,
  };

  let ioCount = 0;
  const seenEventIds = new Set<string>();
  const sentPayloads: unknown[] = [];

  const prepareOutbound = (payload: ConversionEventPayload): Record<string, unknown> => ({
    eventId: payload.eventId,
    eventName: payload.eventName,
    eventTimeIso: payload.eventTimeIso,
    actionSource: payload.actionSource,
    currency: payload.currency,
    valueMinor: payload.valueMinor,
    user: options.leakRawPii ? payload.user : hashConversionUserIdentifiers(payload.user),
  });

  const adapter: ConversionEventPort = {
    capabilities,
    async sendEvent(payload: ConversionEventPayload): Promise<ConversionEventResult> {
      if (!options.ignoreConsent) {
        const decision = evaluateConversionConsent(payload.consent);
        if (!decision.allowed) {
          return {
            status: "skipped_no_consent",
            eventId: payload.eventId,
            providerKind: capabilities.providerKind,
            reason: decision.reason,
          };
        }
      }
      if (!options.skipValidation) {
        const validation = validateConversionEventPayload(payload);
        if (!validation.valid) {
          return {
            status: "refused",
            eventId: payload.eventId,
            providerKind: capabilities.providerKind,
            reason: "invalid_payload",
            retryable: false,
            message: validation.reason,
          };
        }
      }
      if (!options.brokenDedup && seenEventIds.has(payload.eventId)) {
        return {
          status: "deduplicated",
          eventId: payload.eventId,
          providerKind: capabilities.providerKind,
          providerEventId: `prov-${payload.eventId}`,
        };
      }
      ioCount += 1;
      seenEventIds.add(payload.eventId);
      sentPayloads.push(prepareOutbound(payload));
      return {
        status: "sent",
        eventId: payload.eventId,
        providerKind: capabilities.providerKind,
        providerEventId: `prov-${payload.eventId}`,
      };
    },
    async sendBatch(payloads: readonly ConversionEventPayload[]) {
      const results: ConversionEventResult[] = new Array(payloads.length);
      const eligible: Array<{ readonly index: number; readonly payload: ConversionEventPayload }> = [];

      for (let index = 0; index < payloads.length; index += 1) {
        const payload = payloads[index]!;
        const decision = evaluateConversionConsent(payload.consent);
        if (!decision.allowed) {
          results[index] = {
            status: "skipped_no_consent",
            eventId: payload.eventId,
            providerKind: capabilities.providerKind,
            reason: decision.reason,
          };
          continue;
        }
        const validation = validateConversionEventPayload(payload);
        if (!validation.valid) {
          results[index] = {
            status: "refused",
            eventId: payload.eventId,
            providerKind: capabilities.providerKind,
            reason: "invalid_payload",
            retryable: false,
            message: validation.reason,
          };
          continue;
        }
        if (seenEventIds.has(payload.eventId)) {
          results[index] = {
            status: "deduplicated",
            eventId: payload.eventId,
            providerKind: capabilities.providerKind,
            providerEventId: `prov-${payload.eventId}`,
          };
          continue;
        }
        eligible.push({ index, payload });
      }

      if (eligible.length > 0 || options.batchSendOnAllDenied) {
        ioCount += 1;
        sentPayloads.push(eligible.map((item) => prepareOutbound(item.payload)));
        for (const item of eligible) {
          seenEventIds.add(item.payload.eventId);
          results[item.index] = {
            status: "sent",
            eventId: item.payload.eventId,
            providerKind: capabilities.providerKind,
            providerEventId: `prov-${item.payload.eventId}`,
          };
        }
      }

      return summarizeConversionEventBatch(capabilities.providerKind, results);
    },
  };

  return {
    adapter,
    sampleEvent: makeSampleEvent(),
    readIoCount: () => ioCount,
    readSentPayloads: () => sentPayloads,
  };
}

describe("ConversionEventPort PII normalization helpers", () => {
  it("normalizes and SHA-256 hashes email, phone, name, and postal code deterministically", () => {
    expect(normalizeAndHashEmail("  Alice.Smith@Example.COM \t")).toBe(sha256("alice.smith@example.com"));
    expect(normalizeAndHashEmail("   ")).toBeUndefined();
    expect(normalizeAndHashEmail(undefined)).toBeUndefined();

    expect(normalizeAndHashPhone("+1 (555) 234-5678")).toBe(sha256("15552345678"));
    expect(normalizeAndHashPhone("+44 20 7946 0958")).toBe(sha256("442079460958"));
    expect(normalizeAndHashPhone("--- () ")).toBeUndefined();
    expect(normalizeAndHashPhone(null)).toBeUndefined();

    expect(normalizeAndHashName("  Mary   Jane\tWatson  ")).toBe(sha256("mary jane watson"));
    expect(normalizeAndHashName("")).toBeUndefined();

    expect(normalizeAndHashPostalCode("  SW1A-1AA  ")).toBe(sha256("sw1a1aa"));
    expect(normalizeAndHashPostalCode(" 00-950 ")).toBe(sha256("00950"));
    expect(normalizeAndHashPostalCode(" - ")).toBeUndefined();
  });

  it("hashes user identifiers with never-raw-PII guarantee", () => {
    const hashed = hashConversionUserIdentifiers({
      email: "Buyer@Example.Invalid",
      phone: "+1-555-867-5309",
      firstName: "Jordan",
      lastName: "Lee",
      postalCode: "94107-1234",
      countryCode: "us",
      externalId: "  acct-99 ",
      clientIpAddress: " 198.51.100.7 ",
      clientUserAgent: " TestAgent/1.0 ",
    });

    expect(hashed).toEqual({
      emailSha256: sha256("buyer@example.invalid"),
      phoneSha256: sha256("15558675309"),
      firstNameSha256: sha256("jordan"),
      lastNameSha256: sha256("lee"),
      postalCodeSha256: sha256("941071234"),
      countryCode: "US",
      externalId: "acct-99",
      clientIpAddress: "198.51.100.7",
      clientUserAgent: "TestAgent/1.0",
    });

    const serialized = JSON.stringify(hashed);
    expect(serialized).not.toContain("Buyer@Example.Invalid");
    expect(serialized).not.toContain("buyer@example.invalid");
    expect(serialized).not.toContain("555-867-5309");
    expect(serialized).not.toContain("Jordan");
    expect(serialized).not.toContain("94107");
    expect(hashConversionUserIdentifiers(null)).toEqual({});
    expect(hashConversionUserIdentifiers({ countryCode: "INVALID" })).toEqual({});
  });
});

describe("ConversionEventPort consent gating & payload validation", () => {
  it("evaluates and asserts marketingAnalytics consent explicitly", () => {
    expect(evaluateConversionConsent({ marketingAnalytics: true, adUserData: true })).toEqual({
      allowed: true,
      adUserData: true,
      adPersonalization: false,
    });
    expect(evaluateConversionConsent({ marketingAnalytics: false, adUserData: true })).toEqual({
      allowed: false,
      reason: "marketing_analytics_not_granted",
    });
    expect(evaluateConversionConsent(undefined)).toEqual({
      allowed: false,
      reason: "marketing_analytics_not_granted",
    });
    expect(() => assertConversionConsent({ marketingAnalytics: true })).not.toThrow();
    expect(() => assertConversionConsent({ marketingAnalytics: false })).toThrow(/CONVERSION_CONSENT_DENIED/);
  });

  it("validates conversion event payloads and rejects malformed inputs", () => {
    expect(validateConversionEventPayload(makeSampleEvent())).toEqual({ valid: true });
    expect(validateConversionEventPayload(makeSampleEvent({ eventId: "   " })).valid).toBe(false);
    expect(validateConversionEventPayload(makeSampleEvent({ valueMinor: -1 })).valid).toBe(false);
    expect(validateConversionEventPayload(makeSampleEvent({ valueMinor: 12.5 })).valid).toBe(false);
    expect(validateConversionEventPayload(makeSampleEvent({ currency: "usd" })).valid).toBe(false);
    expect(validateConversionEventPayload(makeSampleEvent({ eventTimeIso: "not-a-date" })).valid).toBe(false);
    expect(
      validateConversionEventPayload(makeSampleEvent({ items: [{ itemId: "sku-1", quantity: 0 }] })).valid,
    ).toBe(false);
  });
});

describe("runConversionEventPortConformance", () => {
  it("certifies a compliant vendor-neutral reference adapter", async () => {
    const evidence = await runConversionEventPortConformance([
      {
        id: "neutral-reference",
        createHarness: () => createReferenceHarness(),
        sensitiveValues: ["synthetic-canary-val"],
      },
    ]);

    expect(evidence.contractVersion).toBe(CONVERSION_EVENT_CONTRACT_VERSION);
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("neutral-reference-conversions");
    expect(qual.capabilityDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(qual.ledger.map((entry) => entry.scenario)).toEqual([
      "happySend",
      "consentDenied",
      "blank_event_id",
      "negative_value_minor",
      "idempotentReplay",
      "batchMixed",
      "batchAllDenied",
    ]);
  });

  it("rejects adapters that violate consent, leak raw PII, skip validation, break dedup, or issue I/O on all-denied batch", async () => {
    await expect(
      runConversionEventPortConformance([
        { id: "consent-bug", createHarness: () => createReferenceHarness({ ignoreConsent: true }) },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:consent_refusal_failed/);

    await expect(
      runConversionEventPortConformance([
        { id: "pii-leak", createHarness: () => createReferenceHarness({ leakRawPii: true }) },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:secret_leak/);

    await expect(
      runConversionEventPortConformance([
        { id: "validation-bug", createHarness: () => createReferenceHarness({ skipValidation: true }) },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:invalid_payload_refusal_failed/);

    await expect(
      runConversionEventPortConformance([
        { id: "dedup-bug", createHarness: () => createReferenceHarness({ brokenDedup: true }) },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:deduplication_failed/);

    await expect(
      runConversionEventPortConformance([
        { id: "batch-denied-io-bug", createHarness: () => createReferenceHarness({ batchSendOnAllDenied: true }) },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:batch_all_denied_io/);

    const proxied = new Proxy(createReferenceHarness().adapter, {});
    await expect(
      runConversionEventPortConformance([
        {
          id: "proxy-adapter",
          createHarness: () => ({ ...createReferenceHarness(), adapter: proxied }),
        },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:proxy_rejected/);
  });
});
