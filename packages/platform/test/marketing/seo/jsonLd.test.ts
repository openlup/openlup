import { expect, it } from "vitest";
import { catalogInternalGtin } from "../../../src/catalog/index.js";
import { productLd, productWithOffersLd } from "../../../src/marketing/seo/jsonLd.js";

const origin = "https://example.invalid";
const product = { url: `${origin}/item`, name: "Example Item", inLanguage: "en", brandName: "Example Brand", images: [] };

it("internal_gtin_is_not_emitted_as_gtin13", () => {
  expect(productLd(origin, { ...product, gtin13: catalogInternalGtin(1) })).toEqual(productLd(origin, product));
});

it.each(["0200000000004", "2000000000008", "2900000000001"])("regional_rcn_is_not_emitted_as_gtin13 (%s)", (value) => {
  expect(productLd(origin, { ...product, gtin13: value })).toEqual(productLd(origin, product));
});

it("real_gtin_still_emitted", () => {
  expect(productLd(origin, { ...product, gtin13: "5901234123457" })).toEqual({
    ...productLd(origin, product), gtin13: "5901234123457",
  });
});

it("builds quoted one-time and subscription Schema.org offers without pricing imports", () => {
  const ld = productWithOffersLd(origin, product, [
    {
      mode: "one_time",
      price: "39.00",
      priceCurrency: "USD",
      availability: "InStock",
      url: `${origin}/cart?sku=item&mode=one_time`,
    },
    {
      mode: "subscription",
      price: "31.20",
      recurringPrice: "29.64",
      billingDurationDays: 28,
      priceCurrency: "USD",
      availability: "InStock",
      url: `${origin}/cart?sku=item&mode=subscription`,
      shippingDetailsId: `${origin}/#shipping`,
      returnPolicyId: `${origin}/#returns`,
    },
  ]);

  expect(ld.offers).toHaveLength(2);
  expect(ld.offers[0]).toMatchObject({
    "@type": "Offer",
    "@id": `${origin}/item#offer-one_time-0`,
    price: "39.00",
    priceCurrency: "USD",
    availability: "https://schema.org/InStock",
    url: `${origin}/cart?sku=item&mode=one_time`,
  });
  expect(ld.offers[1]).toMatchObject({
    "@type": "Offer",
    "@id": `${origin}/item#offer-subscription-1`,
    price: "31.20",
    priceCurrency: "USD",
    availability: "https://schema.org/InStock",
    shippingDetails: { "@id": `${origin}/#shipping` },
    hasMerchantReturnPolicy: { "@id": `${origin}/#returns` },
    priceSpecification: [
      { "@type": "UnitPriceSpecification", price: "31.20", priceCurrency: "USD" },
      { "@type": "UnitPriceSpecification", price: "29.64", priceCurrency: "USD", billingDuration: 28 },
    ],
  });
});

it("refuses malformed offer inputs", () => {
  expect(() => productWithOffersLd(origin, product, [])).toThrow();
  expect(() => productWithOffersLd(origin, product, [{
    mode: "one_time", price: "bad", priceCurrency: "USD", availability: "InStock", url: `${origin}/cart`,
  }])).toThrow(/price/u);
  expect(() => productWithOffersLd(origin, product, [{
    mode: "subscription", price: "29.00", priceCurrency: "usd", availability: "InStock", url: `${origin}/cart`,
  }])).toThrow(/priceCurrency/u);
});
