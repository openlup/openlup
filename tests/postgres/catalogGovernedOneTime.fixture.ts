import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect } from "vitest";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog/contracts";
import { createPostgresNativeCheckoutPersistence } from "@openlup/platform/commerce/server/native-checkout";
import { createPostgresCommercePriceAuthorityReadPort } from "@openlup/platform/commerce/server/postgres";
import { createCommercePriceAuthorityPort, createDbBackedCommerceQuotePort } from "@openlup/platform/pricing";
// eslint-disable-next-line no-restricted-imports -- use the installed private owner quote builder
import { buildCatalogOwnerQuote } from "../../packages/platform/dist/catalog/catalogOwnerQuote.js";
import { fixture, graph, hash, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";
import { governedCore, ownerSql, sampleDraftTime } from "./catalogAdmissionOwnerWrite.fixture.js";

const pricingPolicy = { offerPolicyVersion: "commerce.offer-policy.v2", promotionEngineVersion: "promotion-engine.v2" } as const;

export async function seedGovernedOneTimeCatalogue(owner: Pool, effectiveList?: string) {
  const currency = "XXX";
  await installPublicationActors(owner);
  const issued = await transaction(owner, async db => {
    const row = await graph(db, fixture(), null, true, { lifecycle: "active", subscriptionEligible: true });
    await insertGraph(db, row);
    return row;
  });
  const priceListId = effectiveList ?? (await owner.query(`INSERT INTO public.price_lists(name,region_code,currency,status,valid_from)
    VALUES('Fixture prices','ZZ',$1,'active',clock_timestamp()-interval '1 day') RETURNING id`, [currency])).rows[0]!.id as string;
  await owner.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,valid_from)
    SELECT $1,$2,mode,1,amount,'gross',clock_timestamp()-interval '1 day'
    FROM (VALUES ('one_time',1490),('subscription',1340)) p(mode,amount)
    WHERE mode='one_time' OR $3`, [priceListId, issued.skuId, effectiveList === undefined]);
  if (!effectiveList) {
    await owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ'),('settlement_currency',$1)
      ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text`, [currency]);
    await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
  }
  return { issued, priceListId };
}

export async function writeGovernedOneTimeOwnerOrder(owner: Pool, catalogue: Awaited<ReturnType<typeof seedGovernedOneTimeCatalogue>>,
  { signedIn, shipping, quantity = 2 }: { signedIn: boolean; shipping: number; quantity?: number }) {
  const { issued } = catalogue;
  const { skuId, skuRevisionId, productId } = issued;
  const skuCode = issued.facts.code;
  return transaction(owner, async db => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const key = randomUUID(), actorRef = signedIn ? randomUUID() : null;
    const clientId = (await db.query("INSERT INTO public.clients(email,principal_id) VALUES($1,$2) RETURNING id",
      [`${key}@example.invalid`, actorRef])).rows[0]!.id as string;
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
    await db.query("LOCK public.catalog_products,public.price_lists,public.price_entries IN SHARE MODE");
    const { currency, region_code: regionCode } = (await db.query<{ currency: string; region_code: string }>(
      "SELECT currency,region_code FROM public.price_lists WHERE id=$1", [catalogue.priceListId])).rows[0]!;
    const atTime = await sampleDraftTime(db);
    const selection = { mode: "one_time" as const, cadenceDays: null, lines: [{ sku: skuCode, quantity }], promoCodes: [] };
    const tax = { included: true as const, country: regionCode, category: "standard", vatRateBps: 0, legalBasis: "Fixture" };
    const builder = createDbBackedCommerceQuotePort({
      quoteCatalogReadPort: { listQuoteCatalogItems: async () => [{
        skuId, skuCode, variantId: skuId, productSlug: issued.product.slug, netWeightG: 100, isAddon: false,
        sellability: { oneTime: true, subscription: true }, documentRevision: { id: issued.documentId, digest: issued.document.digest },
      }] },
      commercePriceAuthorityPort: createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(db)),
      isStrictD1Quote: true, taxProfile: tax, supportedTaxProfiles: [tax], currency, regionCode, now: () => atTime,
      shippingFlatMinor: async () => shipping, lineContext: () => ({}), hasPromotionCodePort: false,
      quoteContext: () => () => ({ mode: "one_time" as const, cadenceDays: null, promoCodes: [], atTime }),
      resolveAutomaticQuotePromotions: async () => ({ discounts: [], codeRejections: [] }),
      applyPromotionCodesV2: async input => ({ discounts: input.discounts, codeRejections: [], codeRejectionDetails: [] }),
    });
    const quoteSnapshot = await builder.createServerAuthoritativeQuote(selection, { pricingPolicy });
    const payable = quoteSnapshot.quote.totalGross;
    const original = { key, clientId, ...(actorRef && { actorRef }), ownerNamespace: "example:checkout", lane: "starter-checkout", selection };
    const lineBindings = [{ sourceOrdinal: 1, skuId, skuCode, skuRevisionId, quantity,
      mode: "one_time", role: "core", source: "fresh" }] as const;
    const { evidence } = buildCatalogOwnerQuote({
      quote: quoteSnapshot, consultedHeads: [{ productId, ...issued.head }], lineBindings: [...lineBindings],
      priceSelectors: [{ sourceOrdinal: 1, role: "actual", selectorKey: skuCode, evidence: quoteSnapshot.quote.lines[0]!.catalogFacts }],
      policy: { applicability: "not_applicable", context: pricingPolicy },
    });
    const submit = { schemaVersion: 1, ownerNamespace: original.ownerNamespace, clientId, ...(actorRef && { actorRef }),
      lane: original.lane, requestKey: key, acceptanceTokenDigest: null,
      submitDigest: hash(canonicalCatalogDraftJson(["catalog.checkout-governed-one-time.v1", original, { payable }])) };

    // Exercise the native draft projection through its writer boundary. The owner
    // core below is the only executor of purchase DML.
    let draft: unknown;
    const projection = createPostgresNativeCheckoutPersistence({ async query(sql, params) {
      if (sql.includes("SELECT 1 FROM public.commerce_order_draft_receipts")) return { rows: [{}] };
      draft = JSON.parse(String(params?.[2]));
      return { rows: [{ response: { contractVersion: "commerce.v0", orderDraft: {
        orderId: `order_${randomUUID()}`, status: "draft", paymentStatus: "not_started",
        idempotencyKey: key, quoteSnapshot, replayed: false,
      } } }] };
    } });
    await projection.createOrderDraft({ idempotencyKey: key, quoteSnapshot }, { clientId });
    expect(draft).toMatchObject({ context: quoteSnapshot.quote.context, lines: quoteSnapshot.quote.lines, discounts: [] });

    const definition = (await db.query<{ body: string }>("SELECT pg_get_functiondef($1::regprocedure) AS body", [governedCore])).rows[0]!.body;
    const start = " <<validate>>\n BEGIN\n";
    const end = "  fingerprint:=md5(snapshot::text||'|'||draft::text||'|'||p_client::text);";
    expect(definition.split(start)).toHaveLength(2);
    expect(definition.split(end)).toHaveLength(2);
    const prelude = `  at_time:=at_text::timestamptz;
      total:=(totals#>>'{totalGross,amountMinor}')::bigint;
      SELECT jsonb_build_object('schemaVersion',2,'skuId',r.sku_id,'skuCode',r.sku_code,'skuRevisionId',r.id,
        'publicationHead',jsonb_build_object('publicationId',p.id,'revision',p.revision,'documentDigest',d.digest),
        'typeRef',p.canonical_state::jsonb#>'{product,type}','definitionDigest',p.canonical_state::jsonb#>'{product,definitionDigest}',
        'optionDigest',r.full_facts::jsonb->'optionDigest','netContent',r.full_facts::jsonb->'netContent')
      INTO STRICT selected_ref FROM public.catalog_sku_revisions r
      JOIN public.catalog_publications p ON p.id=r.publication_id
      JOIN public.catalog_product_document_revisions d ON d.id=p.document_revision_id
      WHERE r.id=(bindings#>>'{0,skuRevisionId}')::uuid;
      acceptance:=jsonb_build_object('schemaVersion',2,'lines',jsonb_build_array(selected_ref),'admission',evidence);
      PERFORM public.catalog_acceptance_assert_v2(acceptance);
      basket:=public.catalog_retained_basket_v2(draft->'lines',true);
      IF NOT public.catalog_acceptance_roster_valid_v2(acceptance,basket)
        OR NOT public.catalog_admission_submit_valid(submit,p_client,p_key) THEN RAISE EXCEPTION 'Invalid fixture roster or submit'; END IF;
`;
    const replacement = definition.split(start)[0] + start + prelude + end + definition.split(end)[1];
    expect(replacement.slice(replacement.indexOf(end))).toBe(definition.slice(definition.indexOf(end)));
    await db.query(replacement);
    const response = (await db.query(ownerSql, [key, clientId, { original, quoteSnapshot, draft, evidence, submit }])).rows[0]!.result;
    await db.query(definition);
    const id = String(response.orderDraft.orderId).slice(6);
    return { id, key, clientId, atTime, original, quoteSnapshot, draft, evidence, submit, response, payable };
  });
}
