/**
 * Expected Offer values checked against parsed `<script type="application/ld+json">` nodes
 * from an initial server-rendered HTML document (no client scripts executed).
 *
 * @experimental
 */
export interface StorefrontExpectedOffer {
  readonly price: string;
  readonly priceCurrency: string;
  readonly availability?: "InStock" | "OutOfStock" | "PreOrder";
  readonly url?: string;
  readonly recurringPrice?: string;
  readonly billingDurationDays?: number;
}

/**
 * Input for checking a server-rendered storefront product or catalogue response
 * without executing client JavaScript.
 *
 * @experimental
 */
export interface StorefrontDocumentInput {
  readonly status: number;
  readonly html: string;
  readonly canonicalUrl?: string;
  readonly requiredValueAnchors?: readonly string[];
  readonly expectedOffers?: readonly StorefrontExpectedOffer[];
  readonly allowZeroOffers?: boolean;
}

/**
 * Single finding emitted by `checkStorefrontProductDocument`.
 *
 * @experimental
 */
export interface StorefrontDocumentFinding {
  readonly code: string;
  readonly message: string;
}

/**
 * Result of verifying a server-rendered product/listing document under zero-script rules.
 *
 * @experimental
 */
export interface StorefrontDocumentCheckResult {
  readonly ok: boolean;
  readonly findings: readonly StorefrontDocumentFinding[];
  readonly extractedOffersCount: number;
}

type JsonRecord = Record<string, unknown>;

const isJsonRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const NON_EXECUTABLE_SCRIPT_TYPES = new Set(["application/ld+json", "application/json"]);

function readAttribute(attrs: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(attrs);
  return match ? (match[1] ?? match[2] ?? "") : null;
}

function collectNodes(value: unknown, nodes: JsonRecord[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, nodes);
    return;
  }
  if (!isJsonRecord(value)) return;
  nodes.push(value);
  if (Array.isArray(value["@graph"])) collectNodes(value["@graph"], nodes);
}

function collectOffers(nodes: readonly JsonRecord[]): JsonRecord[] {
  const offers: JsonRecord[] = [];
  for (const node of nodes) {
    if (node["@type"] === "Offer") offers.push(node);
    const productOffers = node["offers"];
    if (Array.isArray(productOffers)) {
      for (const offer of productOffers) {
        if (isJsonRecord(offer) && offer["@type"] === "Offer") offers.push(offer);
      }
    } else if (isJsonRecord(productOffers) && productOffers["@type"] === "Offer") {
      offers.push(productOffers);
    }
  }
  return offers;
}

function offerMatchesExpected(offer: JsonRecord, expected: StorefrontExpectedOffer): boolean {
  if (String(offer["price"] ?? "") !== expected.price) return false;
  if (String(offer["priceCurrency"] ?? "") !== expected.priceCurrency) return false;
  if (expected.url !== undefined && String(offer["url"] ?? "") !== expected.url) return false;
  if (expected.availability !== undefined) {
    const actualAvail = String(offer["availability"] ?? "");
    if (actualAvail !== expected.availability && actualAvail !== `https://schema.org/${expected.availability}`) {
      return false;
    }
  }
  if (expected.recurringPrice !== undefined || expected.billingDurationDays !== undefined) {
    const specs = Array.isArray(offer["priceSpecification"]) ? offer["priceSpecification"].filter(isJsonRecord) : [];
    const recurringMatch = specs.some((spec) =>
      (expected.recurringPrice === undefined || String(spec["price"] ?? "") === expected.recurringPrice)
      && (expected.billingDurationDays === undefined || spec["billingDuration"] === expected.billingDurationDays),
    );
    if (!recurringMatch) return false;
  }
  return true;
}

function extractValueAnchors(html: string): Map<string, string[]> {
  const anchors = new Map<string, string[]>();
  const openTagPattern = /<([a-z][a-z0-9-]*)\b([^>]*\bdata-openlup-value\s*=\s*(?:"[^"]*"|'[^']*')[^>]*)>/giu;
  for (const match of html.matchAll(openTagPattern)) {
    const tag = (match[1] ?? "").toLowerCase();
    const attrs = match[2] ?? "";
    if (attrs.trimEnd().endsWith("/")) continue;
    const name = readAttribute(attrs, "data-openlup-value")?.trim() ?? "";
    if (!name) continue;

    const startIndex = (match.index ?? 0) + match[0].length;
    const tagBoundary = new RegExp(`<(/?)(${tag})\\b[^>]*>`, "giu");
    tagBoundary.lastIndex = startIndex;
    let depth = 1;
    let endIndex = -1;
    for (const inner of html.matchAll(tagBoundary)) {
      if ((inner[0] ?? "").trimEnd().endsWith("/>")) continue;
      depth += inner[1] === "/" ? -1 : 1;
      if (depth === 0) {
        endIndex = inner.index ?? -1;
        break;
      }
    }
    if (endIndex < startIndex) continue;

    const innerText = html
      .slice(startIndex, endIndex)
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "")
      .replace(/<!--[\s\S]*?-->/gu, "")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (innerText.length > 0) {
      const existing = anchors.get(name) ?? [];
      existing.push(innerText);
      anchors.set(name, existing);
    }
  }
  return anchors;
}

function textMatchesAmount(rendered: string, amount: string): boolean {
  const normalizedTarget = Number(amount);
  const tokens = rendered.match(/\d+(?:[.,]\d{1,4})?/gu) ?? [];
  return tokens.some((token) => {
    const normalized = token.replace(/,/u, ".");
    return normalized === amount || (Number.isFinite(normalizedTarget) && Number(normalized) === normalizedTarget);
  });
}

/**
 * Verify that an initial server-rendered storefront HTML response works without client JS,
 * renders non-empty `<body>` content, forbids inline executable `<script>` tags, emits a
 * canonical `<link>`, renders required `data-openlup-value` anchors in initial HTML, and
 * publishes `Offer` JSON-LD matching quoted values.
 *
 * @experimental
 */
export function checkStorefrontProductDocument(input: StorefrontDocumentInput): StorefrontDocumentCheckResult {
  const findings: StorefrontDocumentFinding[] = [];
  if (input.status !== 200) {
    findings.push({ code: "ssr_status_unexpected", message: `Expected HTTP 200 for rendered storefront document, got ${input.status}.` });
  }

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(input.html);
  const visibleSource = bodyMatch ? (bodyMatch[1] ?? "") : input.html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/giu, "");
  const strippedVisible = visibleSource
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<[^>]+>/gu, "")
    .trim();
  if (strippedVisible.length === 0) {
    findings.push({ code: "ssr_body_empty", message: "Server-rendered body contains no visible content outside script/style tags." });
  }

  const jsonLdNodes: JsonRecord[] = [];
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/giu;
  for (const match of input.html.matchAll(scriptPattern)) {
    const attrs = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    const hasSrc = /\bsrc\s*=/iu.test(attrs);
    const scriptType = (readAttribute(attrs, "type") ?? "").toLowerCase();
    if (!hasSrc && !NON_EXECUTABLE_SCRIPT_TYPES.has(scriptType)) {
      findings.push({
        code: "ssr_inline_executable_script",
        message: `Inline <script> without src must use type="application/ld+json" or "application/json" (found type "${scriptType || "default"}").`,
      });
    }
    if (scriptType === "application/ld+json") {
      try {
        collectNodes(JSON.parse(body), jsonLdNodes);
      } catch (error) {
        findings.push({
          code: "ssr_jsonld_invalid",
          message: `Invalid JSON-LD script payload: ${error instanceof Error ? error.message : String(error)}.`,
        });
      }
    }
  }

  const canonicalMatches = [...input.html.matchAll(/<link\b([^>]*)>/giu)]
    .map((m) => m[1] ?? "")
    .filter((attrs) => (readAttribute(attrs, "rel") ?? "").toLowerCase().split(/\s+/u).includes("canonical"));
  const canonicalHref = canonicalMatches.map((attrs) => readAttribute(attrs, "href")?.trim() ?? "").find((href) => href.length > 0) ?? null;
  if (!canonicalHref) {
    findings.push({ code: "ssr_canonical_missing", message: "Missing <link rel=\"canonical\" href=\"...\"> in server-rendered document." });
  } else if (input.canonicalUrl !== undefined && canonicalHref !== input.canonicalUrl) {
    findings.push({
      code: "ssr_canonical_mismatch",
      message: `Expected canonical href "${input.canonicalUrl}", got "${canonicalHref}".`,
    });
  }

  const presentAnchors = extractValueAnchors(input.html);
  for (const anchor of input.requiredValueAnchors ?? []) {
    if (!presentAnchors.has(anchor)) {
      findings.push({
        code: "ssr_value_anchor_missing",
        message: `Required data-openlup-value="${anchor}" anchor is missing or empty in server-rendered HTML.`,
      });
    }
  }

  const extractedOffers = collectOffers(jsonLdNodes);
  if (extractedOffers.length === 0 && input.allowZeroOffers !== true) {
    findings.push({
      code: "ssr_offer_missing",
      message: "Expected at least one Schema.org Offer node in server-rendered JSON-LD.",
    });
  }

  const expectedOffers = input.expectedOffers ?? [];
  for (const [index, expected] of expectedOffers.entries()) {
    if (!extractedOffers.some((offer) => offerMatchesExpected(offer, expected))) {
      findings.push({
        code: extractedOffers.length === 0 ? "ssr_offer_missing" : "ssr_offer_mismatch",
        message: `Expected Offer[${index}] (${expected.priceCurrency} ${expected.price}${expected.recurringPrice ? `, recurring ${expected.recurringPrice}` : ""}) did not match extracted JSON-LD offers.`,
      });
    }
  }

  if (expectedOffers.length > 0) {
    const initialAmounts = expectedOffers.map((offer) => offer.price);
    for (const anchorName of ["payable_total", "first_order_total"] as const) {
      const texts = presentAnchors.get(anchorName) ?? [];
      if (texts.length > 0 && !texts.some((text) => initialAmounts.some((amount) => textMatchesAmount(text, amount)))) {
        findings.push({
          code: "ssr_anchor_offer_mismatch",
          message: `Rendered data-openlup-value="${anchorName}" text did not match any expected Offer price.`,
        });
      }
    }
    const recurringAmounts = expectedOffers.map((offer) => offer.recurringPrice).filter((v): v is string => v !== undefined);
    if (recurringAmounts.length > 0) {
      const texts = presentAnchors.get("recurring_total") ?? [];
      if (texts.length > 0 && !texts.some((text) => recurringAmounts.some((amount) => textMatchesAmount(text, amount)))) {
        findings.push({
          code: "ssr_anchor_offer_mismatch",
          message: "Rendered data-openlup-value=\"recurring_total\" text did not match any expected subscription recurringPrice.",
        });
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    extractedOffersCount: extractedOffers.length,
  };
}
