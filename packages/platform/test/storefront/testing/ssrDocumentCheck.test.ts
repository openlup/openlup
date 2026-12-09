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
  renderedFirstOrder?: string;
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
      `<span data-openlup-value="first_order_total">USD ${overrides?.renderedFirstOrder ?? "31.20"}</span>`,
      `<span data-openlup-value="recurring_total">USD 29.64</span>`,
      `<span data-openlup-value="cadence">28 days</span>`,
    ].join(""),
    "</main></body></html>",
  ].join("");
}

describe("checkStorefrontProductDocument", () => {
  it("passes on server-rendered HTML matching quoted one-time and subscription Offers including nested icon and same-tag markup", () => {
    const html = buildValidHtml({ nestedSvgAnchor: true }).replace(
      "USD 39.00",
      "<span class=\"currency\">USD</span> 39.00",
    );
    const result = checkStorefrontProductDocument({
      status: 200,
      html,
      canonicalUrl: productUrl,
      requiredValueAnchors: ["payable_total", "first_order_total", "recurring_total", "cadence"],
      expectedOffers: [
        { mode: "one_time", price: "39.00", priceCurrency: "USD", availability: "InStock", url: `${origin}/cart?item=sample-item&mode=one_time` },
        { mode: "subscription", price: "31.20", recurringPrice: "29.64", billingDurationDays: 28, priceCurrency: "USD", availability: "InStock" },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.extractedOffersCount).toBe(2);
  });

  it("rejects nested same-tag multi-amount bait inside an anchor", () => {
    const html = buildValidHtml().replace("USD 39.00", "<span>39.00</span><span>99.00</span>");
    const result = checkStorefrontProductDocument({
      status: 200,
      html,
      canonicalUrl: productUrl,
      expectedOffers: [{ mode: "one_time", price: "39.00", priceCurrency: "USD" }],
    });
    expect(result.ok).toBe(false);
    expect(result.findings.map((f) => f.code)).toContain("ssr_anchor_offer_mismatch");
  });

  it("rejects empty SPA shells, commented-out decoys, and inline executable script bypasses", () => {
    const commentedDecoySpa = checkStorefrontProductDocument({
      status: 200,
      html: [
        "<!doctype html><html><head><title>Store</title>",
        `<!-- <link rel="canonical" href="${productUrl}" /> <span data-openlup-value="payable_total">USD 39.00</span> -->`,
        `<script type="application/json">{"b":"<body>Hello</body>"}</script>`,
        "</head><body><div id=\"root\"></div></body></html>",
      ].join(""),
      canonicalUrl: productUrl,
      requiredValueAnchors: ["payable_total"],
    });
    expect(commentedDecoySpa.ok).toBe(false);
    expect(commentedDecoySpa.findings.map((f) => f.code)).toEqual(expect.arrayContaining([
      "ssr_body_empty",
      "ssr_canonical_missing",
      "ssr_value_anchor_missing",
      "ssr_offer_missing",
    ]));

    for (const bypassScript of [
      `<script data-type="application/json">alert(1)</script>`,
      `<script data-src="x">alert(1)</script>`,
      `<script data-x="src=1">alert(1)</script>`,
      `<script>alert(1)</script >`,
      `<!-- <script src="x"> --><script>alert(1)</script>`,
      `<!--><script>alert(1)</script>`,
      `<!---><script>alert(1)</script>`,
      `<div data-trap=1"><script>alert(1)</script></div>`,
    ]) {
      const res = checkStorefrontProductDocument({
        status: 200,
        html: buildValidHtml().replace("</head>", `${bypassScript}</head>`),
        canonicalUrl: productUrl,
      });
      expect(res.ok, bypassScript).toBe(false);
      expect(res.findings.map((f) => f.code), bypassScript).toContain("ssr_inline_executable_script");
    }

    const unclosedQuote = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml().replace("</body>", `<div data-unclosed="abc><script>alert(1)</script></body>`),
      canonicalUrl: productUrl,
    });
    expect(unclosedQuote.ok).toBe(false);
    expect(unclosedQuote.findings.map((f) => f.code)).toContain("ssr_malformed_html");

    const badJsonLd = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml().replace("</head>", `<script type="application/ld+json">{bad</script></head>`),
      canonicalUrl: productUrl,
    });
    expect(badJsonLd.ok).toBe(false);
    expect(badJsonLd.findings.map((f) => f.code)).toContain("ssr_jsonld_invalid");
  });

  it("rejects Offer drift, anchor pooling/duplicate bypasses, canonical mismatches/duplicates, and missing anchors", () => {
    const duplicateMismatch = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml().replace("</main>", `<span data-openlup-value="payable_total">USD 99.00</span></main>`),
      canonicalUrl: productUrl,
      expectedOffers: [
        { mode: "one_time", price: "39.00", priceCurrency: "USD" },
        { mode: "subscription", price: "31.20", recurringPrice: "29.64", billingDurationDays: 28, priceCurrency: "USD" },
      ],
    });
    expect(duplicateMismatch.ok).toBe(false);
    expect(duplicateMismatch.findings.map((f) => f.code)).toContain("ssr_anchor_offer_mismatch");

    const swappedModeAnchor = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ renderedPayable: "31.20", renderedFirstOrder: "39.00" }),
      canonicalUrl: productUrl,
      expectedOffers: [
        { mode: "one_time", price: "39.00", priceCurrency: "USD" },
        { mode: "subscription", price: "31.20", recurringPrice: "29.64", billingDurationDays: 28, priceCurrency: "USD" },
      ],
    });
    expect(swappedModeAnchor.ok).toBe(false);
    expect(swappedModeAnchor.findings.map((f) => f.code)).toContain("ssr_anchor_offer_mismatch");

    const multiNumberBait = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml().replace("USD 39.00", "Save 39.00% — Now USD 99.00"),
      canonicalUrl: productUrl,
      expectedOffers: [{ mode: "one_time", price: "39.00", priceCurrency: "USD" }],
    });
    expect(multiNumberBait.ok).toBe(false);
    expect(multiNumberBait.findings.map((f) => f.code)).toContain("ssr_anchor_offer_mismatch");

    const canonicalMismatch = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ canonical: `${origin}/products/other` }),
      canonicalUrl: productUrl,
    });
    expect(canonicalMismatch.ok).toBe(false);
    expect(canonicalMismatch.findings.map((f) => f.code)).toContain("ssr_canonical_mismatch");

    const duplicateCanonical = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml().replace("</head>", `<link rel="canonical" href="${origin}/other" /></head>`),
      canonicalUrl: productUrl,
    });
    expect(duplicateCanonical.ok).toBe(false);
    expect(duplicateCanonical.findings.map((f) => f.code)).toContain("ssr_canonical_mismatch");

    const priceDrift = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ offerPrice: "41.00" }),
      expectedOffers: [{ price: "39.00", priceCurrency: "USD" }],
    });
    expect(priceDrift.ok).toBe(false);
    expect(priceDrift.findings.map((f) => f.code)).toContain("ssr_offer_mismatch");

    const missingAnchors = checkStorefrontProductDocument({
      status: 200,
      html: buildValidHtml({ includeAnchors: false }),
      requiredValueAnchors: ["payable_total"],
    });
    expect(missingAnchors.ok).toBe(false);
    expect(missingAnchors.findings.map((f) => f.code)).toContain("ssr_value_anchor_missing");
  });
});
