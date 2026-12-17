import "./neutralFixtures.js";
import { describe, expect, it, vi } from "vitest";
import type { CatalogReadPort } from "./catalogFixtures.js";
import type { CatalogProduct } from "./catalogFixtures.js";
import { createQuoteResponseSchema } from "./quoteSchemaFixtures.js";
import { z } from "zod";
import {
  createCommerceQuoteSchemas,
  createDbBackedCommerceQuotePort as createQuoteEngine,
  createDbBackedCommerceQuoteSnapshotVerifier,
  type CommerceTaxProfile,
  type OneTimeOfferPricing,
  CommercePriceAuthorityError,
  type CommercePriceAuthorityPort,
  CommerceQuoteCatalogReadError,
  memoizeCommerceQuoteCatalogReads,
  type PricingResolverPort,
} from "../../src/pricing/index.js";
import type { ResolvedPrice, ResolvePriceQuery } from "@openlup/core/pricing";
import { readSettlementProfile } from "./neutralFixtures.js";
import {
  createLegacyCommerceQuoteCatalogReadPort,
  type CommerceQuoteCatalogReadPort,
} from "./catalogFixtures.js";
import { projectCommerceOfferPricing } from "./offerFixtures.js";
import { createDbBackedCommerceQuotePort } from "./quoteEngineFixtures.js";

const COVERAGE_CONSTRAINT = { kind: "usage_days" as const, value: 21, dailyUsageOverride: 328 };
const settlementProfile = readSettlementProfile();

it.each([0, 1, 3660, 3661])("admits fresh quote cadence %i before invoking any pricing dependency", async cadenceDays => {
  const catalogReadPort = createCatalogReadPort();
  const pricingResolverPort = createPricingResolver({
    "variant-item-alpha-400:subscription": price({ mode: "subscription", unitPriceMinor: 100 }),
    "variant-item-alpha-400:one_time": price({ mode: "one_time", unitPriceMinor: 100 }),
  });
  const now = vi.fn(() => "2026-06-05T10:00:00.000Z");
  const port = createDbBackedCommerceQuotePort({ catalogReadPort, pricingResolverPort, now });
  for (const create of [port.createQuote, port.createServerAuthoritativeQuote!]) {
    const result = create({ mode: "subscription", cadenceDays, promoCodes: [], lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }] });
    if (cadenceDays === 0 || cadenceDays === 3661) {
      await expect(result).rejects.toMatchObject({ name: "CommerceQuoteError", code: "cadence_limit_exceeded",
        details: { reason: "cadence_limit_exceeded", cadenceDays, maximumCadenceDays: 3660 } });
      expect(now).not.toHaveBeenCalled();
      for (const method of Object.values(catalogReadPort)) if (vi.isMockFunction(method)) expect(method).not.toHaveBeenCalled();
      expect(pricingResolverPort.resolvePrice).not.toHaveBeenCalled();
    } else await expect(result).resolves.toMatchObject({ quote: { context: { cadenceDays } } });
  }
});

const exampleTaxProfile = {
  included: true,
  country: "QZ",
  category: "standard",
  vatRateBps: 2300,
  legalBasis: "Example VAT rule",
} as const;

describe("db backed commerce quote port", () => {
  it.each([
    { version: "v1", pricingPolicy: undefined, unwrappedReads: 4 },
    {
      version: "v2",
      pricingPolicy: {
        offerPolicyVersion: "commerce.offer-policy.v2",
        promotionEngineVersion: "promotion-engine.v2",
      },
      unwrappedReads: 5,
    },
  ] as const)("shares the $version offer projection's catalog read with its quote engines", async ({ pricingPolicy, unwrappedReads }) => {
    const [item] = await quoteCatalogReadPort().listQuoteCatalogItems();
    const read = vi.fn(async () => [item!]);
    const catalog = { listQuoteCatalogItems: read };
    const oneTime = price({ unitPriceMinor: 1490 });
    const priceAuthority = createCommercePriceAuthority({
      oneTime,
      subscription: {
        kind: "subscription_policy",
        base: oneTime,
        unitPriceMinor: 1340,
        policy: subscriptionPolicy(),
      },
    });
    async function project(quoteCatalogReadPort: CommerceQuoteCatalogReadPort) {
      const quoteDeps = {
        quoteCatalogReadPort,
        commercePriceAuthorityPort: priceAuthority,
        now: () => oneTime.resolvedAt,
      };
      const quoteWithPromotions = createDbBackedCommerceQuotePort(quoteDeps);
      const quoteWithoutPromotions = createDbBackedCommerceQuotePort(quoteDeps);
      const promoted = vi.spyOn(quoteWithPromotions, "createQuote");
      const recurring = vi.spyOn(quoteWithoutPromotions, "createQuote");
      const offer = await projectCommerceOfferPricing({
        quoteCatalogReadPort,
        quoteWithPromotions,
        quoteWithoutPromotions,
        pricingPolicy,
      });
      const quotes = {
        promoted: await Promise.all(promoted.mock.results.map(({ value }) => value)),
        recurring: await Promise.all(recurring.mock.results.map(({ value }) => value)),
      };
      return { offer, quotes };
    }

    const unwrapped = await project(catalog);
    expect(unwrapped.quotes.promoted).toHaveLength(pricingPolicy ? 3 : 2);
    expect(unwrapped.quotes.recurring).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(unwrappedReads);
    read.mockClear();

    const wrapped = await project(memoizeCommerceQuoteCatalogReads(catalog));
    expect(JSON.stringify(wrapped.offer)).toBe(JSON.stringify(unwrapped.offer));
    expect(JSON.stringify(wrapped.quotes)).toBe(JSON.stringify(unwrapped.quotes));
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValueOnce([{ ...item!, productSlug: "item-beta" }]);
    const next = await project(memoizeCommerceQuoteCatalogReads(catalog));
    expect(next.offer.products.map((product) => product.productSlug)).toEqual(["item-beta"]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(["synchronous throw", "asynchronous rejection"] as const)("shares a catalog %s only within its quote composition", async (failure) => {
    const catalog = quoteCatalogReadPort();
    const items = await catalog.listQuoteCatalogItems();
    const refusal = new CommerceQuoteCatalogReadError("catalog_authority_changed");
    const read = vi.fn(catalog.listQuoteCatalogItems)
      .mockImplementationOnce(() => {
        if (failure === "synchronous throw") throw refusal;
        return Promise.reject(refusal);
      })
      .mockResolvedValueOnce(items);
    const inner = { listQuoteCatalogItems: read };
    const wrapped = memoizeCommerceQuoteCatalogReads(inner);
    expect(read).not.toHaveBeenCalled();

    const first = wrapped.listQuoteCatalogItems();
    expect(read).toHaveBeenCalledTimes(1);
    if (failure === "asynchronous rejection") expect(first).toBe(read.mock.results[0]?.value);
    const second = wrapped.listQuoteCatalogItems();
    expect(second).toBe(first);
    await Promise.all([
      expect(first).rejects.toBe(refusal),
      expect(second).rejects.toBe(refusal),
    ]);
    expect(wrapped.listQuoteCatalogItems()).toBe(first);
    expect(read).toHaveBeenCalledTimes(1);

    const recovered = memoizeCommerceQuoteCatalogReads(inner).listQuoteCatalogItems();
    expect(recovered).toBe(read.mock.results[1]?.value);
    await expect(recovered).resolves.toBe(items);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("quotes opaque DB SKUs through catalog variants and pricing resolver tiers", async () => {
    const pricingResolverPort = createPricingResolver({
      "variant-item-alpha-400:subscription": price({
        mode: "subscription",
        unitPriceMinor: 1340,
        matchedMinQty: 14,
        priceEntryId: "price-sub-14",
      }),
      "variant-item-alpha-400:one_time": price({
        mode: "one_time",
        unitPriceMinor: 1490,
        matchedMinQty: 14,
        priceEntryId: "price-one-14",
      }),
    });
    const port = createDbBackedCommerceQuotePort({
      catalogReadPort: createCatalogReadPort(),
      pricingResolverPort,
      now: () => "2026-06-05T10:00:00.000Z",
    });

    const response = await port.createQuote({
      mode: "subscription",
      lines: [
        {
          sku: "opaque:item-alpha.v1",
          variantId: "variant-item-alpha-400",
          quantity: 14,
          modeAtLine: "subscription",
        },
      ],
      sizeConstraint: COVERAGE_CONSTRAINT,
      cadenceDays: 21,
      promoCodes: [],
      subjectId: "subject-a",
    });

    expect(createQuoteResponseSchema.parse(response)).toEqual(response);
    expect(response.quote.lines[0]).toMatchObject({
      sku: "opaque:item-alpha.v1",
      productSlug: "item-alpha",
      unitPriceGross: { amountMinor: 1340, currency: "XXX" },
      lineSubtotalGross: { amountMinor: 18760, currency: "XXX" },
    });
    expect(response.quote.lines[0].pricingComponents).toEqual([
      expect.objectContaining({ componentType: "base_unit", amountMinor: 20860 }),
      expect.objectContaining({ componentType: "mode_discount", amountMinor: -2100 }),
    ]);
    expect(response.quote.context).toMatchObject({
      mode: "subscription",
      cadenceDays: 21,
      usageCoverageDays: 21,
      sizeConstraint: COVERAGE_CONSTRAINT,
      subjectId: "subject-a",
    });
    expect(response.quote.context).not.toHaveProperty("pricingPolicy");
    expect(vi.mocked(pricingResolverPort.resolvePrice).mock.calls.map(([query]) => query)).toEqual([
      expect.objectContaining({
        variantId: "variant-item-alpha-400",
        mode: "subscription",
        eligibleCartQty: 14,
      }),
      expect.objectContaining({
        variantId: "variant-item-alpha-400",
        mode: "one_time",
        eligibleCartQty: 14,
      }),
    ]);
  });

  it("reconciles a cheaper any-mode fallback without losing its one-time reference", async () => {
    const port = createDbBackedCommerceQuotePort({
      catalogReadPort: createCatalogReadPort(),
      pricingResolverPort: createPricingResolver({
        "variant-item-alpha-400:subscription": price({ mode: "any", unitPriceMinor: 90 }),
        "variant-item-alpha-400:one_time": price({ mode: "one_time", unitPriceMinor: 100 }),
      }),
      now: () => "2026-06-05T10:00:00.000Z",
    });
    const request = { mode: "subscription" as const, promoCodes: [], lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }] };
    const response = await port.createQuote(request);
    const line = response.quote.lines[0]!;
    expect(response.quote.totalGross.amountMinor).toBe(90);
    expect(line.pricingComponents).toEqual([
      expect.objectContaining({ componentType: "base_unit", amountMinor: 100 }),
      expect.objectContaining({ componentType: "mode_discount", amountMinor: -10, reasonCode: "subscription_price_fallback" }),
    ]);
    expect(response.quote.pricingComponents).toEqual(line.pricingComponents);
    expect(createQuoteResponseSchema.parse(response)).toEqual(response);

    const verifier = createDbBackedCommerceQuoteSnapshotVerifier(port, () => request, createQuoteResponseSchema);
    await expect(verifier.verifyQuoteSnapshot(response)).resolves.toEqual(response);

    const historical = structuredClone(response);
    historical.quote.lines[0]!.pricingComponents!.pop();
    await expect(verifier.verifyQuoteSnapshot(historical)).rejects.toMatchObject({ code: "QUOTE_SNAPSHOT_MISMATCH" });
    historical.quote.pricingComponents!.pop();
    await expect(verifier.verifyQuoteSnapshot(historical)).resolves.toEqual(historical);
    historical.quote.lines[0]!.pricingComponents![0]!.amountMinor += 1;
    await expect(verifier.verifyQuoteSnapshot(historical)).rejects.toMatchObject({ code: "QUOTE_SNAPSHOT_MISMATCH" });
  });

  it.each([
    { count: 2, unit: 2, discount: 3 },
    { count: 50, unit: 2500, discount: 124900 },
  ])("refuses a discounted uniform-VAT quote with negative VAT ($count lines)", async ({ count, unit, discount }) => {
    const items = Array.from({ length: count }, (_, index) => ({
      skuCode: `SKU-${index}`, productSlug: `item-${index}`, variantId: `variant-${index}`,
      sellability: { oneTime: true, subscription: true },
    }));
    const port = createQuoteEngine({
      quoteCatalogReadPort: { listQuoteCatalogItems: async () => items },
      isStrictD1Quote: false,
      pricingResolverPort: { resolvePrice: async (query) => price({ variantId: query.variantId, mode: query.mode, unitPriceMinor: unit }) },
      taxProfile: exampleTaxProfile,
      supportedTaxProfiles: [exampleTaxProfile],
      regionCode: "QZ",
      currency: "XXX",
      hasPromotionCodePort: false,
      lineContext: () => ({}),
      quoteContext: (request) => () => ({ mode: request.mode, cadenceDays: null, promoCodes: [] }),
      resolveAutomaticQuotePromotions: async () => ({
        discounts: [{ promotionId: "fixture-promo", appliesTo: "order_total", amountOffMinor: discount, reasonCode: "fixture" }],
        codeRejections: [],
      }),
      applyPromotionCodesV2: async ({ discounts, codeRejections }) => ({ discounts, codeRejections, codeRejectionDetails: [] }),
    });
    await expect(port.createQuote({
      mode: "one_time", promoCodes: [], lines: items.map((item) => ({ sku: item.skuCode, quantity: 1 })),
    })).rejects.toMatchObject({
      code: "PRICING_INVARIANT_VIOLATION", details: { reason: "included_vat_quote_total_negative" },
    });
  });

  it("rejects subscription prices above the active one-time tier", async () => {
    const port = createDbBackedCommerceQuotePort({
      catalogReadPort: createCatalogReadPort(),
      pricingResolverPort: createPricingResolver({
        "variant-item-alpha-400:subscription": price({
          mode: "subscription",
          unitPriceMinor: 1590,
          priceEntryId: "price-sub-bad",
        }),
        "variant-item-alpha-400:one_time": price({
          mode: "one_time",
          unitPriceMinor: 1490,
          priceEntryId: "price-one",
        }),
      }),
    });

    await expect(
      port.createQuote({
        mode: "subscription",
        lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }],
        cadenceDays: 21,
        promoCodes: [],
      }),
    ).rejects.toMatchObject({
      name: "CommerceQuoteError",
      code: "PRICING_INVARIANT_VIOLATION",
    });
  });

  it("uses the injected tax profile instead of a hard-coded VAT rate", async () => {
    const port = createDbBackedCommerceQuotePort({
      catalogReadPort: createCatalogReadPort(),
      pricingResolverPort: createPricingResolver({
        "variant-item-alpha-400:one_time": price({
          mode: "one_time",
          unitPriceMinor: 12300,
          priceEntryId: "price-one-example-tax",
        }),
      }),
      taxProfile: exampleTaxProfile,
      supportedTaxProfiles: [exampleTaxProfile],
      now: () => "2026-06-05T10:00:00.000Z",
    });

    const response = await port.createQuote({
      mode: "one_time",
      lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }],
      promoCodes: [],
    });

    expect(createQuoteResponseSchema.parse(response)).toEqual(response);
    expect(response.quote.lines[0].tax).toMatchObject({
      country: "QZ",
      category: "standard",
      vatRateBps: 2300,
      legalBasis: "Example VAT rule",
      netAmount: { amountMinor: 10000, currency: "XXX" },
      vatAmount: { amountMinor: 2300, currency: "XXX" },
      grossAmount: { amountMinor: 12300, currency: "XXX" },
    });
    expect(response.quote).toMatchObject({
      subtotalGross: { amountMinor: 12300, currency: "XXX" },
      totalGross: { amountMinor: 12300, currency: "XXX" },
      netTotal: { amountMinor: 10000, currency: "XXX" },
      taxTotal: { amountMinor: 2300, currency: "XXX" },
    });
  });

  it("rejects tax profiles that are not declared in the instance configuration", () => {
    expect(() =>
      createDbBackedCommerceQuotePort({
        catalogReadPort: createCatalogReadPort(),
        pricingResolverPort: createPricingResolver({}),
        taxProfile: {
          included: true,
          country: "ZZ",
          category: "example_category",
          vatRateBps: 1,
          legalBasis: "Misconfigured test rate",
        },
      }),
    ).toThrowError("Unsupported commerce tax profile");
  });

  describe("per-line tax profiles and mixed-VAT quotes", () => {
    const reducedProfile: CommerceTaxProfile = {
      included: true,
      country: "QZ",
      category: "reduced",
      vatRateBps: 800,
      legalBasis: "Example reduced VAT rule",
    };
    const standardProfile: CommerceTaxProfile = {
      included: true,
      country: "QZ",
      category: "standard",
      vatRateBps: 2300,
      legalBasis: "Example standard VAT rule",
    };
    const lowProfile: CommerceTaxProfile = {
      included: true,
      country: "QZ",
      category: "low",
      vatRateBps: 500,
      legalBasis: "Example low VAT rule",
    };
    const mixedSchemas = createCommerceQuoteSchemas({
      currencySchema: z.literal("XXX"),
      productSlugSchema: z.string().min(1),
      contextSchema: z.object({
        mode: z.enum(["one_time", "subscription"]),
        cadenceDays: z.number().int().positive().nullable().optional(),
        promoCodes: z.array(z.string()),
      }),
      allowMixedVatRates: true,
    });
    const strictSchemas = createCommerceQuoteSchemas({
      currencySchema: z.literal("XXX"),
      productSlugSchema: z.string().min(1),
      contextSchema: z.object({
        mode: z.enum(["one_time", "subscription"]),
        cadenceDays: z.number().int().positive().nullable().optional(),
        promoCodes: z.array(z.string()),
      }),
    });

    function buildMultiRatePort(options?: {
      prices?: Record<string, number>;
      shippingFlatMinor?: number;
      discounts?: { promotionId: string; appliesTo: "order_total" | "line" | "shipping"; amountOffMinor: number; reasonCode: string }[];
      resolveLineTaxProfile?: (item: { skuCode: string }) => CommerceTaxProfile;
      mixedVatOrderDiscounts?: "refuse" | "allocate";
    }) {
      const prices = options?.prices ?? {
        "variant-reduced:one_time": 1080,
        "variant-standard:one_time": 1230,
      };
      const items = [
        {
          skuCode: "SKU-REDUCED",
          productSlug: "item-reduced",
          variantId: "variant-reduced",
          sellability: { oneTime: true, subscription: true },
        },
        {
          skuCode: "SKU-STANDARD",
          productSlug: "item-standard",
          variantId: "variant-standard",
          sellability: { oneTime: true, subscription: true },
        },
        {
          skuCode: "SKU-LOW",
          productSlug: "item-low",
          variantId: "variant-low",
          sellability: { oneTime: true, subscription: true },
        },
      ];
      return createQuoteEngine({
        quoteCatalogReadPort: { listQuoteCatalogItems: async () => items },
        isStrictD1Quote: false,
        pricingResolverPort: createPricingResolver(
          Object.fromEntries(
            Object.entries(prices).map(([key, unitPriceMinor]) => [
              key,
              price({ mode: "one_time", unitPriceMinor, priceEntryId: `price-${key}` }),
            ]),
          ),
        ),
        taxProfile: reducedProfile,
        supportedTaxProfiles: [reducedProfile, standardProfile, lowProfile],
        resolveLineTaxProfile: options?.resolveLineTaxProfile ?? ((item) =>
          item.skuCode === "SKU-STANDARD" ? standardProfile : item.skuCode === "SKU-LOW" ? lowProfile : reducedProfile
        ),
        regionCode: "QZ",
        currency: "XXX",
        now: () => "2029-06-05T10:00:00.000Z",
        ...(options?.mixedVatOrderDiscounts ? { mixedVatOrderDiscounts: options.mixedVatOrderDiscounts } : {}),
        ...(options?.shippingFlatMinor !== undefined ? { shippingFlatMinor: async () => options.shippingFlatMinor! } : {}),
        hasPromotionCodePort: false,
        lineContext: () => ({}),
        quoteContext: (request) => () => ({
          mode: request.mode,
          cadenceDays: request.cadenceDays ?? null,
          promoCodes: request.promoCodes,
        }),
        resolveAutomaticQuotePromotions: async () => ({
          discounts: options?.discounts ?? [],
          codeRejections: [],
        }),
        applyPromotionCodesV2: async ({ discounts, codeRejections }) => ({
          discounts,
          codeRejections,
          codeRejectionDetails: [],
        }),
      });
    }

    it("uses the resolved single rate when a uniform basket differs from the store default taxProfile", async () => {
      const port = buildMultiRatePort({
        prices: { "variant-standard:one_time": 1230 },
        shippingFlatMinor: 246,
        discounts: [{ promotionId: "p1", appliesTo: "order_total", amountOffMinor: 123, reasonCode: "order_promo" }],
      });
      const response = await port.createQuote({
        mode: "one_time",
        lines: [{ sku: "SKU-STANDARD", quantity: 1 }],
        promoCodes: [],
      });

      expect(strictSchemas.createQuoteResponseSchema.parse(response)).toEqual(response);
      expect(mixedSchemas.createQuoteResponseSchema.parse(response)).toEqual(response);
      expect(response.quote.totalGross.amountMinor).toBe(1353);
      expect(response.quote.netTotal.amountMinor).toBe(1100);
      expect(response.quote.taxTotal.amountMinor).toBe(253);
    });

    it("quotes mixed-VAT baskets with a shipping discount, proportional shipping split, and verifier parity", async () => {
      const port = buildMultiRatePort({
        prices: {
          "variant-reduced:one_time": 105,
          "variant-standard:one_time": 105,
        },
        shippingFlatMinor: 100,
        discounts: [{ promotionId: "ship-off", appliesTo: "shipping", amountOffMinor: 20, reasonCode: "ship_promo" }],
      });
      const response = await port.createQuote({
        mode: "one_time",
        lines: [
          { sku: "SKU-REDUCED", quantity: 1 },
          { sku: "SKU-STANDARD", quantity: 1 },
        ],
        promoCodes: [],
      });

      expect(strictSchemas.createQuoteResponseSchema.safeParse(response).success).toBe(false);
      expect(mixedSchemas.createQuoteResponseSchema.parse(response)).toEqual(response);
      // Lines [105 @ 8% (net 97), 105 @ 23% (net 85)] = 182.
      // Effective shipping 80 splits by weights [105, 105] -> [40 @ 8% (net 37), 40 @ 23% (net 33)] = 70.
      expect(response.quote.totalGross.amountMinor).toBe(290);
      expect(response.quote.netTotal.amountMinor).toBe(252);
      expect(response.quote.taxTotal.amountMinor).toBe(38);

      const verifier = createDbBackedCommerceQuoteSnapshotVerifier(
        port,
        (snapshot) => ({
          mode: snapshot.quote.context?.mode ?? "one_time",
          lines: snapshot.quote.lines.map((line) => ({ sku: line.sku, quantity: line.quantity })),
          promoCodes: snapshot.quote.context?.promoCodes ?? [],
        }),
        mixedSchemas.createQuoteResponseSchema,
      );
      await expect(verifier.verifyQuoteSnapshot(response)).resolves.toEqual(response);
    });

    it("quotes promoted mixed-VAT baskets including equal-price tie-breaks, multi-qty lines, and full-merchandise discounts", async () => {
      // 1999 @ 8 %, 1999 @ 23 %, 499 @ 5 % with order discount 100 -> discounts [45, 44, 11] -> effective [1954, 1955, 488].
      const promotedPort = buildMultiRatePort({
        prices: {
          "variant-reduced:one_time": 1999,
          "variant-standard:one_time": 1999,
          "variant-low:one_time": 499,
        },
        discounts: [{ promotionId: "order-off", appliesTo: "order_total", amountOffMinor: 100, reasonCode: "order_promo" }],
        mixedVatOrderDiscounts: "allocate",
      });
      const promoted = await promotedPort.createQuote({
        mode: "one_time",
        lines: [
          { sku: "SKU-REDUCED", quantity: 1 },
          { sku: "SKU-STANDARD", quantity: 1 },
          { sku: "SKU-LOW", quantity: 1 },
        ],
        promoCodes: [],
      });
      expect(mixedSchemas.createQuoteResponseSchema.parse(promoted)).toEqual(promoted);
      expect(strictSchemas.createQuoteResponseSchema.safeParse(promoted).success).toBe(false);
      // Nets: 1954@8% (1809) + 1955@23% (1589) + 488@5% (465) = 3863; gross = 4397; tax = 534.
      expect(promoted.quote.totalGross.amountMinor).toBe(4397);
      expect(promoted.quote.netTotal.amountMinor).toBe(3863);
      expect(promoted.quote.taxTotal.amountMinor).toBe(534);

      // Multi-qty line: 2 x 50 @ 23 % (100) + 1 x 100 @ 8 % (100), order discount 1 -> effective [99@23% (net 80), 100@8% (net 93)].
      const multiQtyPort = buildMultiRatePort({
        prices: {
          "variant-standard:one_time": 50,
          "variant-reduced:one_time": 100,
        },
        shippingFlatMinor: 20,
        discounts: [{ promotionId: "order-off", appliesTo: "order_total", amountOffMinor: 1, reasonCode: "order_promo" }],
        mixedVatOrderDiscounts: "allocate",
      });
      const multiQty = await multiQtyPort.createQuote({
        mode: "one_time",
        lines: [
          { sku: "SKU-STANDARD", quantity: 2 },
          { sku: "SKU-REDUCED", quantity: 1 },
        ],
        promoCodes: [],
      });
      expect(mixedSchemas.createQuoteResponseSchema.parse(multiQty)).toEqual(multiQty);
      // Effective [99 @ 23%, 100 @ 8%] -> shipping 20 splits [10@8% (net 9), 10@23% (net 8)] -> net 80+93+17=190, gross 219, tax 29.
      expect(multiQty.quote.totalGross.amountMinor).toBe(219);
      expect(multiQty.quote.netTotal.amountMinor).toBe(190);
      expect(multiQty.quote.taxTotal.amountMinor).toBe(29);

      // 100% order discount with paid shipping falls back to catalog weights for delivery allocation.
      const fullDiscountPort = buildMultiRatePort({
        prices: {
          "variant-reduced:one_time": 1000,
          "variant-standard:one_time": 1000,
        },
        shippingFlatMinor: 200,
        discounts: [{ promotionId: "all-off", appliesTo: "order_total", amountOffMinor: 2000, reasonCode: "full_discount" }],
        mixedVatOrderDiscounts: "allocate",
      });
      const fullDiscount = await fullDiscountPort.createQuote({
        mode: "one_time",
        lines: [
          { sku: "SKU-REDUCED", quantity: 1 },
          { sku: "SKU-STANDARD", quantity: 1 },
        ],
        promoCodes: [],
      });
      expect(mixedSchemas.createQuoteResponseSchema.parse(fullDiscount)).toEqual(fullDiscount);
      // Shipping 200 splits [100@8% (net 93), 100@23% (net 81)] = 174 net, 26 tax.
      expect(fullDiscount.quote.totalGross.amountMinor).toBe(200);
      expect(fullDiscount.quote.netTotal.amountMinor).toBe(174);
      expect(fullDiscount.quote.taxTotal.amountMinor).toBe(26);

      // Out-of-range discount emits explicit mixed_vat_discount_exceeds_basis reason.
      const exceedingDiscountPort = buildMultiRatePort({
        prices: {
          "variant-reduced:one_time": 500,
          "variant-standard:one_time": 500,
        },
        discounts: [{ promotionId: "too-big", appliesTo: "order_total", amountOffMinor: 1001, reasonCode: "excess" }],
        mixedVatOrderDiscounts: "allocate",
      });
      await expect(
        exceedingDiscountPort.createQuote({
          mode: "one_time",
          lines: [
            { sku: "SKU-REDUCED", quantity: 1 },
            { sku: "SKU-STANDARD", quantity: 1 },
          ],
          promoCodes: [],
        }),
      ).rejects.toMatchObject({
        code: "PRICING_INVARIANT_VIOLATION",
        details: { reason: "mixed_vat_discount_exceeds_basis" },
      });
    });

    it("refuses a mixed-VAT order discount unless the host opts in to allocation", async () => {
      const request = {
        mode: "one_time" as const,
        lines: [
          { sku: "SKU-REDUCED", quantity: 1 },
          { sku: "SKU-STANDARD", quantity: 1 },
        ],
        promoCodes: [],
      };
      const discounts = [{ promotionId: "order-off", appliesTo: "order_total" as const, amountOffMinor: 200, reasonCode: "order_promo" }];
      for (const mixedVatOrderDiscounts of [undefined, "refuse" as const]) {
        await expect(buildMultiRatePort({ discounts, mixedVatOrderDiscounts }).createQuote(request)).rejects.toMatchObject({
          code: "PRICING_INVARIANT_VIOLATION",
          details: { reason: "mixed_vat_order_discount_unsupported" },
        });
      }
      const allocated = await buildMultiRatePort({ discounts, mixedVatOrderDiscounts: "allocate" }).createQuote(request);
      expect(allocated.quote.discountTotalGross.amountMinor).toBe(200);
      // Without a discount the default still quotes the mixed-VAT basket.
      const undiscounted = await buildMultiRatePort().createQuote(request);
      expect(undiscounted.quote.totalGross.amountMinor).toBe(2310);
    });

    it("refuses zero-catalog mixed-VAT paid shipping, untargeted line discounts, and undeclared or null per-line profiles", async () => {
      const zeroCatalogPort = buildMultiRatePort({
        prices: {
          "variant-reduced:one_time": 0,
          "variant-standard:one_time": 0,
        },
        shippingFlatMinor: 200,
      });
      await expect(
        zeroCatalogPort.createQuote({
          mode: "one_time",
          lines: [
            { sku: "SKU-REDUCED", quantity: 1 },
            { sku: "SKU-STANDARD", quantity: 1 },
          ],
          promoCodes: [],
        }),
      ).rejects.toMatchObject({
        code: "PRICING_INVARIANT_VIOLATION",
        details: { reason: "mixed_vat_shipping_basis_empty" },
      });

      const lineDiscountPort = buildMultiRatePort({
        discounts: [{ promotionId: "bad-line", appliesTo: "line", amountOffMinor: 100, reasonCode: "line_promo" }],
      });
      await expect(
        lineDiscountPort.createQuote({
          mode: "one_time",
          lines: [
            { sku: "SKU-REDUCED", quantity: 1 },
            { sku: "SKU-STANDARD", quantity: 1 },
          ],
          promoCodes: [],
        }),
      ).rejects.toMatchObject({
        code: "PRICING_INVARIANT_VIOLATION",
        details: { reason: "mixed_vat_line_discount_unsupported" },
      });

      const undeclaredPort = buildMultiRatePort({
        resolveLineTaxProfile: () => ({ ...standardProfile, vatRateBps: 500 }),
      });
      await expect(
        undeclaredPort.createQuote({
          mode: "one_time",
          lines: [{ sku: "SKU-REDUCED", quantity: 1 }],
          promoCodes: [],
        }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_TAX_PROFILE" });

      const nullProfilePort = buildMultiRatePort({
        resolveLineTaxProfile: () => undefined as unknown as CommerceTaxProfile,
      });
      await expect(
        nullProfilePort.createQuote({
          mode: "one_time",
          lines: [{ sku: "SKU-REDUCED", quantity: 1 }],
          promoCodes: [],
        }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_TAX_PROFILE" });
    });
  });

  it("rejects unknown opaque SKUs and missing DB prices", async () => {
    const port = createDbBackedCommerceQuotePort({
      catalogReadPort: createCatalogReadPort(),
      pricingResolverPort: createPricingResolver({}),
    });

    await expect(
      port.createQuote({
        mode: "one_time",
        lines: [{ sku: "opaque:missing", quantity: 1 }],
        promoCodes: [],
      }),
    ).rejects.toMatchObject({ code: "UNKNOWN_SKU" });

    await expect(
      port.createQuote({
        mode: "one_time",
        lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }],
        promoCodes: [],
      }),
    ).rejects.toMatchObject({ code: "PRICE_NOT_CONFIGURED" });
  });

  it("keeps the complete public quote byte-equivalent when strict D1 policy facts match the legacy catalog", async () => {
    const prices = {
      "variant-item-alpha-400:subscription": price({ mode: "subscription", unitPriceMinor: 1340 }),
      "variant-item-alpha-400:one_time": price({ mode: "one_time", unitPriceMinor: 1490 }),
    };
    const request = {
      mode: "subscription" as const,
      lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }],
      cadenceDays: 21,
      promoCodes: [],
      sizeConstraint: COVERAGE_CONSTRAINT,
    };
    const legacy = createDbBackedCommerceQuotePort({
      catalogReadPort: createCatalogReadPort(),
      pricingResolverPort: createPricingResolver(prices),
      now: () => "2026-06-05T10:00:00.000Z",
    });
    const d1 = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: quoteCatalogReadPort(),
      commercePriceAuthorityPort: createCommercePriceAuthority({
        oneTime: prices["variant-item-alpha-400:one_time"]!,
        subscription: {
          kind: "subscription_policy",
          base: prices["variant-item-alpha-400:one_time"]!,
          unitPriceMinor: 1340,
          policy: subscriptionPolicy(),
        },
      }),
      now: () => "2026-06-05T10:00:00.000Z",
    });

    await expect(d1.createQuote(request)).resolves.toEqual(await legacy.createQuote(request));
    await expect(d1.createServerAuthoritativeQuote!(request)).resolves.toMatchObject({
      quote: { lines: [expect.objectContaining({
        catalogFacts: expect.objectContaining({
          version: "catalog_facts_v2",
          basePriceEntryId: "price-one",
          baseUnitAmountMinor: 1490,
          policyRevisionId: "33333333-3333-4333-8333-333333333333",
          policyDigest: "b".repeat(64),
        }),
      })] },
    });
  });

  it("prices an allocated offer before VAT, promotions and delivery without changing its retail reference", async () => {
    const request = { mode: "one_time" as const, lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }], promoCodes: ["SAVE"] };
    const offer = {
      priceReference: "private-offer-price-revision",
      currency: settlementProfile.defaultCurrency,
      lines: [{ ...request.lines[0]!, unitGrossMinor: 950 }],
    };
    const resolveQuoteShippingPromotions = vi.fn(async () => ({
      discounts: [{ promotionId: "promo", appliesTo: "order_total" as const, amountOffMinor: 50, reasonCode: "fixture" }],
      codeRejections: [], codeRejectionDetails: [], shippingGrossMinor: 100, hasShipping: true,
    }));
    const port = createQuoteEngine({
      quoteCatalogReadPort: quoteCatalogReadPort(),
      isStrictD1Quote: true,
      commercePriceAuthorityPort: createCommercePriceAuthority({ oneTime: price({ unitPriceMinor: 1000 }) }),
      taxProfile: exampleTaxProfile, supportedTaxProfiles: [exampleTaxProfile],
      regionCode: settlementProfile.regionCode, currency: offer.currency,
      hasPromotionCodePort: true, lineContext: () => ({}),
      now: () => "2026-06-05T10:00:00.000Z",
      quoteContext: (request) => () => ({ mode: request.mode, promoCodes: request.promoCodes }),
      resolveQuoteShippingPromotions,
      resolveAutomaticQuotePromotions: vi.fn(),
      applyPromotionCodesV2: vi.fn(),
    });
    const authoritative = await port.createServerAuthoritativeQuote(request, { oneTimeOfferPricing: offer });
    expect(resolveQuoteShippingPromotions).toHaveBeenCalledWith(expect.objectContaining({
      referenceProductMinor: 2000, subtotalGrossMinor: 1900,
    }));
    expect(authoritative.quote.lines[0]).toMatchObject({
      quantity: 2, unitPriceGross: { amountMinor: 950 }, lineSubtotalGross: { amountMinor: 1900 },
      pricingComponents: [
        expect.objectContaining({ componentType: "base_unit", amountMinor: 2000 }),
        expect.objectContaining({ componentType: "bundle", amountMinor: -100 }),
      ],
      catalogFacts: {
        version: "catalog_facts_v3", offerPriceReference: offer.priceReference,
        basePriceEntryId: "price-one", baseUnitAmountMinor: 1000,
        resolvedUnitAmountMinor: 950, resolvedLineAmountMinor: 1900,
      },
    });
    expect(authoritative.quote.lines[0]!.catalogFacts).not.toHaveProperty("resolvedPriceEntryId");
    expect(authoritative.quote.totalGross.amountMinor).toBe(1950);
    expect(authoritative.quote.netTotal.amountMinor + authoritative.quote.taxTotal.amountMinor).toBe(1950);
    expect(createQuoteResponseSchema.parse(authoritative)).toEqual(authoritative);
    const publicQuote = await port.createQuote(request, { oneTimeOfferPricing: offer });
    expect(JSON.stringify(publicQuote)).not.toContain(offer.priceReference);
    expect(publicQuote.quote.lines[0]).not.toHaveProperty("catalogFacts");
    const retailVerifier = createDbBackedCommerceQuoteSnapshotVerifier(port, () => request, createQuoteResponseSchema);
    await expect(retailVerifier.verifyQuoteSnapshot(publicQuote)).rejects.toMatchObject({ code: "QUOTE_SNAPSHOT_MISMATCH" });
    const offerVerifier = createDbBackedCommerceQuoteSnapshotVerifier({
      createQuote: input => port.createServerAuthoritativeQuote(input, { oneTimeOfferPricing: offer }),
    }, () => request, createQuoteResponseSchema);
    await expect(offerVerifier.verifyQuoteSnapshot(publicQuote)).resolves.toEqual(authoritative);

    // A client-supplied field cannot set the server quote option.
    const clientInput = { ...request, oneTimeOfferPricing: offer };
    expect((await port.createQuote(clientInput)).quote.subtotalGross.amountMinor).toBe(2000);
    const split = { ...request, lines: ["hi", "lo", "loose"].map(lineKey => ({
      lineKey, sku: request.lines[0]!.sku, quantity: 1,
    })) };
    const bundlePricing = split.lines.slice(0, 2).map((part, i) => ({
      ...part, unitGrossMinor: 1000 - i, priceReference: "bundle:pair",
    }));
    const { quote } = await port.createServerAuthoritativeQuote(split, { bundlePricing });
    expect(quote.lines.map(part => part.unitPriceGross.amountMinor)).toEqual([1000, 999, 1000]);
    expect(quote.subtotalGross.amountMinor).toBe(2999);
    expect(quote.totalGross.amountMinor).toBe(3049);
    expect(quote.netTotal.amountMinor + quote.taxTotal.amountMinor).toBe(3049);
    expect((await port.createQuote({ ...split, ...{ bundlePricing } })).quote.subtotalGross.amountMinor).toBe(3000);
    // Distinct shares for the same SKU belong to the position-keyed native bundle contract.
    await expect(port.createServerAuthoritativeQuote({ ...split, lines: split.lines.slice(0, 2) }, {
      oneTimeOfferPricing: { ...offer, lines: bundlePricing.map(({ sku, quantity, unitGrossMinor }) => ({
        sku, quantity, unitGrossMinor,
      })) },
    })).rejects.toMatchObject({ code: "PRICING_INVARIANT_VIOLATION" });
    await expect(port.createServerAuthoritativeQuote(split, {
      bundlePricing: bundlePricing.map(part => ({ ...part, quantity: 2 })),
    })).rejects.toThrow();

  });

  it("rounds a promoted bundle at the paid source lines even at one VAT rate", async () => {
    const taxProfile = { ...exampleTaxProfile, vatRateBps: 2000 };
    const base = price({ unitPriceMinor: 3900 });
    const port = createQuoteEngine({
      quoteCatalogReadPort: quoteCatalogReadPort(), isStrictD1Quote: true,
      commercePriceAuthorityPort: { async resolvePrice() { return { kind: "one_time", base, unitPriceMinor: base.unitPriceMinor }; } },
      taxProfile, supportedTaxProfiles: [taxProfile], regionCode: "ZZ", currency: "XTS",
      hasPromotionCodePort: false, lineContext: () => ({}),
      quoteContext: request => () => ({ mode: request.mode, promoCodes: request.promoCodes }),
      resolveQuoteShippingPromotions: async ({ subtotalGrossMinor }) => ({
        discounts: [{ promotionId: "promo", appliesTo: "order_total", amountOffMinor: subtotalGrossMinor === 7799 ? 5 : 4, reasonCode: "fixture" }],
        codeRejections: [], codeRejectionDetails: [], shippingGrossMinor: 0, hasShipping: true,
      }),
      resolveAutomaticQuotePromotions: vi.fn(), applyPromotionCodesV2: vi.fn(),
    });
    const schemas = createCommerceQuoteSchemas({ currencySchema: z.literal("XTS"), productSlugSchema: z.string(), contextSchema: z.unknown() });
    const request = { mode: "one_time" as const, lines: ["high", "low"].map(lineKey => ({
      lineKey, sku: "opaque:item-alpha.v1", quantity: 1,
    })), promoCodes: [] };
    const bundlePricing = request.lines.map((line, index) => ({ ...line, unitGrossMinor: 3900 - index, priceReference: "bundle:pair" }));
    const authoritative = await port.createServerAuthoritativeQuote(request, { bundlePricing });
    expect(schemas.createQuoteResponseSchema.parse(authoritative).quote).toMatchObject({
      vatAllocation: "effective_lines_v1", totalGross: { amountMinor: 7794 },
      netTotal: { amountMinor: 6496 }, taxTotal: { amountMinor: 1298 },
    });
    const published = await port.createQuote(request, { bundlePricing });
    expect(schemas.publicCreateQuoteResponseSchema.parse(published)).toEqual(published);
    published.quote.netTotal.amountMinor--;
    published.quote.taxTotal.amountMinor++;
    expect(schemas.publicCreateQuoteResponseSchema.safeParse(published).success).toBe(false);
    const ordinary = await port.createQuote(request);
    expect(ordinary.quote).not.toHaveProperty("vatAllocation");
    expect(schemas.publicCreateQuoteResponseSchema.parse(ordinary).quote).toMatchObject({
      totalGross: { amountMinor: 7796 }, netTotal: { amountMinor: 6497 }, taxTotal: { amountMinor: 1299 },
    });
  });

  it("refuses unsafe or incomplete offer allocations instead of using retail as a fallback", async () => {
    const request = { mode: "one_time" as const, lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }], promoCodes: [] };
    const line = { ...request.lines[0]!, unitGrossMinor: 950 };
    const offer: OneTimeOfferPricing = { priceReference: "revision", currency: settlementProfile.defaultCurrency, lines: [line] };
    const port = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: quoteCatalogReadPort(),
      commercePriceAuthorityPort: createCommercePriceAuthority({ oneTime: price({ unitPriceMinor: 1000 }) }),
    });
    for (const invalid of [
      { ...offer, priceReference: " " },
      { ...offer, currency: "XTS" },
      { ...offer, lines: [] },
      { ...offer, lines: [line, line] },
      { ...offer, lines: [{ ...line, sku: "opaque:other" }] },
      { ...offer, lines: [{ ...line, quantity: 1 }] },
      { ...offer, lines: [{ ...line, unitGrossMinor: 0 }] },
      { ...offer, lines: [{ ...line, unitGrossMinor: 1.5 }] },
      { ...offer, lines: [{ ...line, unitGrossMinor: Number.MAX_SAFE_INTEGER }] },
      { ...offer, lines: [{ ...line, unitGrossMinor: 1001 }] },
    ]) {
      await expect(port.createQuote(request, { oneTimeOfferPricing: invalid })).rejects.toMatchObject({
        code: "PRICING_INVARIANT_VIOLATION",
      });
    }
    await expect(port.createQuote({ ...request, mode: "subscription" }, { oneTimeOfferPricing: offer }))
      .rejects.toMatchObject({ code: "PRICING_INVARIANT_VIOLATION" });
    await expect(port.createQuote({ ...request, lines: [{ ...request.lines[0]!, modeAtLine: "subscription" }] }, { oneTimeOfferPricing: offer }))
      .rejects.toMatchObject({ code: "PRICING_INVARIANT_VIOLATION" });
  });

  it("derives a strict D1 subscription price from the authority policy result", async () => {
    const commercePriceAuthorityPort = createCommercePriceAuthority({
      oneTime: price({ mode: "one_time", unitPriceMinor: 1490, matchedMinQty: 1 }),
      subscription: {
        kind: "subscription_policy",
        base: price({ mode: "one_time", unitPriceMinor: 1490, matchedMinQty: 1 }),
        unitPriceMinor: 1340,
        policy: subscriptionPolicy(),
      },
    });
    const port = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: quoteCatalogReadPort(),
      commercePriceAuthorityPort,
      now: () => "2026-06-05T10:00:00.000Z",
    });

    await expect(port.createServerAuthoritativeQuote!({
      mode: "subscription",
      lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }],
      cadenceDays: 21,
      promoCodes: [],
    })).resolves.toMatchObject({
      quote: { lines: [expect.objectContaining({
        unitPriceGross: expect.objectContaining({ amountMinor: 1340 }),
        catalogFacts: expect.objectContaining({
          version: "catalog_facts_v2",
          basePriceEntryId: "price-one",
          policyRevisionId: "33333333-3333-4333-8333-333333333333",
          policyDigest: "b".repeat(64),
        }),
      })] },
    });
    expect(commercePriceAuthorityPort.resolvePrice).toHaveBeenCalledWith(expect.objectContaining({
      mode: "subscription", channel: "D2C",
      regionCode: settlementProfile.regionCode, currency: settlementProfile.defaultCurrency,
    }));
  });

  it("keeps v1 provenance only for the strict authority's explicit pre-cutover legacy subscription result", async () => {
    const legacyResolved = price({
      mode: "subscription",
      unitPriceMinor: 1340,
      priceEntryId: "price-sub-legacy",
    });
    const port = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: quoteCatalogReadPort(),
      commercePriceAuthorityPort: createCommercePriceAuthority({
        oneTime: price({ mode: "one_time", unitPriceMinor: 1490, matchedMinQty: 1 }),
        subscription: {
          kind: "subscription_legacy",
          base: price({ mode: "one_time", unitPriceMinor: 1490, matchedMinQty: 1 }),
          unitPriceMinor: 1340,
          legacyResolved,
        },
      }),
    });

    await expect(port.createServerAuthoritativeQuote!({
      mode: "subscription",
      lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }],
      cadenceDays: 21,
      promoCodes: [],
    })).resolves.toMatchObject({
      quote: { lines: [expect.objectContaining({
        catalogFacts: expect.objectContaining({
          version: "catalog_facts_v1",
          resolvedPriceEntryId: "price-sub-legacy",
          basePriceEntryId: "price-one",
        }),
      })] },
    });
  });

  it("fails closed when the strict authority cannot return the exact one-time base price", async () => {
    const commercePriceAuthorityPort: CommercePriceAuthorityPort = {
      resolvePrice: vi.fn(async () => {
        throw new CommercePriceAuthorityError("base_price_not_found");
      }),
    };
    const port = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: quoteCatalogReadPort(),
      commercePriceAuthorityPort,
    });

    await expect(port.createServerAuthoritativeQuote!({
      mode: "subscription",
      lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }],
      cadenceDays: 21,
      promoCodes: [],
    })).rejects.toMatchObject({
      name: "CommerceQuoteError",
      code: "PRICE_NOT_CONFIGURED",
      details: { reason: "base_price_not_found" },
    });
  });

  it("refuses a D1 SKU that is inactive for the requested purchase mode before price resolution", async () => {
    const commercePriceAuthorityPort = createCommercePriceAuthority({
      oneTime: price({ mode: "one_time", unitPriceMinor: 1490, matchedMinQty: 1 }),
      subscription: {
        kind: "subscription_policy",
        base: price({ mode: "one_time", unitPriceMinor: 1490, matchedMinQty: 1 }),
        unitPriceMinor: 1340,
        policy: subscriptionPolicy(),
      },
    });
    const port = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: quoteCatalogReadPort({ sellability: { oneTime: true, subscription: false } }),
      commercePriceAuthorityPort,
    });

    await expect(port.createQuote({
      mode: "subscription",
      lines: [{ sku: "opaque:item-alpha.v1", quantity: 1 }],
      cadenceDays: 21,
      promoCodes: [],
    })).rejects.toMatchObject({ code: "UNKNOWN_SKU", details: { mode: "subscription" } });
    expect(commercePriceAuthorityPort.resolvePrice).not.toHaveBeenCalled();
  });
});

function createCatalogReadPort(): CatalogReadPort {
  const products = [catalogProduct()];
  return {
    async listProducts() {
      return products;
    },
    async getProductBySlug(slug) {
      return products.find((product) => product.slug === slug) ?? null;
    },
    async listAttributes() {
      return [];
    },
  };
}

function createPricingResolver(prices: Record<string, ResolvedPrice>): PricingResolverPort {
  return {
    resolvePrice: vi.fn(async (query: ResolvePriceQuery) => prices[`${query.variantId}:${query.mode}`] ?? null),
  };
}

function createCommercePriceAuthority(input: {
  oneTime: ResolvedPrice;
  subscription: Extract<Awaited<ReturnType<CommercePriceAuthorityPort["resolvePrice"]>>, { kind: "subscription_policy" | "subscription_legacy" }>;
}): CommercePriceAuthorityPort & { resolvePrice: ReturnType<typeof vi.fn> } {
  const resolvePrice: CommercePriceAuthorityPort["resolvePrice"] = async (query) => query.mode === "one_time"
    ? { kind: "one_time", base: input.oneTime, unitPriceMinor: input.oneTime.unitPriceMinor }
    : input.subscription;
  return {
    resolvePrice: vi.fn(resolvePrice),
  };
}

function subscriptionPolicy() {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    revisionNo: 1,
    priceListId: "44444444-4444-4444-8444-444444444444",
    regionCode: settlementProfile.regionCode,
    currency: settlementProfile.defaultCurrency,
    channel: "D2C",
    effectiveFrom: "2026-06-01T00:00:00.000Z",
    effectiveTo: null,
    discountBps: 1000,
    roundingQuantumMinor: 10,
    roundingRule: "FLOOR_TO_QUANTUM",
    digest: "b".repeat(64),
  } as const;
}

function quoteCatalogReadPort(
  overrides: Partial<Awaited<ReturnType<CommerceQuoteCatalogReadPort["listQuoteCatalogItems"]>>[number]> = {},
): CommerceQuoteCatalogReadPort {
  return {
    async listQuoteCatalogItems() {
      const [item] = await createLegacyCommerceQuoteCatalogReadPort(
        createCatalogReadPort(),
      ).listQuoteCatalogItems();
      return [{
        ...item,
        ...overrides,
        skuId: "11111111-1111-4111-8111-111111111111",
        documentRevision: overrides.documentRevision ?? {
          id: "11111111-1111-4111-8111-111111111111",
          digest: "a".repeat(64),
        },
      }];
    },
  };
}

function price(overrides: Partial<ResolvedPrice>): ResolvedPrice {
  return {
    variantId: "variant-item-alpha-400",
    mode: "one_time",
    matchedMinQty: 1,
    unitPriceMinor: 1490,
    amountKind: "gross",
    priceListId: "list-example",
    priceEntryId: "price-one",
    resolvedAt: "2026-06-05T10:00:00.000Z",
    ...overrides,
  };
}

function catalogProduct(): CatalogProduct {
  return {
    id: "product-item-alpha",
    slug: "item-alpha",
    displayName: "Item Alpha",
    lineName: "Example line",
    segment: "segment_a",
    publicationStatus: "published",
    route: { qaa: "/items/alpha", qab: "/items/alpha-alternate" },
    primarySku: {
      sku: "opaque:item-alpha.v1",
      productSlug: "item-alpha",
      variantId: "variant-item-alpha-400",
      publicationStatus: "published",
      unit: "unit_a",
      netWeightGrams: 400,
      pricing: {
        status: "configured",
        listPrice: { amountMinor: 1490, currency: "XXX" },
        taxCategory: "example_category",
        externalRefs: {
          paymentProviderPriceId: null,
          inventoryProviderSku: null,
        },
      },
    },
    variants: [
      {
        sku: "opaque:item-alpha.v1",
        productSlug: "item-alpha",
        variantId: "variant-item-alpha-400",
        publicationStatus: "published",
        unit: "unit_a",
        netWeightGrams: 400,
        pricing: {
          status: "configured",
          listPrice: { amountMinor: 1490, currency: "XXX" },
          taxCategory: "example_category",
          externalRefs: {
            paymentProviderPriceId: null,
            inventoryProviderSku: null,
          },
        },
      },
    ],
    composition: {
      rawComponents: "",
      rawComponentsQab: null,
      items: [],
      attributeSlugs: ["item-alpha"],
      usagePer100Units: 123,
    },
    metadata: {
      format: "unit_a",
      usagePer100Units: 123,
      legacyStatus: null,
    },
  };
}
