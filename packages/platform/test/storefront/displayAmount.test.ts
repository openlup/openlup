import { describe, expect, it } from "vitest";
import { displayAmountSchema, formatAmount, formatDecimalAmount, toDisplayAmount, toReportingNumber } from "../../src/storefront/index.js";

describe("DisplayAmount", () => {
  it("constructs opaque minor-unit values and supports explicit numeric reporting escape", () => {
    const amount = toDisplayAmount(4299, " pln ");
    expect(toReportingNumber(amount)).toBe(4299);
    expect(formatAmount(amount, { locale: "en-US" })).toContain("42.99");
    const jpy = toDisplayAmount(500, "jpy");
    expect(formatAmount(jpy, { locale: "en-US" })).not.toContain("5.00");
    expect(formatDecimalAmount(amount)).toBe("42.99");
    expect(formatDecimalAmount(jpy)).toBe("500");
    expect(formatDecimalAmount(toDisplayAmount(-1505, "USD"))).toBe("-15.05");
    expect(toReportingNumber(jpy)).toBe(500);
  });

  it("validates serialized payloads and rejects unsafe or non-ISO inputs", () => {
    const parsed = displayAmountSchema.safeParse({ amountMinor: 0, currency: "eur" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(toReportingNumber(parsed.data)).toBe(0);

    expect(displayAmountSchema.safeParse(null).success).toBe(false);
    expect(displayAmountSchema.safeParse({ amountMinor: 12.5, currency: "USD" }).success).toBe(false);
    expect(displayAmountSchema.safeParse({ amountMinor: 100, currency: "US" }).success).toBe(false);
    expect(() => toDisplayAmount(Number.NaN, "USD")).toThrow(TypeError);
    expect(() => toDisplayAmount(100, "USD1")).toThrow(TypeError);
  });

  it("falls back deterministically when Intl formatting rejects an invalid locale or code", () => {
    const amount = toDisplayAmount(-1505, "USD");
    expect(formatAmount(amount, { locale: "invalid_locale_tag@@@" })).toMatch(/USD|-15\.05/);
    expect(formatAmount(toDisplayAmount(1000, "JPY"), { locale: "pl_PL" })).toBe("1000 JPY");
    expect(formatAmount(toDisplayAmount(1000, "KWD"), { locale: "pl_PL" })).toBe("1.000 KWD");
  });
});
