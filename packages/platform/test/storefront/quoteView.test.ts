import { describe, expect, it } from "vitest";
import { projectQuoteView, quoteViewSchema, toDisplayAmount, toReportingNumber } from "../../src/storefront/index.js";
import { parseIsoInstantMs } from "../../src/storefront/quoteView.js";

describe("parseIsoInstantMs", () => {
  it("parses valid UTC, offset and fractional timestamps without touching Date", () => {
    expect(parseIsoInstantMs("2029-12-08T05:00:00Z")).toBe(Date.parse("2029-12-08T05:00:00Z"));
    expect(parseIsoInstantMs("2028-02-29T23:59:59.5Z")).toBe(Date.parse("2028-02-29T23:59:59.500Z"));
    expect(parseIsoInstantMs("2029-06-01T12:30:00+02:00")).toBe(Date.parse("2029-06-01T12:30:00+02:00"));
    expect(parseIsoInstantMs("2029-06-01T12:30:00-05:30")).toBe(Date.parse("2029-06-01T12:30:00-05:30"));
  });

  it("rejects impossible calendar dates and malformed timestamps", () => {
    expect(parseIsoInstantMs("2025-02-29T00:00:00Z")).toBeNull();
    expect(parseIsoInstantMs("2026-13-01T00:00:00Z")).toBeNull();
    expect(parseIsoInstantMs("2026-01-32T00:00:00Z")).toBeNull();
    expect(parseIsoInstantMs("2029-01-01T24:00:00Z")).toBeNull();
    expect(parseIsoInstantMs("not-an-iso-timestamp")).toBeNull();
  });
});

describe("projectQuoteView and quoteViewSchema", () => {
  it("projects authoritative server values into opaque DisplayAmount view fields", () => {
    const view = projectQuoteView({
      mode: "subscription",
      currency: "usd",
      totalMinor: 2900,
      deliveryMinor: 500,
      recurringTotalMinor: 2400,
      fullyLoadedTotalMinor: 2900,
      cadenceDays: 30,
      validUntil: "2030-01-01T00:00:00Z",
      acceptance: "acc_1",
      termsRevision: "rev-2",
      notAcceptableReason: "estimate",
      disclosures: [
        {
          kind: "renewal",
          summary: "Renews every 30 days.",
          version: "v1",
          recurringAmountMinor: 2400,
          cadenceDays: 30,
          termsRevision: "rev-2",
        },
        { kind: "cancellation", summary: "Cancel anytime." },
        { kind: "returns", summary: "30-day return window." },
      ],
      derivedAmountsMinor: { perCycleSavings: 300 },
      breakdown: [{ kind: "subtotal", label: "Items", amountMinor: 2400 }],
    });

    expect(view.currency).toBe("USD");
    expect(toReportingNumber(view.total)).toBe(2900);
    expect(toReportingNumber(view.deliveryAmount!)).toBe(500);
    expect(toReportingNumber(view.recurringTotal!)).toBe(2400);
    expect(toReportingNumber(view.fullyLoadedTotal)).toBe(2900);
    expect(view.notAcceptableReason).toBe("estimate");
    expect(view.disclosures).toHaveLength(3);
    expect(toReportingNumber(view.derivedAmounts!.perCycleSavings!)).toBe(300);
    expect(toReportingNumber(view.breakdown![0]!.amount)).toBe(2400);
    expect(Object.isFrozen(view)).toBe(true);
  });

  it("refuses negative totals, invalid dates, and non-array disclosures", () => {
    expect(() => projectQuoteView({
      mode: "one_time",
      currency: "USD",
      totalMinor: -1,
    })).toThrow(TypeError);

    expect(quoteViewSchema.safeParse({
      mode: "one_time",
      currency: "USD",
      total: { amountMinor: 100, currency: "USD" },
      deliveryAmount: null,
      recurringTotal: null,
      fullyLoadedTotal: { amountMinor: 100, currency: "USD" },
      cadenceDays: null,
      validUntil: "2025-02-29T00:00:00Z",
      acceptance: null,
      termsRevision: null,
      notAcceptableReason: null,
      disclosures: [],
    }).success).toBe(false);
  });

  it("refuses currency mismatches across all QuoteView money fields and avoids __proto__ mutation", () => {
    const usd = toDisplayAmount(1000, "USD");
    const jpy = toDisplayAmount(1000, "JPY");
    const base = {
      mode: "subscription" as const,
      currency: "USD",
      total: usd,
      deliveryAmount: usd,
      recurringTotal: usd,
      fullyLoadedTotal: usd,
      cadenceDays: 30,
      validUntil: null,
      acceptance: null,
      termsRevision: null,
      notAcceptableReason: null,
      disclosures: [{ kind: "renewal" as const, summary: "Renews monthly.", recurringAmount: usd }],
      derivedAmounts: { savings: usd },
      breakdown: [{ kind: "subtotal", amount: usd }],
    };

    expect(quoteViewSchema.safeParse(base).success).toBe(true);
    expect(quoteViewSchema.safeParse({ ...base, total: jpy }).success).toBe(false);
    expect(quoteViewSchema.safeParse({ ...base, deliveryAmount: jpy }).success).toBe(false);
    expect(quoteViewSchema.safeParse({ ...base, recurringTotal: jpy }).success).toBe(false);
    expect(quoteViewSchema.safeParse({ ...base, fullyLoadedTotal: jpy }).success).toBe(false);
    expect(quoteViewSchema.safeParse({
      ...base,
      disclosures: [{ kind: "renewal", summary: "Renews monthly.", recurringAmount: jpy }],
    }).success).toBe(false);
    expect(quoteViewSchema.safeParse({ ...base, derivedAmounts: { savings: jpy } }).success).toBe(false);
    expect(quoteViewSchema.safeParse({ ...base, breakdown: [{ kind: "subtotal", amount: jpy }] }).success).toBe(false);

    const parsedProto = quoteViewSchema.parse({
      ...base,
      derivedAmounts: JSON.parse('{"__proto__":{"amountMinor":200,"currency":"USD"}}'),
    });
    expect(Object.prototype).not.toHaveProperty("amountMinor");
    expect(Object.getPrototypeOf(parsedProto.derivedAmounts)).toBe(Object.prototype);
    expect(toReportingNumber(parsedProto.derivedAmounts!["__proto__" as keyof typeof parsedProto.derivedAmounts]!)).toBe(200);
  });
});
