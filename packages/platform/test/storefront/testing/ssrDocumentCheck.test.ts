import { describe, expect, it } from "vitest";
import { jsonLdGraph, productWithOffersLd, serializeJsonLd } from "../../../src/marketing/index.js";
import { checkStorefrontProductDocument } from "../../../src/storefront/testing/index.js";

const origin = "https://shop.example";
const productUrl = `${origin}/products/sample-item`;

function buildValidHtml(overrides?: {
  includeInlineScript?: boolean;
  canonical?: string;
  includeAnchors?: boolean;
  nestedSvgAnchor?: boolean;
  renderedPayable?: string;
  includeOffers?: boolean;
  offerPrice?: string;
  recurringPrice?: string;
}) {
  const ld = overrides?.includeOffers === false
    ? jsonLdGraph({ "@type": "WebPage", url: productUrl })
    : jsonLdGraph(productWithOffersLd(
        origin,
        { url: productUrl, name: "Sample Item", inLanguage: "en", brandName: "Aster Goods", images: [] },
        [
          {
            mode: "one_time",
            price: overrides?.offerPrice ?? "39.00",
            priceCurrency: "USD",
            availability: "InStock",
            url: `${origin}/cart?item=sample-item&mode=one_time`,
          },
          {
            mode: "subscription",
            price: "31.20",
            recurringPrice: overrides?.recurringPrice ?? "29.64",
            billingDurationDays: 28,
            priceCurrency: "USD",
            availability: "InStock",
            url: `${origin}/cart?item=sample-item&mode=subscription`,
          },
        ],
      ));

  const payableInner = `${overrides?.nestedSvgAnchor ? "<svg aria-hidden=\"true\"></svg>" : ""}USD ${overrides?.renderedPayable ?? "39.00"}`;

  return [
    "<!doctype html><html lang=\"en\"><head>",
    "<title>Aster Goods — Sample Item</title>",
    overrides?.canonical === "" ? "" : `<link rel="canonical" href="${overrides?.canonical ?? productUrl}" />`,
    `<script type="application/ld+json">${serializeJsonLd(ld)}</script>`,
    `<script type="application/json" data-openlup-ssr>${serializeJsonLd({ slug: "sample-item" })}</script>`,
    overrides?.includeInlineScript ? `<script>window.__inline = true;</script>` : "",
    `<script type="module" src="/assets/main.js"></script>`,
    "</head><body><main>",
    "<h1>Sample Item</h1>",
    overrides?.includeAnchors === false ? "" : [
      `<span data-openlup-value="payable_total">${payableInner}</span>`,
      `<span data-openlup-value="first_order_total">USD 31.20</span>`,
      `<span data-openlup-value="recurring_total">USD 29.64</span>`,
      `<span data-openlup-value="cadence">28 days</span>`,
    ].join(""),
    "</main></body></html>",
  ].join("");
}

describe("checkStorefrontProductDocument", () => {
  it("passes on server-rendered HTML matching quoted one-time and subscription Offers including nested icon markup", () => {
    const result = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ nestedSvgAnchor: true }),
      canonicalUrl: productUrl,
      requiredValueAnchors: ["payable_total", "first_order_total", "recurring_total", "cadence"],
      expectedOffers: [
        { price: "39.00", priceCurrency: "USD", availability: "InStock", url: `${origin}/cart?item=sample-item&mode=one_time` },
        { price: "31.20", recurringPrice: "29.64", billingDurationDays: 28, priceCurrency: "USD", availability: "InStock" },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.extractedOffersCount).toBe(2);
  });

  it("rejects empty SPA shells with a head title, missing JSON-LD Offers, rendered anchor drift, and inline executable scripts", () => {
    const emptySpaShell = checkStorefrontProductDocument({
      status: 200,
      html: `<!doctype html><html><head><title>Store</title><link rel="canonical" href="${productUrl}" /></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      canonicalUrl: productUrl,
      allowZeroOffers: true,
    });
    expect(emptySpaShell.ok).toBe(false);
    expect(emptySpaShell.findings.map((f) => f.code)).toContain("ssr_body_empty");

    const omittedExpectedNoOffer = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ includeOffers: false }),
      canonicalUrl: productUrl,
    });
    expect(omittedExpectedNoOffer.ok).toBe(false);
    expect(omittedExpectedNoOffer.findings.map((f) => f.code)).toContain("ssr_offer_missing");

    const anchorDrift = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ renderedPayable: "49.00" }),
      canonicalUrl: productUrl,
      expectedOffers: [{ price: "39.00", priceCurrency: "USD" }],
    });
    expect(anchorDrift.ok).toBe(false);
    expect(anchorDrift.findings.map((f) => f.code)).toContain("ssr_anchor_offer_mismatch");

    const priceDrift = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ offerPrice: "41.00" }),
      expectedOffers: [{ price: "39.00", priceCurrency: "USD" }],
    });
    expect(priceDrift.ok).toBe(false);
    expect(priceDrift.findings.map((f) => f.code)).toContain("ssr_offer_mismatch");

    const recurringDrift = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ recurringPrice: "35.00" }),
      expectedOffers: [{ price: "31.20", recurringPrice: "29.64", billingDurationDays: 28, priceCurrency: "USD" }],
    });
    expect(recurringDrift.ok).toBe(false);
    expect(recurringDrift.findings.map((f) => f.code)).toContain("ssr_offer_mismatch");

    const missingAnchors = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ includeAnchors: false }),
      requiredValueAnchors: ["payable_total"],
    });
    expect(missingAnchors.ok).toBe(false);
    expect(missingAnchors.findings.map((f) => f.code)).toContain("ssr_value_anchor_missing");

    const missingCanonical = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ canonical: "" }),
      canonicalUrl: productUrl,
    });
    expect(missingCanonical.ok).toBe(false);
    expect(missingCanonical.findings.map((f) => f.code)).toContain("ssr_canonical_missing");

    const inlineJs = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ includeInlineScript: true }),
    });
    expect(inlineJs.ok).toBe(false);
    expect(inlineJs.findings.map((f) => f.code)).toContain("ssr_inline_executable_script");
  });
});
