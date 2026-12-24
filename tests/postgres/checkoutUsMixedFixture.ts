import { createStripeWebhookVerifyPort, stripePaymentCapabilities } from "@openlup/platform/payments/stripe";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog";
import { bindCommerceMoneyLimitsV2Reader, createDbBackedCommerceQuotePortV2, installCommerceMoneyLimitsV2 } from "@openlup/platform/commerce/server";
import { createPostgresDestinationPortV2 } from "@openlup/platform/commerce/server/destinations";
import { createPostgresNativeCheckoutPersistence } from "@openlup/platform/commerce/server/native-checkout";
import type { PgQueryExecutor, PostgresRoleFreeTransactionLane } from "@openlup/platform/data";
import { createPostgresPrivacyStore } from "@openlup/platform/identity";
import { applyTaxCoverageRevision, localRateTable } from "@openlup/platform/tax";
import { composeNativePrivacy } from "../../server/runtime/auth/privacyBinding.js";
import { projectCommerceQuoteV2ToV0, readTaxPostingSnapshot } from "../../examples/neutral-store/host/us-exclusive-tax.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { destinationContext, destinationHash, snapshotCommand, snapshotPreimage, testServicePin } from "./destinationDocumentFixture.js";
import type { LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

export type UsMixedInstallation = LifecycleInstallation & { lane: Pick<PostgresRoleFreeTransactionLane<PgQueryExecutor>, "run"> };
const referenceCardProvider = stripePaymentCapabilities.providerKind;
export const referenceSignatureHeader = `${referenceCardProvider}-signature`;
export { createStripeWebhookVerifyPort, stripePaymentCapabilities };

type Options = { scopedCard?: boolean; paidShipping?: boolean; repeatedSku?: boolean; quantity?: number;
  /** One-time items without a purchase selection. */ plain?: boolean;
  /** The seller acknowledged that it is not registered here, so its sale is not reported. */ unregistered?: boolean };

export async function usMixedQuote(env: UsMixedInstallation, options: Options = {}) {
  const { owner, runtime, lane } = env;
  const list = randomUUID(), sku = `US-${randomUUID()}`, quantity = options.quantity ?? 1;
  const lines = [
    { lineKey: "cycle", mode: options.plain ? "one_time" as const : "subscription" as const, sku, quantity: 1 },
    { lineKey: "today", mode: "one_time" as const, sku: options.repeatedSku ? sku : `US-${randomUUID()}`, quantity },
  ];
  const selection = { schemaVersion: 2, configuration: "demo-us", lines, subscription: { offerVersion: "classic", cadenceDays: 28 } };
  const threshold = { flatMinor: 500, freeThresholdMinor: options.paidShipping ? 6001 : 6000 };
  const shipping = options.paidShipping ? 500 : 0;
  const unit = [5000, 1000 / quantity];
  await owner.query(`INSERT INTO public.price_lists(id,name,region_code,currency,amount_basis,valid_from)
    VALUES($1,$2,'US','USD','tax_exclusive','2026-01-01')`, [list, sku]);
  for (const code of new Set(lines.map(item => item.sku))) {
    const product = randomUUID();
    await owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,$2)", [product, code.toLowerCase()]);
    await owner.query(`INSERT INTO public.catalog_skus(product_id,sku,title,sellable_standalone,sellable_in_subscription)
      VALUES($1,$2,$2,true,true)`, [product, code]);
  }
  for (const [i, line] of lines.entries()) await owner.query(`INSERT INTO public.price_entries
    (price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
    SELECT $1,id,$2,$3,'net','2026-01-01' FROM public.catalog_skus WHERE sku=$4`, [list, line.mode, unit[i], line.sku]);

  const context = await destinationContext(owner);
  const { installationRef, principalRef } = context.owner;
  const { clientId, scopeRef } = context;
  const accountRef = randomUUID(), currency = "USD", market = "US";
  const scope = { adapter: "local", adapterVersion: "1", accountRef, mode: "test" as const };
  const effective = { from: "2020-01-01T00:00:00.000Z" };
  const cell = { jurisdiction: "US-CA", taxKind: "sales_tax", level: "state", sourcing: "destination" } as const;
  const rule = { jurisdiction: cell.jurisdiction, taxKind: cell.taxKind, effective };
  const coverage = await applyTaxCoverageRevision(owner, { expectedHead: null, document: {
    installationRef, accountRef, actorRef: "operator-a", coverage: { schemaVersion: 1, accountRef, revision: "revision-a",
      declarations: [{ ...rule, actorRef: "operator-a", recordedAt: effective.from,
        ...(options.unregistered ? { status: "not_registered_acknowledged" as const, acknowledgementRef: "ack-a" } : { status: "registered" as const }) }] },
  } });
  if (!("coverageDigest" in coverage)) throw new Error("Missing test tax coverage");
  const providerKey = options.scopedCard ? referenceCardProvider : "card_gateway";
  const rail = { installationRef, channelKey: providerKey, providerKey, methodKey: "card",
    accountRef: options.scopedCard ? "acct_test" + randomUUID().replaceAll("-", "") : accountRef, currency, mode: "test" as const };
  const range = { minMinor: 1, maxMinor: 999999 };
  expect(await installCommerceMoneyLimitsV2(owner, { expectedRevision: null, value: {
    schemaVersion: 2, active: true, profileRef: "standard", ...range, ...rail,
  } })).toHaveProperty("kind", "installed");
  const privacy = composeNativePrivacy({ unitOfWork: { run: work => lane.run(work) }, store: createPostgresPrivacyStore() },
    { installed: true, issuanceEnabled: true });
  const service = testServicePin;
  const taxDate = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  const port = createDbBackedCommerceQuotePortV2({
    lane, privacyRegistry: privacy.registry, clockToleranceMs: 0, destination: createPostgresDestinationPortV2(runtime),
    readLimits: bindCommerceMoneyLimitsV2Reader(runtime, rail),
    async snapshotCommand() {
      const { command } = snapshotCommand(context);
      const original = { address: { countryCode: "US", subdivisionCode: "CA", city: "Sacramento", postalCode: "95814", line1: "Example Street" },
        contact: { recipientName: "Sample Buyer", contactPhone: "+15550100102" } };
      const next = { ...command, original, validated: { ...command.validated, ...original } };
      return { ...next, requestDigest: destinationHash(canonicalCatalogDraftJson(snapshotPreimage(context, next))) };
    },
    async readPlan() {
      return { rail, service, taxDate, quoteCutoff: new Date(Date.now() + 300000).toISOString(), catalogueEvidenceRef: list,
        bounds: { rail: range, wire: range, order: range, intent: range, attempt: range, capture: range },
        planInput: { currency, listBasis: "exclusive", engine: "promotion-engine.v2",
          price: { priceListRef: list, priceEvidenceRef: list, priceContextDigest: destinationHash(list), classMapRevision: "classes-a" },
          lines: lines.map((line, i) => ({ ...line, amountKind: "net", sourceOrdinal: i + 1, unitBasisMinor: unit[i]!,
            taxClassKey: "standard", assignmentRef: "standard" })),
          baseline: { amountBasis: "exclusive", deliverySelectionRef: service.deliverySelectionRef, feeLines: [],
            delivery: [{ bucketKey: "shipping", kind: "shipping", taxClassKey: "standard", assignmentRef: "shipping",
              carrierRef: service.carrierRef, serviceRef: service.serviceRef, threshold, separatelyStated: true, amountMinor: shipping,
              cost: { ref: "shipping", currency, amountMinor: shipping } }] } } };
    },
    exclusive: { scope, recovery: null, isDefinitive: () => true, readCoverage: async () => coverage,
      adapter: localRateTable({ scope, market, currency, rounding: "half_up_largest_remainder",
        calculationLifetimeMs: 300000, validityWindowMs: 2000, now: () => new Date().toISOString(),
        registrations: [{ ...rule, state: options.unregistered ? "inactive" : "active", evidenceRef: "registration" }],
        rules: [{ ...rule, kind: "rate", taxClass: "standard", ratePercent: "7.25", ruleRef: "CA", legalBasisRef: "fixture" }] }),
      async readTaxFacts() {
        return { market, shipFromRef: "origin-a", policyRevision: "policy-a", required: [
          ...lines.map(line => ({ ...cell, target: { kind: "line" as const, key: line.lineKey } })),
          { ...cell, target: { kind: "delivery", key: "shipping" } },
        ] };
      },
    },
  });
  const outcome = await port.createQuote({ installationRef, clientId, principalRef, scopeRef }, {
    key: randomUUID(), purpose: "final", ...(options.plain ? { mode: "one_time" as const } : { mode: "subscription" as const, cadence: { schemaVersion: 1, kind: "fixed_days" as const, days: 28 } }),
    lines, deliverySelector: service.deliverySelectionRef, paymentSelector: `${providerKey}:card`,
  });
  if (outcome.kind !== "quoted") throw new Error(JSON.stringify(outcome));
  const taxPostingSnapshot = await readTaxPostingSnapshot(runtime, outcome.quote);
  if (!taxPostingSnapshot) throw new Error("Missing sealed tax posting");
  const base = Object.values(configurations)[0]!;
  const config = { ...base, offer: { ...base.offer, shippingMinor: threshold.flatMinor, freeShippingFromMinor: threshold.freeThresholdMinor } };
  const snapshot = projectCommerceQuoteV2ToV0({ config, v2: outcome.quote, products: [], ...(options.plain ? { mode: "one_time" as const, cadenceDays: null } : { mode: "subscription" as const, cadenceDays: 28 }),
    starterRequest: randomUUID(), country: "US", subdivisionCode: "CA", taxPostingSnapshot,
    offerContext: options.plain ? undefined : { purchaseSelection: selection, ...(options.scopedCard ? { paymentChannel: providerKey, paymentScope: rail } : { paymentChannel: "offline_card" }), termsDisclosure: {
      pricingMode: "net_fixed", acceptedAt: new Date().toISOString(), disclosureVersion: "test-v1", renderedDisclosure: "Every 28 days" } } });
  const key = randomUUID();
  const submit = async (quoteSnapshot = snapshot, idempotencyKey = key) => {
    const { orderDraft } = await createPostgresNativeCheckoutPersistence(runtime).createExclusiveOrderDraft(
      { quoteSnapshot, idempotencyKey }, { clientId });
    return { orderId: orderDraft.orderId.replace(/^order_/, ""), replayed: orderDraft.replayed };
  };
  return { clientId, snapshot, key, list, selection, submit, paymentScope: rail, total: outcome.quote.payableMinor, taxPostingSnapshot };
}

export async function makeUsMixedOrder(env: UsMixedInstallation, options: Options = {}) {
  const quote = await usMixedQuote(env, options);
  return { ...quote, ...await quote.submit() };
}
