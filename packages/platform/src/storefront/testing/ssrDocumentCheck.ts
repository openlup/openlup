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

function unescapeInlineJson(raw: string): string {
  return raw.trim();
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

/**
 * Verify that an initial server-rendered storefront HTML response works without client JS,
 * forbids inline executable `<script>` tags, emits a canonical `<link>`, renders required
 * `data-openlup-value` anchors in initial HTML, and publishes `Offer` JSON-LD matching quoted values.
 *
 * @experimental
 */
export function checkStorefrontProductDocument(input: StorefrontDocumentInput): StorefrontDocumentCheckResult {
  const findings: StorefrontDocumentFinding[] = [];
  if (input.status !== 200) {
    findings.push({ code: "ssr_status_unexpected", message: `Expected HTTP 200 for rendered storefront document, got ${input.status}.` });
  }

  const strippedVisible = input.html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "")
    .replace(/<[^>]+>/gu, "")
    .trim();
  if (strippedVisible.length === 0) {
    findings.push({ code: "ssr_body_empty", message: "Server-rendered HTML contains no visible text outside script/style tags." });
  }

  const jsonLdNodes: JsonRecord[] = [];
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/giu;
  for (const match of input.html.matchAll(scriptPattern)) {
    const attrs = match[1] ?? "";
    const body = unescapeInlineJson(match[2] ?? "");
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

  if (input.requiredValueAnchors && input.requiredValueAnchors.length > 0) {
    const presentAnchors = new Set<string>();
    const anchorPattern = /data-openlup-value\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\//giu;
    for (const m of input.html.matchAll(anchorPattern)) {
      const name = (m[1] ?? m[2] ?? "").trim();
      const textContent = (m[3] ?? "").replace(/<[^>]+>/gu, "").trim();
      if (name && textContent.length > 0) presentAnchors.add(name);
    }
    for (const anchor of input.requiredValueAnchors) {
      if (!presentAnchors.has(anchor)) {
        findings.push({
          code: "ssr_value_anchor_missing",
          message: `Required data-openlup-value="${anchor}" anchor is missing or empty in server-rendered HTML.`,
        });
      }
    }
  }

  const extractedOffers = collectOffers(jsonLdNodes);
  for (const [index, expected] of (input.expectedOffers ?? []).entries()) {
    if (!extractedOffers.some((offer) => offerMatchesExpected(offer, expected))) {
      findings.push({
        code: extractedOffers.length === 0 ? "ssr_offer_missing" : "ssr_offer_mismatch",
        message: `Expected Offer[${index}] (${expected.priceCurrency} ${expected.price}${expected.recurringPrice ? `, recurring ${expected.recurringPrice}` : ""}) did not match extracted JSON-LD offers.`,
      });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    extractedOffersCount: extractedOffers.length,
  };
}
