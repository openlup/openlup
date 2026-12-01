import { createHash } from "node:crypto";
import { buildLineBreakdown } from "@openlup/core/pricing";
import { mapPricingComponent } from "../../src/pricing/dbBackedCommerceQuoteHelpers.js";
import { describe, expect, it } from "vitest";
import type { CreateQuoteResponse, CommerceQuoteCatalogItem } from "../../src/pricing/index.js";
import {
  catalogFactsForQuoteLine,
  projectPublicQuoteSnapshot,
  quoteDigest,
} from "../../src/pricing/index.js";
import { canonicalCatalogDraftJson as canonical } from "../../src/catalog/contracts/draft.js";
import { splitIncludedVat } from "../../src/pricing/quoteSchemas.js";
import { authenticateSelectedOfferReview, promotionQuoteAcceptanceEnvelope as codec } from "../../src/promotions/promotionQuoteAcceptanceEnvelope.js";

import { id, moneyGolden, sealQuote } from "./quoteMoneyV2Fixtures.js";

const TEST_CURRENCY = "XXX";

it("pins the registered domain, canonical UTF-8 framing and encoder bounds", () => {
  const document = { policy: "not_applicable", lines: [
    { sku: "ARTICLE-A", selector: "opaque:α" }, { sku: "ARTICLE-B", selector: "opaque:β" },
  ] };
  expect(quoteDigest("catalog.owner-quote.v0", document)).toBe("29bc5f4314f138ef984f252b09391e4ad8f0e41fa3c1d23ab3932dcb95537e92");
  expect(() => quoteDigest("unknown" as never, document)).toThrow("quote_digest_dialect_unsupported");
  expect(() => quoteDigest("catalog.owner-quote.v0", "λ".repeat(524_288))).toThrow("draft_payload_too_large");
  const deep = Array.from({ length: 49 }).reduce<unknown>(value => [value], null);
  expect(() => quoteDigest("catalog.owner-quote.v0", deep)).toThrow("draft_json_depth");
});

it("pins the canonical Unicode quote money and final quote digests", () => {
  const body = moneyGolden();
  const { quoteDigest: _digest, ...final } = sealQuote(body);
  expect(quoteDigest("commerce.quote-money.v2", body)).toBe("6da5f2ae74154e53ce12da4b60cfccbe5b847a3e2bb88834a283ebf939479f0e");
  expect(quoteDigest("commerce.quote.v2", final)).toBe("dc27ad4548ef9ccf0e34ac94d96e56beef822a5ddb2c1a1d60c6217a6241459d");
  const { price, ...other } = body;
  const { priceEvidenceRef, ...otherPrice } = price;
  expect(quoteDigest("commerce.quote-money.v2", { price: { priceEvidenceRef, ...otherPrice }, ...other })).toBe(final.moneyDigest);
  expect(quoteDigest("commerce.quote-money.v2", { ...body, lines: [...body.lines].reverse() })).not.toBe(final.moneyDigest);
  expect(quoteDigest("commerce.quote.v2", { status: final.status, ...Object.fromEntries(Object.entries(final).filter(([key]) => key !== "status").reverse()) } as typeof final)).toBe(_digest);
});

it("pins the quote presentation dialect and its nested canonical frame", () => {
  expect(quoteDigest("commerce.quote-presentation.v2", [
    "098959dbaccb5a6becc8f01f11478ce47ab2384f7ca793232e73051e8855c0f4",
    ["service-a", "service-b"], { currency: TEST_CURRENCY, amountMinor: 8 },
  ])).toBe("ba689fa625a12af4916b475311099d5e50723368b732af0eb2989f00158ff501");
});

it("commits status, allocations and destination even at equal payable", () => {
  const original = sealQuote();
  const { quoteDigest: digest, ...final } = original;
  expect(quoteDigest("commerce.quote.v2", { ...final, status: "estimate" })).not.toBe(digest);
  const body = moneyGolden();
  const [first, ...rest] = body.lines;
  const [share] = first.discountAllocations;
  for (const altered of [
    { ...body, lines: [{ ...first, discountAllocations: [{ ...share, allocationId: id(7) }] }, ...rest] },
    { ...body, destination: { ...body.destination, snapshotRef: id(8) } },
  ]) {
    expect(altered.payableMinor).toBe(body.payableMinor);
    const sealed = sealQuote(altered);
    expect(sealed.moneyDigest).not.toBe(original.moneyDigest);
    expect(sealed.quoteDigest).not.toBe(digest);
  }
});

describe("catalog facts provenance", () => {
  it("records document and one-time base price facts without policy authority", () => {
    expect(catalogFactsForQuoteLine(
      true, strictItem(), { priceEntryId: "resolved-entry", unitPriceMinor: 1340 },
      { priceEntryId: "base-entry", unitPriceMinor: 1490 }, "subscription",
      "2026-06-05T10:00:00.000Z", TEST_CURRENCY, 1340, 2680, 1490,
    )).toEqual({
      version: "catalog_facts_v1",
      skuId: "11111111-1111-4111-8111-111111111111",
      documentRevisionId: "22222222-2222-4222-8222-222222222222",
      documentDigest: "a".repeat(64),
      resolvedPriceEntryId: "resolved-entry",
      basePriceEntryId: "base-entry",
      mode: "subscription",
      atTime: "2026-06-05T10:00:00.000Z",
      currency: TEST_CURRENCY,
      resolvedUnitAmountMinor: 1340,
      resolvedLineAmountMinor: 2680,
      baseUnitAmountMinor: 1490,
    });
  });

  it("records policy-derived subscriptions as v2 without fabricating an authored subscription entry", () => {
    expect(catalogFactsForQuoteLine(
      true, strictItem(), { priceEntryId: "base-entry", unitPriceMinor: 1340 },
      { priceEntryId: "base-entry", unitPriceMinor: 1490 }, "subscription",
      "2026-06-05T10:00:00.000Z", TEST_CURRENCY, 1340, 2680, 1490,
      { policyRevisionId: "33333333-3333-4333-8333-333333333333", policyDigest: "b".repeat(64) },
    )).toEqual({
      version: "catalog_facts_v2",
      skuId: "11111111-1111-4111-8111-111111111111",
      documentRevisionId: "22222222-2222-4222-8222-222222222222",
      documentDigest: "a".repeat(64),
      basePriceEntryId: "base-entry",
      policyRevisionId: "33333333-3333-4333-8333-333333333333",
      policyDigest: "b".repeat(64),
      mode: "subscription",
      atTime: "2026-06-05T10:00:00.000Z",
      currency: TEST_CURRENCY,
      resolvedUnitAmountMinor: 1340,
      resolvedLineAmountMinor: 2680,
      baseUnitAmountMinor: 1490,
    });
  });

  it("rejects a policy on a one-time line", () => {
    let error: unknown;
    try {
      catalogFactsForQuoteLine(
        true, strictItem(), { priceEntryId: "base-entry", unitPriceMinor: 1490 },
        { priceEntryId: "base-entry", unitPriceMinor: 1490 }, "one_time",
        "2026-06-05T10:00:00.000Z", TEST_CURRENCY, 1490, 1490, 1490,
        { policyRevisionId: "33333333-3333-4333-8333-333333333333", policyDigest: "b".repeat(64) },
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "PRICING_INVARIANT_VIOLATION" });
  });

  it("fails closed for a strict port with incomplete document facts", () => {
    let error: unknown;
    try {
      catalogFactsForQuoteLine(
        true,
        { ...strictItem(), documentRevision: { id: null, digest: null } },
        { priceEntryId: "resolved-entry", unitPriceMinor: 1340 },
        { priceEntryId: "base-entry", unitPriceMinor: 1490 }, "one_time",
        "2026-06-05T10:00:00.000Z", TEST_CURRENCY, 1490, 1490, 1490,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "PRICE_NOT_CONFIGURED", details: { sku: "opaque:item-alpha.v1" } });
    expect(catalogFactsForQuoteLine(
      false,
      { ...strictItem(), documentRevision: { id: null, digest: null } },
      { priceEntryId: "resolved-entry", unitPriceMinor: 1340 },
      { priceEntryId: "base-entry", unitPriceMinor: 1490 }, "one_time",
      "2026-06-05T10:00:00.000Z", TEST_CURRENCY, 1490, 1490, 1490,
    )).toBeUndefined();
  });

  it("keeps all public money fields and strips only server provenance", () => {
    const enriched = quoteResponse();
    enriched.quote.lines[0]!.catalogFacts = catalogFactsForQuoteLine(
      true, strictItem(), { priceEntryId: "resolved-entry", unitPriceMinor: 1490 },
      { priceEntryId: "base-entry", unitPriceMinor: 1490 }, "one_time",
      "2026-06-05T10:00:00.000Z", TEST_CURRENCY, 1490, 1490, 1490,
    );
    const publicQuote = projectPublicQuoteSnapshot(enriched);

    const { catalogFacts: _catalogFacts, ...publicLine } = enriched.quote.lines[0]!;
    expect(publicQuote).toEqual({
      ...enriched,
      quote: { ...enriched.quote, lines: [publicLine] },
    });
    expect(publicQuote.quote.lines[0]).not.toHaveProperty("catalogFacts");
  });
});

function strictItem(): CommerceQuoteCatalogItem & { usagePer100Units: number } {
  return {
    skuId: "11111111-1111-4111-8111-111111111111",
    skuCode: "opaque:item-alpha.v1",
    variantId: "variant-item-alpha-400",
    productSlug: "item-alpha",
    netWeightG: 400,
    usagePer100Units: 123,
    isAddon: false,
    sellability: { oneTime: true, subscription: true },
    documentRevision: {
      id: "22222222-2222-4222-8222-222222222222",
      digest: "a".repeat(64),
    },
  };
}

function quoteResponse(currency = TEST_CURRENCY): CreateQuoteResponse {
  return {
    contractVersion: "commerce.v0",
    quote: {
      currency, taxIncluded: true,
      lines: [{
        sku: "opaque:item-alpha.v1", productSlug: "item-alpha", quantity: 1,
        unitPriceGross: { amountMinor: 1490, currency },
        lineSubtotalGross: { amountMinor: 1490, currency },
        tax: {
          included: true, country: "ZZ", category: "standard", vatRateBps: 2300,
          legalBasis: "Example VAT rule",
          netAmount: { amountMinor: 1211, currency },
          vatAmount: { amountMinor: 279, currency },
          grossAmount: { amountMinor: 1490, currency },
        },
      }],
      discounts: [], pricingComponents: [],
      subtotalGross: { amountMinor: 1490, currency },
      discountTotalGross: { amountMinor: 0, currency },
      totalGross: { amountMinor: 1490, currency },
      netTotal: { amountMinor: 1211, currency },
      taxTotal: { amountMinor: 279, currency },
    },
  };
}

it("pins the selected offer-review codec bytes and the two token hash dialects", () => {
  const currency = "XTS";
  const sample = "2026-06-05T10:00:00.000Z";
  const validFrom = "2026-06-01T00:00:00.000Z";
  const gross = (amountMinor: number) => ({ amountMinor, currency });
  const lines = [1, 2].map((i, index) => {
    const skuId = id(20 + i);
    const baseLine = quoteResponse(currency).quote.lines[0]!;
    const { netMinor, vatMinor } = splitIncludedVat(1340, 2300);
    const pricingComponents = buildLineBreakdown({ variant_id: skuId, line_qty: 1, base_unit_price_minor: 1490,
      resolved_unit_price_minor: 1340, matched_tier_min_qty: 1, mode_at_line: "subscription", mode_resolved_via_fallback: false })
      .map(component => mapPricingComponent(component, "line"));
    return { ...baseLine, sku: `ARTICLE-${index + 1}`, unitPriceGross: gross(1340), lineSubtotalGross: gross(1340), pricingComponents,
      tax: { ...baseLine.tax, netAmount: gross(netMinor), vatAmount: gross(vatMinor), grossAmount: gross(1340) },
      catalogFacts: catalogFactsForQuoteLine(true, { ...strictItem(), skuId, skuCode: `ARTICLE-${index + 1}` },
        { priceEntryId: id(40 + i), unitPriceMinor: 1340 }, { priceEntryId: id(30 + i), unitPriceMinor: 1490 },
        "subscription", sample, currency, 1340, 1340, 1490)! };
  });
  const shippingTerms = { version: "shipping-threshold.v1" as const, currency, flatMinor: 150, freeThresholdMinor: 2700 };
  const acquisitionTerms = { schemaVersion: "subscription-acquisition.v1" as const, revision: "acquisition:1", initialDiscountBps: 2000,
    delivery2DiscountBps: 3000, effectiveFrom: validFrom, effectiveTo: null, sourcePromotionId: "promotion:regular" };
  const ship = splitIncludedVat(150, 2300), discount = splitIncludedVat(296, 2300);
  const quote: CreateQuoteResponse["quote"] = {
    ...quoteResponse(currency).quote,
    lines, subtotalGross: gross(2680), shippingGross: gross(150),
    pricingComponents: lines.flatMap(line => line.pricingComponents),
    discounts: [{ promotionId: "promotion:regular", label: "Initial subscription", reasonCode: "promotion_target_percentage",
      appliesTo: "order_total", amountOffMinor: 296 }],
    discountTotalGross: gross(296), shippingDiscountGross: gross(0), totalGross: gross(2534),
    netTotal: gross(ship.netMinor - discount.netMinor + lines[0]!.tax.netAmount.amountMinor * 2),
    taxTotal: gross(ship.vatMinor - discount.vatMinor + lines[0]!.tax.vatAmount.amountMinor * 2),
  };
  const requestBinding = {
    principalRef: id(80), clientId: id(81), ownerNamespace: "fixture:store", purpose: "offer-review",
    offerSelector: "configured:regular", acquisitionCapability: "subscription-acquisition.v1" as const,
    mode: "subscription" as const, cadenceDays: 28,
    lines: lines.map(({ sku, quantity }) => ({ sku, quantity })), promoCodes: [],
    checkout: { configuration: "regular", country: "ZZ", termsRevision: "terms:1", firstName: "Sample", lastName: "Buyer",
      phone: "000000", line1: "Example 1", line2: null, city: "Example", postalCode: "000",
      email: "fixture@example.invalid", purchaser: id(81) },
  };
  const ownerQuoteDigest = "ec543690384383929f46a288a7d7550f83802c40752a80c9430311aac18106dd";
  const current = "0123456789abcdef0123456789abcdef";
  const keyring = { current };
  const iat = 1_780_653_600_000, exp = iat + codec.maxTtlMs;
  const value = { v: 1, kid: codec.keyId(current), iat, exp, engine: "promotion-engine.v2",
    requestBinding: codec.requestBinding(requestBinding, current), codeBinding: codec.codeBinding([], current),
    quoteBinding: codec.quoteBinding(quote, current, acquisitionTerms, shippingTerms),
    sectionBindings: codec.sectionBindings(quote, current, acquisitionTerms, shippingTerms),
    totalMinor: 2534, currency: "XTS", ownerQuoteDigest };
  const encode = (body: Buffer, offerReview = true) => {
    const segment = body.toString("base64url");
    return `${segment}.${codec.sign(segment, current, offerReview)}`;
  };
  const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  const vectors = [value, { ...value, sectionBindings: undefined }, { ...value, ownerQuoteDigest: undefined },
    { ...value, iat: 8_639_999_000_000_000, exp: 8_639_999_000_000_000 + codec.maxTtlMs, totalMinor: 2_000_000_000 }];
  expect(vectors.map(payload => {
    const json = JSON.stringify(payload);
    const token = encode(Buffer.from(json)), [body, signature] = token.split(".");
    return { json, bodyLength: body!.length, signature, token, rawHash: sha(token), legacyHash: sha(canonical(token)) };
  })).toMatchInlineSnapshot(`
    [
      {
        "bodyLength": 1170,
        "json": "{"v":1,"kid":"3eb1bd439947eb76","iat":1780653600000,"exp":1780912800000,"engine":"promotion-engine.v2","requestBinding":"d14731e38d0ea655d795e316e8105c806bb7f032508e25dfaeb74d3cebc1f283","codeBinding":"ad12fdb13ff0ab86ff6c711867d7134adcf79d33f834a741be12988ff846b7e2","quoteBinding":"a4228ce776bff1be32f6506de42d4837401230722854c525937ab3219fb6689b","sectionBindings":{"lines":"f243031be94b6ef82fc633e7d79a851c01a026bed82626e51601731704cf1253","discounts":"290e00be947f20320ab22d467893839f76a195721abfb52d1027673cef177312","shipping":"709cde6a9399483a7d933762f0f35c1d1b7fbbb9f4cbb3906824e6e4ceaab5f6","totals":"70dc09ef890359fc72ce417cb3273ef84e2aad25018d31e7b69e1d403bd0b6a3","currency":"6260c00643528784db79a5c736503b46c303d5e73d74bc84edbf527b24f83b83"},"totalMinor":2534,"currency":"XTS","ownerQuoteDigest":"ec543690384383929f46a288a7d7550f83802c40752a80c9430311aac18106dd"}",
        "legacyHash": "655548443d72158b2eec15ef60b45e6d87ce80129aef6939ff73bfe34a2b7ec4",
        "rawHash": "d753faa72e558b390f5868682c3f7d61a2c3dba78417cb24e51dbb167bbdfc59",
        "signature": "yBOgRbyknQ1lCjz3bcfYEKsswlUFEhnNYgyaCLOtlMQ",
        "token": "eyJ2IjoxLCJraWQiOiIzZWIxYmQ0Mzk5NDdlYjc2IiwiaWF0IjoxNzgwNjUzNjAwMDAwLCJleHAiOjE3ODA5MTI4MDAwMDAsImVuZ2luZSI6InByb21vdGlvbi1lbmdpbmUudjIiLCJyZXF1ZXN0QmluZGluZyI6ImQxNDczMWUzOGQwZWE2NTVkNzk1ZTMxNmU4MTA1YzgwNmJiN2YwMzI1MDhlMjVkZmFlYjc0ZDNjZWJjMWYyODMiLCJjb2RlQmluZGluZyI6ImFkMTJmZGIxM2ZmMGFiODZmZjZjNzExODY3ZDcxMzRhZGNmNzlkMzNmODM0YTc0MWJlMTI5ODhmZjg0NmI3ZTIiLCJxdW90ZUJpbmRpbmciOiJhNDIyOGNlNzc2YmZmMWJlMzJmNjUwNmRlNDJkNDgzNzQwMTIzMDcyMjg1NGM1MjU5MzdhYjMyMTlmYjY2ODliIiwic2VjdGlvbkJpbmRpbmdzIjp7ImxpbmVzIjoiZjI0MzAzMWJlOTRiNmVmODJmYzYzM2U3ZDc5YTg1MWMwMWEwMjZiZWQ4MjYyNmU1MTYwMTczMTcwNGNmMTI1MyIsImRpc2NvdW50cyI6IjI5MGUwMGJlOTQ3ZjIwMzIwYWIyMmQ0Njc4OTM4MzlmNzZhMTk1NzIxYWJmYjUyZDEwMjc2NzNjZWYxNzczMTIiLCJzaGlwcGluZyI6IjcwOWNkZTZhOTM5OTQ4M2E3ZDkzMzc2MmYwZjM1YzFkMWI3ZmJiYjlmNGNiYjM5MDY4MjRlNmU0Y2VhYWI1ZjYiLCJ0b3RhbHMiOiI3MGRjMDllZjg5MDM1OWZjNzJjZTQxN2NiMzI3M2VmODRlMmFhZDI1MDE4ZDMxZTdiNjllMWQ0MDNiZDBiNmEzIiwiY3VycmVuY3kiOiI2MjYwYzAwNjQzNTI4Nzg0ZGI3OWE1YzczNjUwM2I0NmMzMDNkNWU3M2Q3NGJjODRlZGJmNTI3YjI0ZjgzYjgzIn0sInRvdGFsTWlub3IiOjI1MzQsImN1cnJlbmN5IjoiWFRTIiwib3duZXJRdW90ZURpZ2VzdCI6ImVjNTQzNjkwMzg0MzgzOTI5ZjQ2YTI4OGE3ZDc1NTBmODM4MDJjNDA3NTJhODBjOTQzMDMxMWFhYzE4MTA2ZGQifQ.yBOgRbyknQ1lCjz3bcfYEKsswlUFEhnNYgyaCLOtlMQ",
      },
      {
        "bodyLength": 628,
        "json": "{"v":1,"kid":"3eb1bd439947eb76","iat":1780653600000,"exp":1780912800000,"engine":"promotion-engine.v2","requestBinding":"d14731e38d0ea655d795e316e8105c806bb7f032508e25dfaeb74d3cebc1f283","codeBinding":"ad12fdb13ff0ab86ff6c711867d7134adcf79d33f834a741be12988ff846b7e2","quoteBinding":"a4228ce776bff1be32f6506de42d4837401230722854c525937ab3219fb6689b","totalMinor":2534,"currency":"XTS","ownerQuoteDigest":"ec543690384383929f46a288a7d7550f83802c40752a80c9430311aac18106dd"}",
        "legacyHash": "3b0e409039b7f9001cb309d5cb8a1e963132cbffd062e78b3b858349dadba6be",
        "rawHash": "9faae2420fb5563e7321d95a90112cf440fabf01524aae8bac1efaeb0ea84622",
        "signature": "c-XKlv6EbX74w213L6S0gnPrFgQLkUZXVyVKYHhAs0w",
        "token": "eyJ2IjoxLCJraWQiOiIzZWIxYmQ0Mzk5NDdlYjc2IiwiaWF0IjoxNzgwNjUzNjAwMDAwLCJleHAiOjE3ODA5MTI4MDAwMDAsImVuZ2luZSI6InByb21vdGlvbi1lbmdpbmUudjIiLCJyZXF1ZXN0QmluZGluZyI6ImQxNDczMWUzOGQwZWE2NTVkNzk1ZTMxNmU4MTA1YzgwNmJiN2YwMzI1MDhlMjVkZmFlYjc0ZDNjZWJjMWYyODMiLCJjb2RlQmluZGluZyI6ImFkMTJmZGIxM2ZmMGFiODZmZjZjNzExODY3ZDcxMzRhZGNmNzlkMzNmODM0YTc0MWJlMTI5ODhmZjg0NmI3ZTIiLCJxdW90ZUJpbmRpbmciOiJhNDIyOGNlNzc2YmZmMWJlMzJmNjUwNmRlNDJkNDgzNzQwMTIzMDcyMjg1NGM1MjU5MzdhYjMyMTlmYjY2ODliIiwidG90YWxNaW5vciI6MjUzNCwiY3VycmVuY3kiOiJYVFMiLCJvd25lclF1b3RlRGlnZXN0IjoiZWM1NDM2OTAzODQzODM5MjlmNDZhMjg4YTdkNzU1MGY4MzgwMmM0MDc1MmE4MGM5NDMwMzExYWFjMTgxMDZkZCJ9.c-XKlv6EbX74w213L6S0gnPrFgQLkUZXVyVKYHhAs0w",
      },
      {
        "bodyLength": 1055,
        "json": "{"v":1,"kid":"3eb1bd439947eb76","iat":1780653600000,"exp":1780912800000,"engine":"promotion-engine.v2","requestBinding":"d14731e38d0ea655d795e316e8105c806bb7f032508e25dfaeb74d3cebc1f283","codeBinding":"ad12fdb13ff0ab86ff6c711867d7134adcf79d33f834a741be12988ff846b7e2","quoteBinding":"a4228ce776bff1be32f6506de42d4837401230722854c525937ab3219fb6689b","sectionBindings":{"lines":"f243031be94b6ef82fc633e7d79a851c01a026bed82626e51601731704cf1253","discounts":"290e00be947f20320ab22d467893839f76a195721abfb52d1027673cef177312","shipping":"709cde6a9399483a7d933762f0f35c1d1b7fbbb9f4cbb3906824e6e4ceaab5f6","totals":"70dc09ef890359fc72ce417cb3273ef84e2aad25018d31e7b69e1d403bd0b6a3","currency":"6260c00643528784db79a5c736503b46c303d5e73d74bc84edbf527b24f83b83"},"totalMinor":2534,"currency":"XTS"}",
        "legacyHash": "95d07c81859e3006ae8e77d90712c8273edee53f3ed6caf5f9995c023af0b9b2",
        "rawHash": "b9e904fe12dfe8c8171248835a31b6557478048276d2d23e17b55e4e9b37ef59",
        "signature": "03l0JVvzz8BDtMvIszJv7_82Xp2PonqREH3gUBTgiBA",
        "token": "eyJ2IjoxLCJraWQiOiIzZWIxYmQ0Mzk5NDdlYjc2IiwiaWF0IjoxNzgwNjUzNjAwMDAwLCJleHAiOjE3ODA5MTI4MDAwMDAsImVuZ2luZSI6InByb21vdGlvbi1lbmdpbmUudjIiLCJyZXF1ZXN0QmluZGluZyI6ImQxNDczMWUzOGQwZWE2NTVkNzk1ZTMxNmU4MTA1YzgwNmJiN2YwMzI1MDhlMjVkZmFlYjc0ZDNjZWJjMWYyODMiLCJjb2RlQmluZGluZyI6ImFkMTJmZGIxM2ZmMGFiODZmZjZjNzExODY3ZDcxMzRhZGNmNzlkMzNmODM0YTc0MWJlMTI5ODhmZjg0NmI3ZTIiLCJxdW90ZUJpbmRpbmciOiJhNDIyOGNlNzc2YmZmMWJlMzJmNjUwNmRlNDJkNDgzNzQwMTIzMDcyMjg1NGM1MjU5MzdhYjMyMTlmYjY2ODliIiwic2VjdGlvbkJpbmRpbmdzIjp7ImxpbmVzIjoiZjI0MzAzMWJlOTRiNmVmODJmYzYzM2U3ZDc5YTg1MWMwMWEwMjZiZWQ4MjYyNmU1MTYwMTczMTcwNGNmMTI1MyIsImRpc2NvdW50cyI6IjI5MGUwMGJlOTQ3ZjIwMzIwYWIyMmQ0Njc4OTM4MzlmNzZhMTk1NzIxYWJmYjUyZDEwMjc2NzNjZWYxNzczMTIiLCJzaGlwcGluZyI6IjcwOWNkZTZhOTM5OTQ4M2E3ZDkzMzc2MmYwZjM1YzFkMWI3ZmJiYjlmNGNiYjM5MDY4MjRlNmU0Y2VhYWI1ZjYiLCJ0b3RhbHMiOiI3MGRjMDllZjg5MDM1OWZjNzJjZTQxN2NiMzI3M2VmODRlMmFhZDI1MDE4ZDMxZTdiNjllMWQ0MDNiZDBiNmEzIiwiY3VycmVuY3kiOiI2MjYwYzAwNjQzNTI4Nzg0ZGI3OWE1YzczNjUwM2I0NmMzMDNkNWU3M2Q3NGJjODRlZGJmNTI3YjI0ZjgzYjgzIn0sInRvdGFsTWlub3IiOjI1MzQsImN1cnJlbmN5IjoiWFRTIn0.03l0JVvzz8BDtMvIszJv7_82Xp2PonqREH3gUBTgiBA",
      },
      {
        "bodyLength": 1186,
        "json": "{"v":1,"kid":"3eb1bd439947eb76","iat":8639999000000000,"exp":8639999259200000,"engine":"promotion-engine.v2","requestBinding":"d14731e38d0ea655d795e316e8105c806bb7f032508e25dfaeb74d3cebc1f283","codeBinding":"ad12fdb13ff0ab86ff6c711867d7134adcf79d33f834a741be12988ff846b7e2","quoteBinding":"a4228ce776bff1be32f6506de42d4837401230722854c525937ab3219fb6689b","sectionBindings":{"lines":"f243031be94b6ef82fc633e7d79a851c01a026bed82626e51601731704cf1253","discounts":"290e00be947f20320ab22d467893839f76a195721abfb52d1027673cef177312","shipping":"709cde6a9399483a7d933762f0f35c1d1b7fbbb9f4cbb3906824e6e4ceaab5f6","totals":"70dc09ef890359fc72ce417cb3273ef84e2aad25018d31e7b69e1d403bd0b6a3","currency":"6260c00643528784db79a5c736503b46c303d5e73d74bc84edbf527b24f83b83"},"totalMinor":2000000000,"currency":"XTS","ownerQuoteDigest":"ec543690384383929f46a288a7d7550f83802c40752a80c9430311aac18106dd"}",
        "legacyHash": "d3833fb50937b258c6d26aa2799c46edc8deb87138b4215b4690882dbc9f7d4d",
        "rawHash": "1bfcb85ab5f5643d60f2dbebe2aaa361c3d5fb11bb9e142706ed902ddde6f7a9",
        "signature": "cs-YtujAFt5ZB4bEoa9X5FgcsUyqxlgkXA3eUy-D9Hk",
        "token": "eyJ2IjoxLCJraWQiOiIzZWIxYmQ0Mzk5NDdlYjc2IiwiaWF0Ijo4NjM5OTk5MDAwMDAwMDAwLCJleHAiOjg2Mzk5OTkyNTkyMDAwMDAsImVuZ2luZSI6InByb21vdGlvbi1lbmdpbmUudjIiLCJyZXF1ZXN0QmluZGluZyI6ImQxNDczMWUzOGQwZWE2NTVkNzk1ZTMxNmU4MTA1YzgwNmJiN2YwMzI1MDhlMjVkZmFlYjc0ZDNjZWJjMWYyODMiLCJjb2RlQmluZGluZyI6ImFkMTJmZGIxM2ZmMGFiODZmZjZjNzExODY3ZDcxMzRhZGNmNzlkMzNmODM0YTc0MWJlMTI5ODhmZjg0NmI3ZTIiLCJxdW90ZUJpbmRpbmciOiJhNDIyOGNlNzc2YmZmMWJlMzJmNjUwNmRlNDJkNDgzNzQwMTIzMDcyMjg1NGM1MjU5MzdhYjMyMTlmYjY2ODliIiwic2VjdGlvbkJpbmRpbmdzIjp7ImxpbmVzIjoiZjI0MzAzMWJlOTRiNmVmODJmYzYzM2U3ZDc5YTg1MWMwMWEwMjZiZWQ4MjYyNmU1MTYwMTczMTcwNGNmMTI1MyIsImRpc2NvdW50cyI6IjI5MGUwMGJlOTQ3ZjIwMzIwYWIyMmQ0Njc4OTM4MzlmNzZhMTk1NzIxYWJmYjUyZDEwMjc2NzNjZWYxNzczMTIiLCJzaGlwcGluZyI6IjcwOWNkZTZhOTM5OTQ4M2E3ZDkzMzc2MmYwZjM1YzFkMWI3ZmJiYjlmNGNiYjM5MDY4MjRlNmU0Y2VhYWI1ZjYiLCJ0b3RhbHMiOiI3MGRjMDllZjg5MDM1OWZjNzJjZTQxN2NiMzI3M2VmODRlMmFhZDI1MDE4ZDMxZTdiNjllMWQ0MDNiZDBiNmEzIiwiY3VycmVuY3kiOiI2MjYwYzAwNjQzNTI4Nzg0ZGI3OWE1YzczNjUwM2I0NmMzMDNkNWU3M2Q3NGJjODRlZGJmNTI3YjI0ZjgzYjgzIn0sInRvdGFsTWlub3IiOjIwMDAwMDAwMDAsImN1cnJlbmN5IjoiWFRTIiwib3duZXJRdW90ZURpZ2VzdCI6ImVjNTQzNjkwMzg0MzgzOTI5ZjQ2YTI4OGE3ZDc1NTBmODM4MDJjNDA3NTJhODBjOTQzMDMxMWFhYzE4MTA2ZGQifQ.cs-YtujAFt5ZB4bEoa9X5FgcsUyqxlgkXA3eUy-D9Hk",
      },
    ]
  `);
  const token = encode(Buffer.from(JSON.stringify(value)));
  const authenticate = (token: string) => authenticateSelectedOfferReview(token, keyring, requestBinding);
  const review = authenticate(token)!;
  expect(review.tokenDigest).toBe(sha(token));
  expect(review.timing(new Date(exp - 1)).accepted).toBe(true);
  expect(review.timing(new Date(exp)).reason).toBe("expired");
  expect(review.timing(new Date(iat - 60_001)).reason).toBe("not_yet_valid");
  expect(review.timing(new Date(iat - 60_000)).accepted).toBe(true);
  expect(authenticate(encode(Buffer.from(JSON.stringify({ ...value, exp: exp + 1 }))))!.timing(new Date(iat)).reason).toBe("ttl_invalid");
  expect(authenticateSelectedOfferReview(token, { current: "different".repeat(4), previous: current }, requestBinding)).toBeDefined();
  expect(authenticateSelectedOfferReview(token, keyring, { ...requestBinding, offerSelector: "different" })).toBeUndefined();
  for (const invalid of [token + ".", token + "=", "=" + token, encode(Buffer.from([0xff])), encode(Buffer.from("{}null")),
    encode(Buffer.from(JSON.stringify(value)), false), "x".repeat(8193) + "." + "x".repeat(43)]) expect(authenticate(invalid)).toBeUndefined();
  const json = JSON.stringify(value), maxDecoded = 8192 * 3 / 4;
  expect(authenticate(encode(Buffer.from(json.padEnd(maxDecoded))))).toBeDefined();
  expect(authenticate(encode(Buffer.from(json.padEnd(maxDecoded + 1))))).toBeUndefined();
});
