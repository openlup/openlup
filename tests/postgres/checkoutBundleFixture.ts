import { randomUUID } from "node:crypto";
import { createDbBackedCommerceQuotePort } from "@openlup/platform/pricing";
import { expandCheckoutBundles, type CheckoutBundleLine, type CheckoutBundleOffer } from "@openlup/platform/catalog";
import type { LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

export async function bundleFixture(env: Pick<LifecycleInstallation, "owner" | "runtime">, currency = "XXX") {
  const { owner, runtime } = env;
  const clientId = randomUUID(), priceList = randomUUID(), stockSourceKey = randomUUID();
  await owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [clientId, `${clientId}@example.invalid`]);
  await owner.query("INSERT INTO public.price_lists(id,name,region_code,currency) VALUES($1,'Bundle prices','ZZ',$2)", [priceList, currency]);
  const refs = new Map<string, { skuId: string; entry: string; unitPriceMinor: number }>();
  async function component(unitPriceMinor = 3900, units = 20) {
    const sku = randomUUID(), skuId = randomUUID(), entry = randomUUID();
    await owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,$2)", [skuId, sku]);
    await owner.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_standalone,sellable_in_subscription)
      VALUES($1,$1,$2,$2,true,true)`, [skuId, sku]);
    await owner.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,unit_price_minor)
      VALUES($1,$2,$3,'any',$4)`, [entry, priceList, skuId, unitPriceMinor]);
    await owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
      reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES($1,$2,$3,$3,0,'sellable',now(),now()+interval '1 year','fixture',$4,repeat('a',64))`,
    [stockSourceKey, sku, units, randomUUID()]);
    refs.set(sku, { skuId, entry, unitPriceMinor });
    return sku;
  }
  const offers: CheckoutBundleOffer[] = [];
  async function offer(parts: Record<string, number>, targetPriceMinor: number, mode: CheckoutBundleOffer["mode"] = "one_time",
    choice?: CheckoutBundleOffer["choice"]) {
    const bundleId = randomUUID(), priceId = randomUUID(), code = randomUUID();
    const constraint = choice ? { kind: "choice", version: 1, data: choice } : {};
    const revision = (await owner.query(`INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint)
      VALUES($1,$2,$2,'active',$3) RETURNING (extract(epoch FROM updated_at)*1000000)::bigint::text AS revision`,
    [bundleId, code, constraint])).rows[0].revision;
    const components = Object.entries(parts).map(([sku, quantity]) => ({ sku, quantity, unitPriceMinor: refs.get(sku)!.unitPriceMinor }));
    for (const { sku, quantity } of components) {
      await owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) VALUES($1,$2,$3)",
        [bundleId, refs.get(sku)!.skuId, quantity]);
    }
    await owner.query(`INSERT INTO public.catalog_bundle_prices(id,bundle_id,price_list_id,mode,target_price_minor)
      VALUES($1,$2,$3,$4,$5)`, [priceId, bundleId, priceList, mode, targetPriceMinor]);
    offers.push({ code, title: code, mode, priceId, bundleId, revision, components, targetPriceMinor, ...(choice && { choice }) });
    return code;
  }
  const money = (amountMinor: number) => ({ amountMinor, currency });
  async function purchase(input: CheckoutBundleLine[], discount = 0) {
    const { lines: selection, bundleAllocations, bundlePricing } = expandCheckoutBundles({ lines: input, offers });
    const recurring = selection.some(line => line.mode === "subscription");
    const context = { mode: recurring ? "subscription" : "one_time", cadenceDays: recurring ? 28 : null,
      bundleAllocations, promoCodes: [], purchaseSelection: { schemaVersion: 2, configuration: "bundle-demo", lines: selection,
        ...(recurring && { subscription: { offerVersion: "classic", cadenceDays: 28 } }) } };
    const lines = selection.map(({ lineKey, sku, quantity, mode }) => {
      const { skuId, entry, unitPriceMinor } = refs.get(sku)!;
      const unit = bundlePricing.find(part => part.lineKey === lineKey)?.unitGrossMinor ?? unitPriceMinor;
      const gross = money(unit * quantity);
      return { sku, productSlug: sku, quantity, unitPriceGross: money(unit), lineSubtotalGross: gross,
        catalogFacts: { version: "catalog_facts_v1", skuId, resolvedPriceEntryId: entry, mode, currency,
          resolvedUnitAmountMinor: unit, resolvedLineAmountMinor: unit * quantity, baseUnitAmountMinor: unitPriceMinor,
          basePriceEntryId: entry, documentRevisionId: randomUUID(), documentDigest: "a".repeat(64), atTime: new Date().toISOString() },
        tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic test tax",
          netAmount: gross, vatAmount: money(0), grossAmount: gross } };
    });
    const subtotalGross = money(lines.reduce((sum, line) => sum + line.lineSubtotalGross.amountMinor, 0));
    const totalGross = money(subtotalGross.amountMinor - discount);
    const totals = { subtotalGross, discountTotalGross: money(discount), shippingGross: money(0), shippingDiscountGross: money(0),
      totalGross, netTotal: totalGross, taxTotal: money(0) };
    const promotionId = randomUUID();
    if (discount > 0) await owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
      [promotionId, { id: promotionId, status: "active", trigger_type: "automatic", discount_type: "fixed_amount", discount_value: discount,
        applies_to_kind: "order_total", applies_to_payload: {}, stacking_rule: "exclusive", eligibility: {}, region_availability: ["ZZ"] }]);
    const discounts = discount ? [{ promotionId, appliesTo: "order_total" as const, amountOffMinor: discount, reasonCode: "promotion_fixed_amount" }] : [];
    const shared = { currency, taxIncluded: true, context, lines, discounts };
    const key = randomUUID();
    const draft = { contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
      ...shared, totals };
    async function submit(idempotencyKey: string = key, db = runtime) {
      const snapshot = { contractVersion: "commerce.v0", quote: { ...shared, ...totals } };
      const row = (await db.query(`SELECT public.commerce_create_promoted_order_draft_with_outbox($1,$2,$3,$4) AS result`,
        [idempotencyKey, snapshot, draft, clientId])).rows[0].result.orderDraft;
      return { orderId: String(row.orderId).replace(/^order_/, ""), replayed: Boolean(row.replayed), clientId, currency };
    }
    async function submitQuoted(vatRateBps: number) {
      const taxProfile = { included: true as const, country: "ZZ", category: "standard", vatRateBps, legalBasis: "Synthetic test tax" };
      const catalog = Array.from(refs, ([sku, ref]) => ({
        skuId: ref.skuId, skuCode: sku, variantId: ref.skuId, productSlug: sku, netWeightG: 1, isAddon: false,
        sellability: { oneTime: true, subscription: true }, documentRevision: { id: randomUUID(), digest: "a".repeat(64) },
      }));
      const engine = createDbBackedCommerceQuotePort({
        quoteCatalogReadPort: { async listQuoteCatalogItems() { return catalog; } },
        isStrictD1Quote: true, commercePriceAuthorityPort: { async resolvePrice({ variantId, atTime = new Date().toISOString() }) {
          const ref = Array.from(refs.values()).find(row => row.skuId === variantId)!;
          return { kind: "one_time", unitPriceMinor: ref.unitPriceMinor, base: { variantId, mode: "one_time", matchedMinQty: 1,
            unitPriceMinor: ref.unitPriceMinor, amountKind: "gross", priceListId: priceList, priceEntryId: ref.entry, resolvedAt: atTime } };
        } },
        taxProfile, supportedTaxProfiles: [taxProfile], regionCode: "ZZ", currency,
        hasPromotionCodePort: false, lineContext: () => ({}), quoteContext: request => () => ({ ...context, mode: request.mode }),
        shippingFlatMinor: async () => 0,
        resolveAutomaticQuotePromotions: async () => ({ discounts, codeRejections: [] }),
        applyPromotionCodesV2: async input => ({ discounts: input.discounts, codeRejections: [], codeRejectionDetails: [] }),
      });
      const snapshot = await engine.createServerAuthoritativeQuote({ mode: "one_time", lines: selection, promoCodes: [] }, { bundlePricing });
      const { lines: pricedLines, context: pricedContext, subtotalGross, discountTotalGross, totalGross,
        shippingGross, shippingDiscountGross, netTotal, taxTotal } = snapshot.quote;
      const pricedDraft = { ...draft, lines: pricedLines, context: pricedContext,
        totals: { subtotalGross, discountTotalGross, totalGross, shippingGross, shippingDiscountGross, netTotal, taxTotal } };
      const row = (await runtime.query(`SELECT public.commerce_create_promoted_order_draft_with_outbox($1,$2,$3,$4) AS result`,
        [key, snapshot, pricedDraft, clientId])).rows[0].result.orderDraft;
      return { orderId: String(row.orderId).replace(/^order_/, ""), quote: snapshot.quote };
    }
    return { draft, submit, key, submitQuoted };
  }
  return { component, offer, purchase, clientId, currency, stockSourceKey };
}

export async function makeBundleOrder(env: LifecycleInstallation, discount = 0, currency = "XXX") {
  const fixture = await bundleFixture(env, currency);
  const sku = await fixture.component();
  const code = await fixture.offer({ [sku]: 2 }, 7799);
  const order = await fixture.purchase([{ lineKey: "pair", mode: "one_time", quantity: 1, bundle: { code } }], discount);
  for (const [index, key] of ["high", "low"].entries()) {
    order.draft.context.purchaseSelection.lines[index]!.lineKey = key;
    order.draft.context.bundleAllocations[index]!.lineKey = key;
  }
  return order.submit();
}
