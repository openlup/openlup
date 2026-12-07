import { describe, expect, it } from "vitest";
import type {
  AddressDeliverability,
  AddressValidationCapabilities,
  AddressValidationFailureReason,
  AddressValidationInput,
  AddressValidationPort,
  AddressValidationResult,
  CarrierTrackingCapabilities,
  CarrierTrackingCheckpoint,
  CarrierTrackingFailureReason,
  CarrierTrackingLookupRequest,
  CarrierTrackingPort,
  CarrierTrackingRegisterRequest,
  CarrierTrackingResult,
  CarrierTrackingSnapshot,
  CarrierTrackingStatus,
  ValidatedPostalAddress,
} from "../../src/shipping/index.js";
import type {
  AddressValidationPort as ContractAddressValidationPort,
  CarrierTrackingPort as ContractCarrierTrackingPort,
} from "../../src/shipping/contracts/index.js";
import {
  runAddressValidationPortConformance,
  runCarrierTrackingPortConformance,
  type AddressValidationScenarioHarness,
  type CarrierTrackingScenarioHarness,
} from "../../src/shipping/testing/index.js";

const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;
const CANARY_SECRET = "synthetic-canary/token+42";

function createSyntheticTrackingAdapter(options?: {
  readonly providerKind?: string;
  readonly capabilities?: CarrierTrackingCapabilities;
  readonly checkpoints?: readonly CarrierTrackingCheckpoint[];
  readonly ignoreBlankGuard?: boolean;
  readonly notFoundRetryable?: boolean;
  readonly omitRegisterMethod?: boolean;
  readonly nonIdempotentProviderId?: boolean;
  readonly throwOnLookup?: boolean;
  readonly leakCanary?: boolean;
}): {
  readonly adapter: CarrierTrackingPort;
  readonly readIoCount: () => number;
} {
  let ioCount = 0;
  let registerCounter = 0;
  const registered = new Map<string, CarrierTrackingSnapshot>();

  const capabilities: CarrierTrackingCapabilities = options?.capabilities ?? {
    registerTracking: true,
    lookupTracking: true,
    webhookNormalization: true,
  };

  const defaultCheckpoints: readonly CarrierTrackingCheckpoint[] = options?.checkpoints ?? [
    {
      occurredAtIso: "2026-12-01T09:00:00Z",
      status: "pre_transit",
      message: "Shipping label created",
      city: "Chicago",
      subdivision: "IL",
      postalCode: "60607",
      countryCode: "US",
      rawStatusCode: "LABEL_CREATED",
    },
    {
      occurredAtIso: "2026-12-02T14:30:00Z",
      status: "in_transit",
      message: "Departed regional sorting facility",
      city: "Indianapolis",
      subdivision: "IN",
      postalCode: "46204",
      countryCode: "US",
    },
    {
      occurredAtIso: "2026-12-04T16:15:00Z",
      status: "delivered",
      message: "Delivered at front door",
      city: "Austin",
      subdivision: "TX",
      postalCode: "78701",
      countryCode: "US",
    },
  ];

  const baseAdapter: CarrierTrackingPort = {
    providerKind: options?.providerKind ?? "synthetic_tracker",
    capabilities,
    async lookupTracking(request: CarrierTrackingLookupRequest): Promise<CarrierTrackingResult> {
      if (request.trackingNumber.trim().length === 0) {
        if (options?.ignoreBlankGuard) {
          ioCount += 1;
        }
        return {
          ok: false,
          reason: "invalid_tracking_number",
          retryable: false,
          message: "Tracking number must not be blank.",
        };
      }
      ioCount += 1;
      if (options?.throwOnLookup) {
        throw new Error("Simulated transport crash");
      }
      if (options?.leakCanary) {
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: false,
          message: `Upstream error with ${CANARY_SECRET}`,
        };
      }
      if (request.trackingNumber === "UNKNOWN-404") {
        return {
          ok: false,
          reason: "not_found",
          retryable: options?.notFoundRetryable ?? false,
          message: "Tracking number not found.",
        };
      }
      const trimmed = request.trackingNumber.trim();
      return {
        ok: true,
        snapshot: {
          trackingNumber: trimmed,
          carrierCode: request.carrierCode ?? "standard_parcel",
          status: "delivered",
          deliveredAtIso: "2026-12-04T16:15:00Z",
          estimatedDeliveryAtIso: "2026-12-04T18:00:00Z",
          checkpoints: defaultCheckpoints,
          providerTrackingId: `trk_${trimmed}`,
        },
      };
    },
  };

  if (capabilities.registerTracking && !options?.omitRegisterMethod) {
    return {
      adapter: {
        ...baseAdapter,
        async registerTracking(request: CarrierTrackingRegisterRequest): Promise<CarrierTrackingResult> {
          if (!options?.ignoreBlankGuard && request.trackingNumber.trim().length === 0) {
            return {
              ok: false,
              reason: "invalid_tracking_number",
              retryable: false,
              message: "Tracking number must not be blank.",
            };
          }
          ioCount += 1;
          const trimmed = request.trackingNumber.trim();
          const key = request.idempotencyKey ?? `${request.carrierCode ?? "standard_parcel"}:${trimmed}`;
          const existing = registered.get(key);
          if (existing && !options?.nonIdempotentProviderId) {
            return { ok: true, snapshot: existing };
          }
          registerCounter += 1;
          const snapshot: CarrierTrackingSnapshot = {
            trackingNumber: trimmed,
            carrierCode: request.carrierCode ?? "standard_parcel",
            status: "pre_transit",
            checkpoints: [defaultCheckpoints[0]!],
            providerTrackingId: options?.nonIdempotentProviderId
              ? `trk_reg_${registerCounter}`
              : `trk_reg_${trimmed}`,
          };
          registered.set(key, snapshot);
          return { ok: true, snapshot };
        },
      },
      readIoCount: () => ioCount,
    };
  }

  return { adapter: baseAdapter, readIoCount: () => ioCount };
}

function createSyntheticAddressAdapter(options?: {
  readonly providerKind?: string;
  readonly capabilities?: AddressValidationCapabilities;
  readonly dropSubdivision?: boolean;
  readonly ignoreInputGuard?: boolean;
  readonly ignoreCountryGuard?: boolean;
  readonly markUndeliverableAsDeliverable?: boolean;
  readonly throwOnValidate?: boolean;
  readonly leakCanary?: boolean;
}): {
  readonly adapter: AddressValidationPort;
  readonly readIoCount: () => number;
} {
  let ioCount = 0;
  const capabilities: AddressValidationCapabilities = options?.capabilities ?? {
    supportedCountries: ["US"],
    cassCertified: true,
    ncoaSupported: true,
    residentialClassification: true,
  };

  const adapter: AddressValidationPort = {
    providerKind: options?.providerKind ?? "synthetic_address_validator",
    capabilities,
    async validateAddress(input: AddressValidationInput): Promise<AddressValidationResult> {
      const line1 = input.line1.trim();
      const countryCode = input.countryCode.trim().toUpperCase();

      if (line1.length === 0) {
        if (options?.ignoreInputGuard) {
          ioCount += 1;
        }
        return {
          ok: false,
          reason: "invalid_input",
          retryable: false,
          message: "Address line1 must not be blank.",
        };
      }
      if (!ISO_COUNTRY_PATTERN.test(countryCode)) {
        if (options?.ignoreInputGuard) {
          ioCount += 1;
        }
        return {
          ok: false,
          reason: "invalid_input",
          retryable: false,
          message: "Country code must be a two-letter ISO-3166-1 alpha-2 code.",
        };
      }

      if (
        capabilities.supportedCountries !== "global" &&
        !capabilities.supportedCountries.includes(countryCode)
      ) {
        if (options?.ignoreCountryGuard) {
          ioCount += 1;
        }
        return {
          ok: false,
          reason: "unsupported_country",
          retryable: false,
          message: `Country "${countryCode}" is not supported by this validator.`,
        };
      }

      ioCount += 1;
      if (options?.throwOnValidate) {
        throw new Error("Simulated address validator crash");
      }
      if (options?.leakCanary) {
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: false,
          message: `Validator rejected with ${CANARY_SECRET}`,
        };
      }

      const isUndeliverable = line1.toUpperCase().includes("NOWHERE");
      const deliverability: AddressDeliverability =
        isUndeliverable && !options?.markUndeliverableAsDeliverable
          ? "undeliverable"
          : "deliverable";

      const normalized: ValidatedPostalAddress = {
        line1: line1.toUpperCase(),
        ...(input.line2?.trim() ? { line2: input.line2.trim().toUpperCase() } : {}),
        city: (input.city?.trim() || "UNKNOWN").toUpperCase(),
        ...(!options?.dropSubdivision && input.subdivision?.trim()
          ? { subdivision: input.subdivision.trim().toUpperCase() }
          : {}),
        postalCode: input.postalCode?.trim() || "00000",
        ...(countryCode === "US" && !isUndeliverable ? { postalCodeExtension: "1234" } : {}),
        countryCode,
        residential: isUndeliverable ? null : true,
      };

      return {
        ok: true,
        deliverability,
        normalized,
        ...(countryCode === "US" ? { dpvCodes: isUndeliverable ? ["N"] : ["Y"] } : {}),
      };
    },
  };

  return { adapter, readIoCount: () => ioCount };
}

describe("CarrierTrackingPort contract and conformance", () => {
  it("re-exports identical port contracts from shipping and shipping/contracts", () => {
    const { adapter } = createSyntheticTrackingAdapter();
    const asRoot: CarrierTrackingPort = adapter;
    const asContract: ContractCarrierTrackingPort = asRoot;
    const statusSample: CarrierTrackingStatus = "out_for_delivery";
    const failureSample: CarrierTrackingFailureReason = "rate_limited";
    expect(asContract.providerKind).toBe("synthetic_tracker");
    expect(statusSample).toBe("out_for_delivery");
    expect(failureSample).toBe("rate_limited");
  });

  it("passes conformance for a full-featured synthetic tracking adapter", async () => {
    const evidence = await runCarrierTrackingPortConformance({
      id: "synthetic-full-tracker",
      validLookup: (): CarrierTrackingScenarioHarness<CarrierTrackingLookupRequest> => {
        const { adapter, readIoCount } = createSyntheticTrackingAdapter();
        return {
          adapter,
          request: { trackingNumber: "1Z999AA10123456784", carrierCode: "standard_parcel" },
          readIoCount,
        };
      },
      notFoundLookup: () => {
        const { adapter, readIoCount } = createSyntheticTrackingAdapter();
        return {
          adapter,
          request: { trackingNumber: "UNKNOWN-404", carrierCode: "standard_parcel" },
          readIoCount,
        };
      },
      registerTracking: () => {
        const { adapter, readIoCount } = createSyntheticTrackingAdapter();
        return {
          adapter,
          request: {
            trackingNumber: "1Z999AA10123456784",
            carrierCode: "standard_parcel",
            orderRef: "ord_1001",
            destinationCountryCode: "US",
            destinationPostalCode: "78701",
            idempotencyKey: "reg-key-001",
          },
          readIoCount,
        };
      },
      sensitiveValues: [CANARY_SECRET],
    });

    expect(evidence.providerKind).toBe("synthetic_tracker");
    expect(evidence.capabilities.registerTracking).toBe(true);
    expect(evidence.ledger.map((entry) => entry.scenario)).toEqual([
      "valid-lookup",
      "blank-tracking-number-empty",
      "blank-tracking-number-whitespace",
      "not-found-lookup",
      "register-blank-tracking-number",
      "register-tracking-idempotency",
    ]);
    for (const entry of evidence.ledger.filter((item) => item.role === "zero-io-refusal")) {
      expect(entry.ioDelta).toBe(0);
    }
  });

  it("passes conformance for a lookup-only tracking adapter without registerTracking", async () => {
    const readOnlyCaps: CarrierTrackingCapabilities = {
      registerTracking: false,
      lookupTracking: true,
      webhookNormalization: false,
    };
    const evidence = await runCarrierTrackingPortConformance({
      id: "synthetic-readonly-tracker",
      validLookup: () => {
        const { adapter, readIoCount } = createSyntheticTrackingAdapter({ capabilities: readOnlyCaps });
        return {
          adapter,
          request: { trackingNumber: "TRK-0001" },
          readIoCount,
        };
      },
      notFoundLookup: () => {
        const { adapter, readIoCount } = createSyntheticTrackingAdapter({ capabilities: readOnlyCaps });
        return {
          adapter,
          request: { trackingNumber: "UNKNOWN-404" },
          readIoCount,
        };
      },
    });

    expect(evidence.capabilities.registerTracking).toBe(false);
    expect(evidence.ledger.map((entry) => entry.scenario)).toEqual([
      "valid-lookup",
      "blank-tracking-number-empty",
      "blank-tracking-number-whitespace",
      "not-found-lookup",
    ]);
  });

  it("rejects non-monotonic checkpoint ordering", async () => {
    const outOfOrder: readonly CarrierTrackingCheckpoint[] = [
      { occurredAtIso: "2026-12-04T16:15:00Z", status: "delivered", message: "Delivered" },
      { occurredAtIso: "2026-12-02T14:30:00Z", status: "in_transit", message: "In transit" },
    ];
    await expect(
      runCarrierTrackingPortConformance({
        id: "non-monotonic-tracker",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ checkpoints: outOfOrder });
          return { adapter, request: { trackingNumber: "TRK-OUT-OF-ORDER" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ checkpoints: outOfOrder });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:non_monotonic_checkpoints/u);
  });

  it("rejects blank tracking number when adapter performs I/O instead of refusing locally", async () => {
    await expect(
      runCarrierTrackingPortConformance({
        id: "io-on-blank-tracker",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ ignoreBlankGuard: true });
          return { adapter, request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ ignoreBlankGuard: true });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:refusal_performed_io/u);
  });

  it("rejects non-idempotent registerTracking providerTrackingId", async () => {
    await expect(
      runCarrierTrackingPortConformance({
        id: "non-idempotent-tracker",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ nonIdempotentProviderId: true });
          return { adapter, request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ nonIdempotentProviderId: true });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
        registerTracking: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ nonIdempotentProviderId: true });
          return {
            adapter,
            request: { trackingNumber: "TRK-001", idempotencyKey: "dup-key" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:register_idempotency_provider_id_mismatch/u);
  });

  it("rejects missing registerTracking method when capability declares true", async () => {
    await expect(
      runCarrierTrackingPortConformance({
        id: "missing-register-method",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ omitRegisterMethod: true });
          return { adapter, request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ omitRegisterMethod: true });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:missing_register_method/u);
  });

  it("rejects retryable not_found, uncaught throws, canary leaks, and proxy adapters", async () => {
    await expect(
      runCarrierTrackingPortConformance({
        id: "retryable-not-found",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ notFoundRetryable: true });
          return { adapter, request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ notFoundRetryable: true });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:invalid_not_found_result/u);

    await expect(
      runCarrierTrackingPortConformance({
        id: "throwing-tracker",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ throwOnLookup: true });
          return { adapter, request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ throwOnLookup: true });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:uncaught_throw/u);

    await expect(
      runCarrierTrackingPortConformance({
        id: "leaking-tracker",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ leakCanary: true });
          return { adapter, request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter({ leakCanary: true });
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
        sensitiveValues: [CANARY_SECRET],
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:secret_leak/u);

    await expect(
      runCarrierTrackingPortConformance({
        id: "proxy-tracker",
        validLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter();
          return { adapter: new Proxy(adapter, {}), request: { trackingNumber: "TRK-001" }, readIoCount };
        },
        notFoundLookup: () => {
          const { adapter, readIoCount } = createSyntheticTrackingAdapter();
          return { adapter, request: { trackingNumber: "UNKNOWN-404" }, readIoCount };
        },
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:proxy_rejected/u);
  });
});

describe("AddressValidationPort contract and conformance", () => {
  it("re-exports identical port contracts from shipping and shipping/contracts", () => {
    const { adapter } = createSyntheticAddressAdapter();
    const asRoot: AddressValidationPort = adapter;
    const asContract: ContractAddressValidationPort = asRoot;
    const failureSample: AddressValidationFailureReason = "unsupported_country";
    expect(asContract.providerKind).toBe("synthetic_address_validator");
    expect(failureSample).toBe("unsupported_country");
  });

  it("passes conformance for a country-restricted US CASS/NCOA-style validator", async () => {
    const evidence = await runAddressValidationPortConformance({
      id: "synthetic-us-validator",
      deliverable: (): AddressValidationScenarioHarness => {
        const { adapter, readIoCount } = createSyntheticAddressAdapter();
        return {
          adapter,
          input: {
            line1: "210 King St",
            line2: "Suite 400",
            city: "San Francisco",
            subdivision: "CA",
            postalCode: "94107",
            countryCode: "US",
            recipientName: "Alex Rivera",
          },
          readIoCount,
        };
      },
      undeliverable: () => {
        const { adapter, readIoCount } = createSyntheticAddressAdapter();
        return {
          adapter,
          input: {
            line1: "9999 Nowhere Rd",
            city: "San Francisco",
            subdivision: "CA",
            postalCode: "94107",
            countryCode: "US",
          },
          readIoCount,
        };
      },
      sensitiveValues: [CANARY_SECRET],
    });

    expect(evidence.providerKind).toBe("synthetic_address_validator");
    expect(evidence.capabilities.supportedCountries).toEqual(["US"]);
    expect(evidence.capabilities.cassCertified).toBe(true);
    expect(evidence.capabilities.ncoaSupported).toBe(true);
    expect(evidence.ledger.map((entry) => entry.scenario)).toEqual([
      "deliverable-normalization",
      "blank-line1-empty",
      "blank-line1-whitespace",
      "invalid-country-code-length",
      "invalid-country-code-blank",
      "invalid-country-code-digits",
      "undeliverable-classification",
      "unsupported-country-refusal",
    ]);
    for (const entry of evidence.ledger.filter((item) => item.role === "zero-io-refusal")) {
      expect(entry.ioDelta).toBe(0);
    }
  });

  it("passes conformance for a global validator with US and international normalization", async () => {
    const globalCaps: AddressValidationCapabilities = {
      supportedCountries: "global",
      cassCertified: false,
      ncoaSupported: false,
      residentialClassification: true,
    };
    const evidence = await runAddressValidationPortConformance({
      id: "synthetic-global-validator",
      deliverable: () => {
        const { adapter, readIoCount } = createSyntheticAddressAdapter({ capabilities: globalCaps });
        return {
          adapter,
          input: {
            line1: "1600 Amphitheatre Pkwy",
            city: "Mountain View",
            subdivision: "CA",
            postalCode: "94043",
            countryCode: "US",
          },
          readIoCount,
        };
      },
      internationalDeliverable: () => {
        const { adapter, readIoCount } = createSyntheticAddressAdapter({ capabilities: globalCaps });
        return {
          adapter,
          input: {
            line1: "ul. Marszalkowska 1",
            city: "Warszawa",
            subdivision: "MZ",
            postalCode: "00-624",
            countryCode: "DE",
          },
          readIoCount,
        };
      },
      undeliverable: () => {
        const { adapter, readIoCount } = createSyntheticAddressAdapter({ capabilities: globalCaps });
        return {
          adapter,
          input: {
            line1: "0 Nowhere Strasse",
            city: "Berlin",
            postalCode: "10115",
            countryCode: "DE",
          },
          readIoCount,
        };
      },
    });

    expect(evidence.capabilities.supportedCountries).toBe("global");
    expect(evidence.ledger.map((entry) => entry.scenario)).toEqual([
      "deliverable-normalization",
      "international-deliverable-normalization",
      "blank-line1-empty",
      "blank-line1-whitespace",
      "invalid-country-code-length",
      "invalid-country-code-blank",
      "invalid-country-code-digits",
      "undeliverable-classification",
    ]);
  });

  it("rejects dropped subdivision when input supplied one", async () => {
    await expect(
      runAddressValidationPortConformance({
        id: "dropped-subdivision-validator",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ dropSubdivision: true });
          return {
            adapter,
            input: {
              line1: "210 King St",
              city: "San Francisco",
              subdivision: "CA",
              postalCode: "94107",
              countryCode: "US",
            },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ dropSubdivision: true });
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:subdivision_not_preserved/u);
  });

  it("rejects blank line1 or unsupported country when adapter performs I/O", async () => {
    await expect(
      runAddressValidationPortConformance({
        id: "io-on-invalid-input",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ ignoreInputGuard: true });
          return {
            adapter,
            input: { line1: "210 King St", city: "San Francisco", subdivision: "CA", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ ignoreInputGuard: true });
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:refusal_performed_io/u);

    await expect(
      runAddressValidationPortConformance({
        id: "io-on-unsupported-country",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ ignoreCountryGuard: true });
          return {
            adapter,
            input: { line1: "210 King St", city: "San Francisco", subdivision: "CA", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ ignoreCountryGuard: true });
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:refusal_performed_io/u);
  });

  it("rejects misclassified undeliverable, uncaught throws, canary leaks, and proxy adapters", async () => {
    await expect(
      runAddressValidationPortConformance({
        id: "misclassified-undeliverable",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ markUndeliverableAsDeliverable: true });
          return {
            adapter,
            input: { line1: "210 King St", city: "San Francisco", subdivision: "CA", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ markUndeliverableAsDeliverable: true });
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:invalid_undeliverable_result/u);

    await expect(
      runAddressValidationPortConformance({
        id: "throwing-validator",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ throwOnValidate: true });
          return {
            adapter,
            input: { line1: "210 King St", city: "San Francisco", subdivision: "CA", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ throwOnValidate: true });
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:uncaught_throw/u);

    await expect(
      runAddressValidationPortConformance({
        id: "leaking-validator",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ leakCanary: true });
          return {
            adapter,
            input: { line1: "210 King St", city: "San Francisco", subdivision: "CA", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter({ leakCanary: true });
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        sensitiveValues: [CANARY_SECRET],
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:secret_leak/u);

    await expect(
      runAddressValidationPortConformance({
        id: "proxy-validator",
        deliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter();
          return {
            adapter: new Proxy(adapter, {}),
            input: { line1: "210 King St", city: "San Francisco", subdivision: "CA", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
        undeliverable: () => {
          const { adapter, readIoCount } = createSyntheticAddressAdapter();
          return {
            adapter,
            input: { line1: "9999 Nowhere Rd", city: "San Francisco", postalCode: "94107", countryCode: "US" },
            readIoCount,
          };
        },
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:proxy_rejected/u);
  });
});
