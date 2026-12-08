/**
 * Expected Offer values checked against parsed `<script type="application/ld+json">` nodes
 * from an initial server-rendered HTML document (no client scripts executed).
 *
 * @experimental
 */
export interface StorefrontExpectedOffer {
  readonly mode?: "one_time" | "subscription";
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
const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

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

function scanTag(
  html: string,
  start: number,
): { readonly attrs: Map<string, string>; readonly end: number; readonly unclosed: boolean } {
  const attrs = new Map<string, string>();
  let i = start;
  const len = html.length;
  while (i < len) {
    while (i < len && /[\s/]/u.test(html[i]!)) i++;
    if (i >= len) return { attrs, end: -1, unclosed: true };
    if (html[i] === ">") return { attrs, end: i, unclosed: false };

    const nameStart = i;
    while (i < len && !/[\s=/>]/u.test(html[i]!)) i++;
    const name = html.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/u.test(html[i]!)) i++;

    let value = "";
    if (i < len && html[i] === "=") {
      i++;
      while (i < len && /\s/u.test(html[i]!)) i++;
      if (i < len && (html[i] === "\"" || html[i] === "'")) {
        const quote = html[i]!;
        i++;
        const valStart = i;
        while (i < len && html[i] !== quote) i++;
        if (i >= len) return { attrs, end: -1, unclosed: true };
        value = html.slice(valStart, i);
        i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/u.test(html[i]!)) i++;
        value = html.slice(valStart, i);
      }
    }
    if (name && !attrs.has(name)) attrs.set(name, value);
  }
  return { attrs, end: -1, unclosed: true };
}

interface ScannedDocument {
  readonly hasBodyTag: boolean;
  readonly hasUnclosedTag: boolean;
  readonly bodyVisibleText: string;
  readonly scripts: readonly { attrs: Map<string, string>; body: string }[];
  readonly canonicalHrefs: readonly string[];
  readonly valueAnchors: ReadonlyMap<string, readonly string[]>;
}

function scanHtmlDocument(html: string): ScannedDocument {
  const scripts: { attrs: Map<string, string>; body: string }[] = [];
  const canonicalHrefs: string[] = [];
  const valueAnchors = new Map<string, string[]>();
  const bodyChunks: string[] = [];
  const nonHeadFallbackChunks: string[] = [];
  const activeAnchors: { tag: string; name: string; depth: number; chunks: string[] }[] = [];

  let hasBodyTag = false;
  let hasUnclosedTag = false;
  let headDepth = 0;
  let bodyDepth = 0;
  let i = 0;

  while (i < html.length) {
    if (html.startsWith("<!--", i)) {
      if (html.startsWith("<!-->", i)) {
        i += 5;
        continue;
      }
      if (html.startsWith("<!--->", i)) {
        i += 6;
        continue;
      }
      const endComment = html.indexOf("-->", i + 4);
      i = endComment === -1 ? html.length : endComment + 3;
      continue;
    }
    if (html[i] === "<") {
      if (html.startsWith("</", i)) {
        const closeEnd = html.indexOf(">", i + 2);
        if (closeEnd === -1) {
          hasUnclosedTag = true;
          break;
        }
        const closeTag = html.slice(i + 2, closeEnd).trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
        if (closeTag === "head" && headDepth > 0) headDepth--;
        if (closeTag === "body" && bodyDepth > 0) bodyDepth--;
        for (let k = activeAnchors.length - 1; k >= 0; k--) {
          if (activeAnchors[k]!.tag === closeTag) {
            activeAnchors[k]!.depth--;
            if (activeAnchors[k]!.depth === 0) {
              const [closed] = activeAnchors.splice(k, 1);
              const text = closed!.chunks.join(" ").replace(/\s+/gu, " ").trim();
              if (text) {
                const list = valueAnchors.get(closed!.name) ?? [];
                list.push(text);
                valueAnchors.set(closed!.name, list);
              }
            }
          }
        }
        i = closeEnd + 1;
        continue;
      }

      if (html.startsWith("<!", i) || html.startsWith("<?", i)) {
        const declEnd = html.indexOf(">", i + 2);
        if (declEnd === -1) {
          hasUnclosedTag = true;
          break;
        }
        i = declEnd + 1;
        continue;
      }

      const nameMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/u.exec(html.slice(i, i + 80));
      if (nameMatch) {
        const tag = nameMatch[1]!.toLowerCase();
        const parsedTag = scanTag(html, i + 1 + nameMatch[1]!.length);
        if (parsedTag.unclosed) {
          hasUnclosedTag = true;
          break;
        }
        const attrs = parsedTag.attrs;
        i = parsedTag.end + 1;

        if (tag === "script" || tag === "style") {
          const closePattern = new RegExp(`</${tag}(?=[\\s>])[^>]*>`, "giu");
          closePattern.lastIndex = i;
          const closeMatch = closePattern.exec(html);
          const bodyEnd = closeMatch ? closeMatch.index : html.length;
          const rawContent = html.slice(i, bodyEnd);
          if (tag === "script") scripts.push({ attrs, body: rawContent.trim() });
          i = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
          continue;
        }

        if (tag === "head") {
          headDepth++;
          continue;
        }
        if (tag === "body") {
          hasBodyTag = true;
          bodyDepth++;
          continue;
        }
        if (tag === "link") {
          const relTokens = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/u);
          if (relTokens.includes("canonical")) {
            canonicalHrefs.push((attrs.get("href") ?? "").trim());
          }
        }

        const anchorName = (attrs.get("data-openlup-value") ?? "").trim();
        if (VOID_TAGS.has(tag)) {
          if (anchorName) {
            const val = (attrs.get("value") ?? "").trim();
            if (val) {
              const list = valueAnchors.get(anchorName) ?? [];
              list.push(val);
              valueAnchors.set(anchorName, list);
            }
          }
        } else {
          for (const anchor of activeAnchors) {
            if (anchor.tag === tag) anchor.depth++;
          }
          if (anchorName) {
            activeAnchors.push({ tag, name: anchorName, depth: 1, chunks: [] });
          }
        }
        continue;
      }
    }

    const nextTag = html.indexOf("<", i + 1);
    const textChunk = html.slice(i, nextTag === -1 ? html.length : nextTag);
    if (bodyDepth > 0) bodyChunks.push(textChunk);
    if (headDepth === 0) nonHeadFallbackChunks.push(textChunk);
    for (const anchor of activeAnchors) anchor.chunks.push(textChunk);
    i = nextTag === -1 ? html.length : nextTag;
  }

  return {
    hasBodyTag,
    hasUnclosedTag,
    bodyVisibleText: (hasBodyTag ? bodyChunks : nonHeadFallbackChunks).join("").replace(/\s+/gu, " ").trim(),
    scripts,
    canonicalHrefs,
    valueAnchors,
  };
}

function textMatchesSingleAmount(rendered: string, candidateAmounts: readonly string[]): boolean {
  const tokens = rendered.match(/\d+(?:[.,]\d{1,4})?/gu) ?? [];
  if (tokens.length !== 1) return false;
  const normalizedToken = tokens[0]!.replace(/,/u, ".");
  const numericToken = Number(normalizedToken);
  return candidateAmounts.some((amount) => {
    const numericTarget = Number(amount);
    return normalizedToken === amount || (Number.isFinite(numericTarget) && numericToken === numericTarget);
  });
}

/**
 * Verify that an initial server-rendered storefront HTML response works without client JS,
 * renders non-empty `<body>` content, forbids inline executable `<script>` tags, emits a
 * consistent canonical `<link>`, renders required `data-openlup-value` anchors in initial HTML,
 * and publishes `Offer` JSON-LD matching quoted values.
 *
 * @experimental
 */
export function checkStorefrontProductDocument(input: StorefrontDocumentInput): StorefrontDocumentCheckResult {
  const findings: StorefrontDocumentFinding[] = [];
  if (input.status !== 200) {
    findings.push({ code: "ssr_status_unexpected", message: `Expected HTTP 200 for rendered storefront document, got ${input.status}.` });
  }

  const doc = scanHtmlDocument(input.html);
  if (doc.hasUnclosedTag) {
    findings.push({ code: "ssr_malformed_html", message: "Unclosed HTML tag or quoted attribute detected in server-rendered document." });
  }
  if (doc.bodyVisibleText.length === 0) {
    findings.push({ code: "ssr_body_empty", message: "Server-rendered body contains no visible content outside script/style tags." });
  }

  const jsonLdNodes: JsonRecord[] = [];
  for (const script of doc.scripts) {
    const hasSrc = script.attrs.has("src");
    const scriptType = (script.attrs.get("type") ?? "").toLowerCase();
    if (!hasSrc && !NON_EXECUTABLE_SCRIPT_TYPES.has(scriptType)) {
      findings.push({
        code: "ssr_inline_executable_script",
        message: `Inline <script> without src must use type="application/ld+json" or "application/json" (found type "${scriptType || "default"}").`,
      });
    }
    if (scriptType === "application/ld+json") {
      try {
        collectNodes(JSON.parse(script.body), jsonLdNodes);
      } catch (error) {
        findings.push({
          code: "ssr_jsonld_invalid",
          message: `Invalid JSON-LD script payload: ${error instanceof Error ? error.message : String(error)}.`,
        });
      }
    }
  }

  const nonEmptyCanonicals = [...new Set(doc.canonicalHrefs.filter((href) => href.length > 0))];
  if (nonEmptyCanonicals.length === 0) {
    findings.push({ code: "ssr_canonical_missing", message: "Missing <link rel=\"canonical\" href=\"...\"> in server-rendered document." });
  } else if (nonEmptyCanonicals.length > 1) {
    findings.push({
      code: "ssr_canonical_mismatch",
      message: `Found conflicting canonical href values: ${nonEmptyCanonicals.join(", ")}.`,
    });
  } else if (input.canonicalUrl !== undefined && nonEmptyCanonicals[0] !== input.canonicalUrl) {
    findings.push({
      code: "ssr_canonical_mismatch",
      message: `Expected canonical href "${input.canonicalUrl}", got "${nonEmptyCanonicals[0]}".`,
    });
  }

  for (const anchor of input.requiredValueAnchors ?? []) {
    if (!doc.valueAnchors.has(anchor)) {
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
    const oneTimeOffers = expectedOffers.filter((o) => o.mode === "one_time");
    const subOffers = expectedOffers.filter((o) => o.mode === "subscription" || o.recurringPrice !== undefined);
    const payableTargets = (oneTimeOffers.length > 0 ? oneTimeOffers : expectedOffers).map((o) => o.price);
    const firstOrderTargets = (subOffers.length > 0 ? subOffers : expectedOffers).map((o) => o.price);

    const anchorChecks: readonly [string, readonly string[]][] = [
      ["payable_total", payableTargets],
      ["first_order_total", firstOrderTargets],
      ["recurring_total", subOffers.map((o) => o.recurringPrice).filter((v): v is string => v !== undefined)],
    ];
    for (const [anchorName, targets] of anchorChecks) {
      const texts = doc.valueAnchors.get(anchorName) ?? [];
      if (targets.length > 0 && texts.length > 0 && !texts.every((text) => textMatchesSingleAmount(text, targets))) {
        findings.push({
          code: "ssr_anchor_offer_mismatch",
          message: `All rendered data-openlup-value="${anchorName}" anchors must match quoted Offer amounts.`,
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
