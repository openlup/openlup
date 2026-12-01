import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { resolveThresholdShipping } from "@openlup/platform/shipping";
import { createPostgresCommerceQuoteCatalogReadPort, type PostgresCommerceQuoteCatalogReadOptions } from "@openlup/platform/catalog";
import { canonicalCatalogDraftJson as canonical } from "@openlup/platform/catalog/contracts";
import { createPostgresCommercePriceAuthorityReadPort } from "@openlup/platform/commerce/server/postgres";
import { postgresTimestampTzToRfc3339, type PgQueryExecutor } from "@openlup/platform/data";
import {
  createCommercePriceAuthorityPort,
  createDbBackedCommerceQuotePort,
  projectAcquisitionTerms,
  quoteDigest,
  toGrossMinor,
  type CommercePriceAuthorityReadPort,
  type CommerceQuoteCatalogItem,
  type CommerceTaxProfile,
  type PricingPolicySnapshot,
  type QuoteShippingPromotionInput,
  type QuoteShippingPromotionResult,
  type SubscriptionPricePolicyRevision,
} from "@openlup/platform/pricing";
import { expect } from "vitest";
import { documentRow, fixture, graph, hash, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";

export const governedCore = "public.catalog_admission_write_governed_draft(text,uuid,jsonb)";
export const runtimeSql = "SELECT public.catalog_admission_runtime_checkout($1::text,$2::text,$3::uuid,$4::jsonb) AS result";
export const ownerSql = "SELECT public.catalog_admission_write_governed_draft($1::text,$2::uuid,$3::jsonb) AS result";
export const productPromotion = "example:product";
export const shippingPromotion = "example:shipping";
const currency = "XTS";
const offer = { ref: "owner:regular", version: "example:subscription" };

type LineBinding =
  | { sourceOrdinal: number; skuCode: string; skuId: string; mode: "subscription"; quantity: number; role: "core" | "addon"; source: "legacy" }
  | { sourceOrdinal: number; skuCode: string; skuId: string; mode: "subscription"; quantity: number; role: "core" | "addon"; source: "fresh"; skuRevisionId: string };
type Phase =
  | { applicability: "absent" }
  | { applicability: "certified"; phaseDigest: string; lineBindings: LineBinding[]; basis: { templateRef: string; templateVersion: number; cadenceDays: number } };
type PromotionDecision = { ref: string; revision: string; validFrom: string; validTo: string | null; decision: "applied" | "eligible" | "ineligible" };
type SelectedOriginal = {
  actorRef: string; clientId: string; purpose: string; ownerNamespace: string; merchantRef: string; installationRef: string;
  lane: "starter-checkout"; key: string; configuration: string; offer: { ref: string; version: string };
  selection: { mode: "subscription"; cadenceDays: number; lines: [{ sku: string; quantity: number }, { sku: string; quantity: number }];
    acquisitionCapability: "subscription-acquisition.v1"; promoCodes: string[] };
  contact: { country: string; firstName: string; lastName: string; phone: string; line1: string; line2?: string;
    city: string; postalCode: string; email: string; purchaser: string };
  consent: { accepted: true; termsRevision: string };
};
type OwnerRequest = SelectedOriginal["selection"] & {
  principalRef: string; clientId: string; ownerNamespace: string; purpose: "offer-review"; promoCodes: []; offerSelector: string;
  checkout: Omit<SelectedOriginal["contact"], "line2"> & { line2: string | null; configuration: string; termsRevision: string };
};
type SelectedProfile = {
  identity: Pick<SelectedOriginal, "ownerNamespace" | "merchantRef" | "installationRef" | "configuration" | "offer">;
  offerSelector: string; country: string; currency: string; termsRevision: string;
  cadenceDays: readonly number[]; minimumUnits: number; maximumUnits: number;
  skuIds: readonly [string, string]; skuCodes: readonly [string, string];
  skuRevisionId: string; priceListId: string; sourceOrdinal: 1 | 2;
  authority?: {
    pricingPolicy: PricingPolicySnapshot;
    tax: CommerceTaxProfile; verifyDocument: PostgresCommerceQuoteCatalogReadOptions["verifyDocument"];
    priceRead(db: PgQueryExecutor): CommercePriceAuthorityReadPort;
    secondShipping(terms: NonNullable<QuoteShippingPromotionResult["shippingTerms"]>, productMinor: number): number;
    phase: Phase; destination: { ref: string; digest: string } | null;
    retention: { minimumPayableMinor: number; normalCadenceDays: number[]; graduationCadenceDays: number; basisTemplateVersion: number };
    evaluate(input: QuoteShippingPromotionInput<OwnerRequest>): Promise<{
      result: QuoteShippingPromotionResult & { acquisitionTerms: NonNullable<QuoteShippingPromotionResult["acquisitionTerms"]> };
      decisions: { promotions: PromotionDecision[]; eligibilityRef: string; claim: "eligible" | "ineligible";
        acquisitionPolicyRef: string; taxRef: string; shippingRef: string };
      secondProductMinor: number;
    }>;
  };
};

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const roles = ["actual", "base", "comparison", "offer"] as const;
const digestText = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const evidenceRef = (dialect: "price.v1" | "policy.v1", value: unknown) => `${dialect}:${digestText(canonical([dialect, value]))}`;
const applicable = (from: string, to: string | null, at: string) => Date.parse(from) <= Date.parse(at) && (to === null || Date.parse(at) < Date.parse(to));

function selectedInstant(raw: string): string {
  const source = postgresTimestampTzToRfc3339(raw);
  if (!Number.isFinite(Date.parse(source))) throw new Error("catalog_admission_membership_authority_unavailable");
  return new Date(source).toISOString();
}

function ownerRequest(original: SelectedOriginal, offerSelector: string): OwnerRequest {
  const { selection, actorRef, clientId, ownerNamespace, configuration, contact, consent } = original;
  return { ...selection, principalRef: actorRef, clientId, ownerNamespace, purpose: "offer-review", promoCodes: [], offerSelector,
    checkout: { ...contact, configuration, termsRevision: consent.termsRevision, line2: contact.line2 ?? null } };
}

type AdmissionHead = { productId: string; publicationId: string; revision: number; documentDigest: string };
type AdmissionIssue = AdmissionHead & { kind: "declaring" | "compared"; skuRevisionId: string; sourceOrdinal: 1 | 2 };

async function readAdmissionIssues(db: PgQueryExecutor, offerVersion: string, selectedSkuId: string, sourceOrdinal: 1 | 2) {
  let continuation: Record<string, unknown> | null = null;
  const issues: AdmissionIssue[] = [];
  const heads = new Map<string, AdmissionHead>();
  for (let index = 0; index < 20; index++) {
    const { rows } = await db.query(
      "SELECT public.catalog_offer_memberships_page($1::text,$2::jsonb,$3::integer,'admission_issue') AS result",
      [offerVersion, JSON.stringify({ selectedSkuId, ...(continuation ? { continuation } : {}) }), 100],
    );
    const decoded = rows[0]?.result as {
      kind: string; value?: { issues: Array<AdmissionHead & { kind: "declaring" | "compared"; skuRevisionId: string }>;
        consultedHeads: AdmissionHead[]; nextCursor: Record<string, unknown> | null };
    } | undefined;
    if (decoded?.kind !== "page" || !decoded.value) throw new Error("catalog_admission_membership_authority_unavailable");
    for (const head of decoded.value.consultedHeads) heads.set(head.productId, head);
    for (const row of decoded.value.issues) issues.push({ ...row, sourceOrdinal });
    if (decoded.value.nextCursor === null) return { issues, consultedHeads: [...heads.values()] };
    continuation = decoded.value.nextCursor;
  }
  throw new Error("catalog_admission_membership_authority_unavailable");
}

export async function seedGovernedDraft(owner: Pool, options: { product?: number; shipping?: number } = {}) {
  await installPublicationActors(owner);
  const actorRef = randomUUID(), email = "buyer@example.invalid";
  const clientId = (await owner.query("INSERT INTO public.clients(email,principal_id) VALUES($1,$2) RETURNING id", [email, actorRef])).rows[0]!.id;
  const seeded = await transaction(owner, async db => {
    const issued = await graph(db, { ...fixture(), skuCode: "ARTICLE-A" }, null, true, { lifecycle: "active", subscriptionEligible: true });
    issued.facts.memberships = [{ offerVersion: offer.version, admitted: true }];
    issued.facts.identifiers = [{ scheme: "gs1:gtin", issuer: "example", value: "0000000000017", packagingLevel: "unit", quantity: 1, isPrimary: true, label: null, sourceRef: null }];
    await insertGraph(db, issued);
    const legacy = await graph(db, { ...fixture(), skuCode: "ARTICLE-B" });
    await documentRow(db, legacy);
    await db.query("UPDATE public.catalog_products SET status='active' WHERE id=$1", [legacy.productId]);
    await db.query("UPDATE public.catalog_skus SET status='active',sellable_standalone=true,sellable_in_subscription=true WHERE id=$1", [legacy.skuId]);
    await db.query(`INSERT INTO public.catalog_sku_identifiers(catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity,is_primary)
      VALUES($1,'example','gtin','00000000000024','unit',1,true)`, [legacy.skuId]);
    return { issued, legacy };
  });
  const skuIds = [seeded.issued.skuId, seeded.legacy.skuId] as const;
  const priceListId = (await owner.query(`INSERT INTO public.price_lists(name,region_code,currency,status,valid_from)
    VALUES('Selected prices','ZZ',$1,'active',clock_timestamp()-interval '1 day') RETURNING id`, [currency])).rows[0]!.id;
  await owner.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,valid_from)
    SELECT $1,sku,mode,1,amount,'gross',clock_timestamp()-interval '1 day'
    FROM unnest($2::uuid[]) sku CROSS JOIN (VALUES ('one_time',1490),('subscription',1340)) tier(mode,amount)`, [priceListId, skuIds]);
  const validFrom = await sampleDraftTime(owner);
  const discounts = [
    ...(options.product ? [{ promotionId: productPromotion, appliesTo: "order_total" as const, amountOffMinor: options.product, reasonCode: "promotion_fixed_amount" }] : []),
    ...(options.shipping ? [{ promotionId: shippingPromotion, appliesTo: "shipping" as const, amountOffMinor: options.shipping, reasonCode: "promotion_free_shipping" }] : []),
  ];
  for (const discount of discounts) await owner.query(`INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active)
    VALUES($1,$2,true)`, [discount.promotionId, { id: discount.promotionId, status: "active", trigger_type: "automatic",
    discount_type: discount.appliesTo === "shipping" ? "free_shipping" : "fixed_amount", discount_value: discount.amountOffMinor,
    applies_to_kind: "order_total", applies_to_payload: {}, stacking_rule: "stackable_with_any", eligibility: {},
    region_availability: ["ZZ"], valid_from: validFrom, valid_to: null,
    redemption_limit_global: null, redemption_limit_per_customer: null }]);
  const identity = { configuration: "regular", ownerNamespace: "example:store", merchantRef: "example:merchant", installationRef: "example:site", offer };
  const original: SelectedOriginal = { ...identity, actorRef, clientId, key: randomUUID(), purpose: "offer-review", lane: "starter-checkout",
    selection: { mode: "subscription", cadenceDays: 28, lines: [{ sku: "ARTICLE-A", quantity: 2 }, { sku: "ARTICLE-B", quantity: 2 }],
      acquisitionCapability: "subscription-acquisition.v1", promoCodes: [] },
    contact: { country: "ZZ", firstName: "Sample", lastName: "Buyer", phone: "000000", line1: "Example 1",
      city: "Example", postalCode: "000", email, purchaser: clientId }, consent: { accepted: true, termsRevision: "terms:1" } };
  const profile: SelectedProfile = { identity, skuIds, skuCodes: ["ARTICLE-A", "ARTICLE-B"],
    offerSelector: "configured:regular", country: "ZZ", currency, termsRevision: "terms:1", cadenceDays: [28],
    minimumUnits: 1, maximumUnits: 12, sourceOrdinal: 1, skuRevisionId: seeded.issued.skuRevisionId, priceListId,
    authority: {
      pricingPolicy: { offerPolicyVersion: "commerce.offer-policy.v2", promotionEngineVersion: "promotion-engine.v2" },
      tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 2300, legalBasis: "Example VAT rule" },
      async verifyDocument(document, envelope) { expect(hash(canonical(document))).toBe(envelope.documentRevision.digest); },
      priceRead: createPostgresCommercePriceAuthorityReadPort,
      secondShipping: (terms, product) => resolveThresholdShipping(terms, product).grossMinor,
      phase: { applicability: "absent" }, destination: null,
      retention: { minimumPayableMinor: 10, normalCadenceDays: [28, 56], graduationCadenceDays: 56, basisTemplateVersion: 1 },
      async evaluate({ subtotalGrossMinor }) {
        return {
          result: { shippingTerms: { version: "shipping-threshold.v1", currency, flatMinor: 150, freeThresholdMinor: 6000 },
            acquisitionTerms: { schemaVersion: "subscription-acquisition.v1", revision: "acquisition:1",
              initialDiscountBps: 2000, delivery2DiscountBps: 3000, effectiveFrom: validFrom,
              effectiveTo: null, sourcePromotionId: productPromotion },
            shippingGrossMinor: 150, hasShipping: true, discounts, codeRejections: [], codeRejectionDetails: [] },
          decisions: { promotions: discounts.map(row => ({ ref: row.promotionId, revision: "1", validFrom, validTo: null, decision: "applied" })),
            eligibilityRef: "owner:eligibility", claim: "eligible", acquisitionPolicyRef: "owner:acquisition",
            taxRef: "owner:tax", shippingRef: "owner:shipping" },
          secondProductMinor: subtotalGrossMinor - 300,
        };
      },
    },
  };
  return { profile, original };
}

export type GovernedFixture = Awaited<ReturnType<typeof seedGovernedDraft>>;

export async function sampleDraftTime(db: Pool | PoolClient) {
  return selectedInstant((await db.query("SELECT clock_timestamp()::text AS instant")).rows[0]!.instant);
}

export async function prelockDraft(db: PoolClient, { original, profile }: GovernedFixture) {
  await db.query("SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='8s'");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [original.key]);
  const { skuIds, skuRevisionId, priceListId } = profile;
  const { rows } = await db.query(runtimeSql, ["prelock", original.key, original.clientId, { skuIds, skuRevisionId, priceListId }]);
  expect(rows[0]!.result).toEqual({ kind: "locked" });
}

export async function draftHandoff(db: PoolClient, { original, profile }: GovernedFixture, atTime: string) {
  const { authority, country: regionCode, currency: cur, priceListId, sourceOrdinal, skuIds, skuRevisionId } = profile;
  if (!authority) throw new Error("catalog_admission_line_ineligible");
  const request = ownerRequest(original, profile.offerSelector);
  const membership = await readAdmissionIssues(db, profile.identity.offer.version, skuIds[sourceOrdinal - 1]!, sourceOrdinal);
  const catalog = await createPostgresCommerceQuoteCatalogReadPort(db, authority).listQuoteCatalogItems();
  const items = skuIds.map((skuId, index) => catalog.find(item => item.skuId === skuId && item.skuCode === request.lines[index]!.sku)!);
  const lineBindings: LineBinding[] = items.map((item, index) => {
    const base = { sourceOrdinal: index + 1, skuId: item.skuId, skuCode: item.skuCode, mode: "subscription" as const,
      quantity: request.lines[index]!.quantity, role: item.isAddon ? "addon" as const : "core" as const };
    return index + 1 === sourceOrdinal ? { ...base, source: "fresh", skuRevisionId } : { ...base, source: "legacy" };
  });
  const priceScope = { priceListId, regionCode, currency: cur, channel: "D2C" as const };
  const read = authority.priceRead(db);
  const price = createCommercePriceAuthorityPort(read);
  const normalizeWindow = (from: string, to: string | null) => ({ validFrom: selectedInstant(from), validTo: to === null ? null : selectedInstant(to) });
  const lists = (await read.listPriceLists(priceScope)).map(row => ({ priceListId: row.value, ...normalizeWindow(row.validFrom, row.validTo) }));
  const policyHistory = (await read.listSubscriptionPolicyHistory(priceScope)).map(row => row.value) as SubscriptionPricePolicyRevision[];
  const results: Awaited<ReturnType<typeof price.resolvePrice>>[] = [];
  const selectors: Array<{ sourceOrdinal: number; role: typeof roles[number]; selectorKey: string; declaringRef: string;
    outcome: "selected" | "rejected"; value: Record<string, unknown>; validFrom: string; validTo: string | null }> = [];
  for (const [index, variantId] of skuIds.entries()) {
    const selected = await price.resolvePrice({ ...priceScope, variantId, atTime, mode: "subscription" });
    if (selected.kind === "one_time") throw new Error("catalog_admission_price_context_required");
    const base = { ...selected.base, mode: "one_time" as const, matchedMinQty: 1 as const };
    const resolved = selected.kind === "subscription_policy" ? selected.base : selected.legacyResolved;
    const gross = toGrossMinor({ ...resolved, unitPriceMinor: selected.unitPriceMinor }, authority.tax.vatRateBps);
    if (gross * request.lines[index]!.quantity > 2_147_483_647) throw new Error("catalog_admission_price_context_required");
    results.push(selected.kind === "subscription_legacy"
      ? { ...selected, base, legacyResolved: { ...selected.legacyResolved, mode: "subscription", matchedMinQty: 1 } }
      : { ...selected, base });
    for (const row of [...await read.listExactBaseEntries({ variantId, priceListId }), ...await read.listExactLegacySubscriptionEntries({ variantId, priceListId })]) {
      const range = normalizeWindow(row.validFrom, row.validTo);
      const { resolvedAt: _resolvedAt, ...value } = { ...row.value, matchedMinQty: 1 as const, resolvedAt: range.validFrom };
      const declaringRef = value.priceEntryId;
      const selector = { sourceOrdinal: index + 1, selectorKey: [priceListId, variantId, value.mode, 1, declaringRef].join(":"), declaringRef, value, ...range };
      const matchedRoles = [...(declaringRef === selected.base.priceEntryId ? ["base" as const] : []),
        ...(declaringRef === resolved.priceEntryId ? ["actual" as const] : [])];
      for (const role of matchedRoles) selectors.push({ ...selector, role, outcome: "selected" });
      if (!matchedRoles.length) selectors.push({ ...selector, role: "comparison", outcome: "rejected" });
    }
  }
  let evaluation: Awaited<ReturnType<NonNullable<SelectedProfile["authority"]>["evaluate"]>> | undefined;
  const quotePort = createDbBackedCommerceQuotePort<OwnerRequest, CommerceQuoteCatalogItem, Record<string, never>,
    { mode: "subscription"; cadenceDays: number; promoCodes: []; acquisitionCapability: "subscription-acquisition.v1"; starterRequest: string }>({
    quoteCatalogReadPort: { listQuoteCatalogItems: async () => catalog },
    commercePriceAuthorityPort: { resolvePrice: async input => results[skuIds.indexOf(input.variantId)]! },
    isStrictD1Quote: true, taxProfile: authority.tax, supportedTaxProfiles: [authority.tax], regionCode, currency: cur, now: () => atTime,
    hasPromotionCodePort: false, lineContext: () => ({}), quoteContext: () => () => ({
      mode: request.mode, cadenceDays: request.cadenceDays, promoCodes: request.promoCodes, acquisitionCapability: request.acquisitionCapability,
      starterRequest: digestText(canonical(request)),
    }),
    resolveAutomaticQuotePromotions: async () => { throw new Error("catalog_admission_line_ineligible"); },
    applyPromotionCodesV2: async () => { throw new Error("catalog_admission_line_ineligible"); },
    resolveQuoteShippingPromotions: async input => {
      evaluation = await authority.evaluate(input);
      return evaluation.result;
    },
  });
  const snapshot = await quotePort.createServerAuthoritativeQuote(request, { clientId: request.clientId, pricingPolicy: authority.pricingPolicy });
  const { result, decisions, secondProductMinor: product } = evaluation!;
  const { quote } = snapshot, { acquisitionTerms, shippingTerms } = result;
  const { minimumPayableMinor, normalCadenceDays, graduationCadenceDays, basisTemplateVersion } = authority.retention;
  const subtotal = quote.subtotalGross.amountMinor;
  const discountMinor = subtotal - product;
  const secondTotalMinor = product + (shippingTerms ? authority.secondShipping(shippingTerms, product) : 0);
  const quotedLines = quote.lines.map(line => ({ ...line, catalogFacts: line.catalogFacts! }));
  const linePricing = quotedLines.map((line, index) => ({ sku: line.sku, quantity: line.quantity, unitAmountMinor: line.unitPriceGross.amountMinor,
    isAddon: lineBindings[index]!.role === "addon", quoteLine: line }));
  const starterRenewalTerms = { version: "native.renewal-terms.v1" as const, linePricing, ...(shippingTerms && { shippingTerms }), minimumPayableMinor, normalCadenceDays,
    starterPack: { schemaVersion: "1" as const, starterIntervalDays: request.cadenceDays, basisTemplateVersion,
      delivery2: { discountBps: acquisitionTerms.delivery2DiscountBps, basisSubtotalMinor: subtotal, discountMinor },
      graduation: { cadenceDays: graduationCadenceDays, lines: linePricing.map(({ sku, quantity: qty, isAddon, quoteLine }, sortOrder) => ({ sku, qty, isAddon, quoteLine, sortOrder })) } } };
  const quoteSnapshot = {
    ...snapshot,
    quote: { ...quote, lines: quotedLines, context: { ...quote.context, atTime: atTime as string | undefined, acquisitionTerms, shippingTerms, starterRenewalTerms, pricingPolicy: authority.pricingPolicy } },
  };
  const heads = [...membership.consultedHeads].sort((a, b) => order(a.productId, b.productId));
  const issues = [...membership.issues].sort((a, b) => a.sourceOrdinal - b.sourceOrdinal || order(a.kind, b.kind)
    || order(a.productId, b.productId) || order(a.publicationId, b.publicationId) || order(a.skuRevisionId, b.skuRevisionId));
  const stripFactsAtTime = (line: typeof quote.lines[number]) => {
    const { atTime: _atTime, ...rest } = line.catalogFacts!;
    return rest;
  };
  const presentation = (line: typeof quote.lines[number]) => ({
    sku: line.sku, productSlug: line.productSlug, quantity: line.quantity,
    unitPriceGross: line.unitPriceGross, lineSubtotalGross: line.lineSubtotalGross,
    tax: line.tax, pricingComponents: line.pricingComponents ?? [],
  });
  const activePolicies = policyHistory.filter(row => applicable(row.effectiveFrom, row.effectiveTo, atTime));
  const activePolicy = activePolicies[0] ?? null;
  const priceRows = [...selectors].sort((a, b) => a.sourceOrdinal - b.sourceOrdinal
    || roles.indexOf(a.role) - roles.indexOf(b.role) || order(a.selectorKey, b.selectorKey));
  const priceEvidenceRef = evidenceRef("price.v1", {
    scope: priceScope, lists: [...lists].sort((a, b) => order(a.priceListId, b.priceListId)),
    selectors: priceRows, facts: quote.lines.map(stripFactsAtTime),
  });
  const policyEvidenceRef = evidenceRef("policy.v1", {
    scope: priceScope, applicability: activePolicy ? "applies" : "not_applicable", selected: activePolicy,
    history: [...policyHistory].sort((a, b) => order(a.id, b.id)),
  });
  const renewalTerms = {
    version: starterRenewalTerms.version, shippingTerms: shippingTerms ?? null, minimumPayableMinor, normalCadenceDays,
    linePricing: linePricing.map(({ sku, quantity, unitAmountMinor, isAddon, quoteLine }) => ({ sku, quantity, unitAmountMinor, isAddon, quoteLine: presentation(quoteLine) })),
    starterPack: { schemaVersion: starterRenewalTerms.starterPack.schemaVersion, starterIntervalDays: request.cadenceDays, basisTemplateVersion,
      delivery2: starterRenewalTerms.starterPack.delivery2,
      graduation: { cadenceDays: graduationCadenceDays, lines: starterRenewalTerms.starterPack.graduation.lines.map(({ sku, qty, sortOrder, isAddon, quoteLine }) =>
        ({ sku, qty, sortOrder, isAddon, quoteLine: presentation(quoteLine) })) } },
    phase: authority.phase,
  };
  const sortedPromotions = [...decisions.promotions].sort((a, b) => order(a.ref, b.ref) || order(a.revision, b.revision));
  const document = {
    reviewedProjection: {
      lines: quote.lines.map(line => ({ ...presentation(line), baseUnitMinor: line.catalogFacts!.baseUnitAmountMinor })),
      discounts: quote.discounts, pricingComponents: quote.pricingComponents ?? [],
      subtotalGross: quote.subtotalGross, discountTotalGross: quote.discountTotalGross,
      shippingGross: quote.shippingGross ?? null, shippingDiscountGross: quote.shippingDiscountGross ?? null,
      totalGross: quote.totalGross, netTotal: quote.netTotal, taxTotal: quote.taxTotal,
      currency: quote.currency, taxIncluded: quote.taxIncluded, mode: request.mode, cadenceDays: request.cadenceDays,
      acquisitionTerms: projectAcquisitionTerms(acquisitionTerms), shippingTerms: shippingTerms ?? null, secondTotalMinor,
      ownerDecisions: { ...decisions, promotions: sortedPromotions, ...(authority.destination && { destination: authority.destination }),
        issues, acquisitionPromotionRef: acquisitionTerms.sourcePromotionId,
        offerPolicyVersion: authority.pricingPolicy.offerPolicyVersion, promotionEngineVersion: authority.pricingPolicy.promotionEngineVersion },
    },
    consultedHeads: heads, offer: profile.identity.offer, lineBindings, priceEvidenceRef, policyEvidenceRef, renewalTerms,
  };
  const ownerQuoteDigest = quoteDigest("catalog.owner-quote.v0", document);
  const evidence = {
    moneyVersion: "v0" as const, quoteDigest: ownerQuoteDigest, consultedHeads: heads, offer: profile.identity.offer,
    lineBindings, priceEvidenceRef, policyEvidenceRef,
    ...(authority.destination ? { destinationRef: authority.destination.ref, destinationDigest: authority.destination.digest } : {}),
    ...(authority.phase.applicability === "certified" ? { graduation: { phaseDigest: authority.phase.phaseDigest, lineBindings: authority.phase.lineBindings } } : {}),
  };
  const acceptanceTokenDigest = hash("reviewed-example");
  const draft = {
    contractVersion: "commerce.v0" as const, source: "commerce.order_draft.bff.v0" as const, status: "draft" as const, paymentStatus: "not_started" as const,
    currency: quote.currency, taxIncluded: quote.taxIncluded, lines: quotedLines, discounts: quote.discounts, context: quoteSnapshot.quote.context,
    totals: { subtotalGross: quote.subtotalGross, discountTotalGross: quote.discountTotalGross,
      ...(quote.shippingGross && { shippingGross: quote.shippingGross }),
      ...(quote.shippingDiscountGross && { shippingDiscountGross: quote.shippingDiscountGross }),
      totalGross: quote.totalGross, netTotal: quote.netTotal, taxTotal: quote.taxTotal },
  };
  const submit = {
    schemaVersion: 1 as const, ownerNamespace: original.ownerNamespace, actorRef: original.actorRef,
    clientId: original.clientId, lane: original.lane, requestKey: original.key, acceptanceTokenDigest,
    submitDigest: digestText(canonical(["catalog.checkout-governed-submit.v1", original, { payable: quote.totalGross, acceptanceTokenDigest }])),
    ownerQuoteDigest, reviewedPayable: quote.totalGross,
  };
  return { original, quoteSnapshot, draft, evidence, renewalTerms, phase: authority.phase, submit };
}

export async function ownerDraft(owner: Pool, fixture: GovernedFixture) {
  return transaction(owner, async db => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await prelockDraft(db, fixture);
    const atTime = await sampleDraftTime(db);
    const value = await draftHandoff(db, fixture, atTime);
    const { rows } = await db.query(ownerSql, [fixture.original.key, fixture.original.clientId, value]);
    const response = rows[0]!.result;
    return { atTime, value, response, id: String(response.orderDraft.orderId).slice(6) };
  });
}

export async function draftEffectCounts(db: Pool | PoolClient) {
  return (await db.query(`SELECT
    (SELECT count(*)::integer FROM public.commerce_orders) orders,
    (SELECT count(*)::integer FROM public.commerce_order_items) items,
    (SELECT count(*)::integer FROM public.commerce_order_adjustments) adjustments,
    (SELECT count(*)::integer FROM public.commerce_order_draft_receipts) receipts,
    (SELECT count(*)::integer FROM public.commerce_promotion_claims) claims,
    (SELECT count(*)::integer FROM public.commerce_promotion_claim_events) events,
    (SELECT count(*)::integer FROM public.outbox_events) outbox`)).rows[0]!;
}
