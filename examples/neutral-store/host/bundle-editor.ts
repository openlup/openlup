import type { UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';
import { assertActiveSubscriptionRepriceAllowed, createPostgresPackageEditReadPort, type SubscriptionQueryExecutor } from '@openlup/platform/subscriptions';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import type { CheckoutBundleExpansion } from '@openlup/platform/catalog';
import { retainedTotal } from './account-renewal.ts';
import type { ActionContext } from './bindings.ts';
import { installedAcquisitionPredecessors } from './acquisition-predecessors.ts';
import { createNativeQuoteService } from './quote-composition.ts';
import { bundleEditRequest } from '../shared/account-operation-schemas.ts';
import type { EditorSubscription } from '../shared/subscription-edit.ts';
import { resolvePolicyAuthority } from '../shared/config.ts';
import type { PurchaseSelection } from '../shared/offer.ts';

interface Template {
  purchaseSelection: PurchaseSelection;
  bundleAllocations: CheckoutBundleExpansion['bundleAllocations'];
  linePricing: { unitAmountMinor: number; quoteLine: { variantId?: string; title?: string } }[];
}

type Allocation = Template['bundleAllocations'][number];

// Reactivation can keep the code and bundle ID while changing the terms admitted by the edit writer.
export function sameBundleVersion(prior: Allocation, current: Pick<Allocation, 'bundleId' | 'priceId' | 'revision'>) {
  return prior.bundleId === current.bundleId && prior.revision === current.revision && prior.priceId === current.priceId;
}

// The accepted physical lines, not today's storefront cards, describe the existing package.
// Aggregate split pennies within one instance. All copies share the same selection.
export function packageFromTemplate(template: Template, editable: string[], currency: string, configurable: string[] = editable) {
  const allocations = new Map(template.bundleAllocations.map(part => [part.lineKey, part]));
  const bundles: NonNullable<EditorSubscription['bundles']> = [];
  const bundleRefs = new Map<string, Allocation>();
  const cart: PurchaseSelection = { ...template.purchaseSelection, lines: [] };
  let subtotal = 0;
  const lines = template.purchaseSelection.lines.map((line, sortOrder) => {
    if (!line.sku || line.mode !== 'subscription') throw new Error('subscription_edit_invalid_template');
    const { lineKey, sku, quantity } = line;
    const { unitAmountMinor, quoteLine } = template.linePricing[sortOrder]!;
    const part = allocations.get(lineKey);
    if (!part) cart.lines.push(line);
    else {
      let parent = bundles.find(item => item.lineKey === part.bundleLineKey);
      if (!parent) {
        parent = { lineKey: part.bundleLineKey, code: part.bundleCode, quantity: 0, choices: [], editable: editable.includes(part.bundleId) };
        bundleRefs.set(part.bundleLineKey, part);
        bundles.push(parent);
      }
      parent.quantity = Math.max(parent.quantity, part.bundleIndex);
      if (part.bundleIndex === 1) {
        const chosen = parent.choices.find(item => item.sku === sku);
        if (chosen) chosen.quantity += quantity;
        else parent.choices.push({ sku, quantity });
      }
    }
    subtotal += unitAmountMinor * quantity;
    return { lineId: lineKey, variantId: quoteLine.variantId ?? sku, qty: quantity, isAddon: false, sortOrder, sku,
      title: quoteLine.title ?? sku, unitPrice: { currency, amountMinor: unitAmountMinor },
      lineSubtotal: { currency, amountMinor: unitAmountMinor * quantity } };
  });
  for (const { lineKey, code, quantity, choices } of bundles) {
    const part = bundleRefs.get(lineKey)!;
    cart.lines.push({ lineKey, mode: 'subscription', quantity, bundle: { code, ...(configurable.includes(part.bundleId) ? { choices } : {}) } });
  }
  return { cart, bundles, bundleRefs, lines, subtotal };
}

/** Only after account ownership has been checked. */
export async function readBundlePackages(db: SubscriptionQueryExecutor, ids: string[]) {
  if (!ids.length) return new Map<string, ReturnType<typeof unpack>>();
  const { rows } = await db.query(`SELECT t.subscription_id, t.currency_code, to_jsonb(t)->'bundle_template' AS template,
      public.subscription_renewal_purchase_terms(t.subscription_id) AS facts,
      (SELECT jsonb_object_agg(b.id, b.composition_constraint#>'{data,editable}')
        FROM public.catalog_bundles b JOIN jsonb_array_elements(to_jsonb(t)#>'{bundle_template,bundleAllocations}') a
          ON a->>'bundleId'=b.id::text WHERE b.composition_constraint->>'kind'='choice') AS choices
    FROM public.subscription_renewal_terms t WHERE t.subscription_id=ANY($1::uuid[])
      AND (jsonb_typeof(to_jsonb(t)->'bundle_template')='object'
        OR EXISTS(SELECT FROM public.subscription_purchase_group_links(NULL,t.subscription_id) WHERE status='active'))`, [ids]);
  return new Map(rows.map(row => [String(row.subscription_id), unpack(row)]));
}

function unpack(row: Record<string, unknown>) {
  const currency = String(row.currency_code);
  const total = retainedTotal(row.facts, currency);
  if (!row.template) return { total, bundle: null };
  const choices = (row.choices ?? {}) as Record<string, boolean>;
  const pkg = packageFromTemplate(row.template as Template, Object.keys(choices).filter(id => choices[id]), currency, Object.keys(choices));
  const netFixed = (row.facts as { renewalTerms?: { pricingMode?: string } }).renewalTerms?.pricingMode === 'net_fixed';
  return { total, bundle: { ...pkg, netFixed, total, recurringTotal: { amountMinor: total(pkg.subtotal), currency } } };
}

export async function editBundle(db: SubscriptionQueryExecutor, context: ActionContext, phase: 'preview' | 'apply',
  input: unknown, keyring: PromotionAcceptanceKeyring | undefined, read: (packages: Awaited<ReturnType<typeof readBundlePackages>>) => Promise<EditorSubscription[]>,
  exclusiveTax?: UsExclusiveQuoteBindings) {
  const request = bundleEditRequest.parse(input);
  const { subscriptionId, expectedTemplateVersion, action, bundleLineKey, choices, quoteAcceptance } = request;
  const owner = context.actor.customerRef;
  const identity = [subscriptionId, owner, expectedTemplateVersion, request, context.commandKey];
  if (phase === 'apply') {
    // A lost response must replay even after the catalogue, template or edit window changes.
    const previous = (await db.query(`SELECT payload->'templateVersion' AS version,
      payload->>'fingerprint'=encode(sha256(convert_to(jsonb_build_array($3::int,$4::jsonb)::text,'UTF8')),'hex') AS matches
      FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.bundle_template_changed'
      AND EXISTS(SELECT FROM public.subscriptions WHERE id=$1 AND client_id=$2) AND idempotency_key='bundle-edit:'||$5`, identity)).rows[0];
    if (previous) {
      if (!previous.matches) throw new Error('subscription_edit_idempotency_conflict');
      return { status: 'replayed', subscriptionId, action, templateVersion: previous.version };
    }
  }
  const packages = await readBundlePackages(db, [subscriptionId]);
  const state = (await read(packages)).find(item => item.subscriptionId === subscriptionId);
  if (!state?.canEditUpcomingPackage) throw new Error(state?.editBlockedReason ?? 'subscription_edit_window_closed');
  if (state.templateVersion !== expectedTemplateVersion) throw new Error('subscription_edit_stale_template');
  const pkg = packages.get(subscriptionId)?.bundle;
  const target = pkg?.cart.lines.find(item => item.lineKey === bundleLineKey)?.bundle;
  if (!pkg || !target?.choices || !pkg.bundles.some(b => b.lineKey === bundleLineKey && b.editable)) throw new Error('subscription_edit_bundle_not_allowed');
  target.choices = choices;
  const config = context.config;
  const classic = config.subscriptionOffers.classic;
  const minimum = await createPostgresPackageEditReadPort(db).readMinimumBaseUnits();
  if (resolvePolicyAuthority(config) !== 'database' && minimum !== classic.minimumBaseUnits) throw new Error('subscription_reprice_terms_not_admitted');
  // Reuse the quote's per-SKU aggregation with servicing terms. One-time extras
  // and checkout-only cadence and quantity restrictions belong to the initial order.
  const servicing = { ...config,
    offer: { ...config.offer, purchaseSelectionVersion: 2 as const, bundleSales: true, minUnits: minimum },
    quote: { ...config.quote, acquisition: { ...config.quote.acquisition, enabled: false } },
    subscriptionOffers: { ...config.subscriptionOffers,
      classic: { ...classic, minimumBaseUnits: minimum, checkoutDays: classic.days, checkoutMinimumBaseUnits: minimum } } };
  const service = createNativeQuoteService(db, installedAcquisitionPredecessors(), keyring, exclusiveTax);
  const observed = await service.quote({ cart: pkg.cart, acquisitionCapability: 'subscription-acquisition.v1' },
    { ...context, config: servicing,
      bundleEdit: { action, subscriptionId, expectedTemplateVersion, bundleLineKey, nextCycleAt: state.nextCycleAt } });
  const { quote } = observed.snapshot;
  for (const [key, prior] of pkg.bundleRefs) {
    if (!config.offer.bundleOffers?.some(card => card.nativeVersions?.includes(prior.bundleCode))) continue;
    const current = (quote.context as Partial<Template>)?.bundleAllocations?.find(part => part.bundleLineKey === key);
    if (!current || !sameBundleVersion(prior, current)) throw new Error('subscription_edit_bundle_not_allowed');
  }
  if (!observed.token || pkg.netFixed !== (quote.taxIncluded === false)) throw new Error('subscription_edit_price_context_missing');
  // A net-fixed substitution reviews only the agreed amount before destination tax.
  // Never authorize a repriced box or reuse tax from a prior delivery.
  if (pkg.netFixed && (quote.subtotalGross.amountMinor !== pkg.subtotal || quote.taxTotal.amountMinor !== 0)) {
    throw new Error('subscription_edit_price_context_missing');
  }
  if (quote.discounts.length || quote.totalGross.currency !== pkg.recurringTotal.currency
    || quote.totalGross.amountMinor !== pkg.total(quote.subtotalGross.amountMinor)) throw new Error('subscription_edit_price_context_missing');
  if (phase === 'preview') return { action, quoteAcceptance: observed.token, newTotal: quote.totalGross,
    subscriptionId, templateVersion: expectedTemplateVersion, effectiveCycleAt: state.nextCycleAt,
    currentTotal: pkg.recurringTotal, taxMinor: pkg.netFixed ? null : quote.taxTotal.amountMinor,
    shipping: { currentMinor: pkg.recurringTotal.amountMinor - pkg.subtotal,
      proposedMinor: quote.totalGross.amountMinor - quote.subtotalGross.amountMinor } };
  service.verify(observed, { quoteAcceptance, expectedTotal: quote.totalGross });
  if (pkg.netFixed) assertActiveSubscriptionRepriceAllowed({
    pricingMode: 'net_fixed', actorKind: context.actor.operatorRef ? 'operator' : 'customer', hasFreshCustomerAcceptance: !!quoteAcceptance,
  });
  const draft = { ...quote, context: { ...quote.context, bundleEditRequest: request, bundleEditMinimumBaseUnits: minimum },
    totals: { subtotalGross: quote.subtotalGross, discountTotalGross: quote.discountTotalGross,
      shippingGross: quote.shippingGross, shippingDiscountGross: quote.shippingDiscountGross,
      totalGross: quote.totalGross, netTotal: quote.netTotal, taxTotal: quote.taxTotal } };
  const { rows } = await db.query('SELECT public.subscription_edit_bundle_template($1,$2,$3,$4,$5) AS result',
    [subscriptionId, owner, expectedTemplateVersion, draft, context.commandKey]);
  const result = rows[0]!.result as { templateVersion: number; replay: boolean };
  return { status: result.replay ? 'replayed' : 'applied', subscriptionId, action, templateVersion: result.templateVersion };
}
