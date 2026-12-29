import type { GroupEditPricing } from "./packageEditRead.js";
import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import { createHash } from "node:crypto";
import type { BundleLineRef } from "@openlup/core/bundle";
import type { PackageEditCurrentLine, PackageEditLine, PackageEditMoney, PackageEditQuote, PackageEditQuotePorts,
  PackageEditReadPort, PackageEditRequest } from "./packageEditContracts.js";

type Quote = Awaited<ReturnType<PackageEditQuotePorts["quotePort"]["createServerAuthoritativeQuote"]>>["quote"];
/** Content identity deliberately excludes observation time and all presentation facts. */
export function hashPackageEditQuote(quote: Quote): string {
  return createHash("sha256").update(JSON.stringify({ totalGross: quote.totalGross, subtotalGross: quote.subtotalGross,
    discountTotalGross: quote.discountTotalGross, lines: quote.lines.map(line => ({ sku: line.sku, quantity: line.quantity,
      unitPriceGross: line.unitPriceGross, lineSubtotalGross: line.lineSubtotalGross, pricingComponents: line.pricingComponents ?? [] })) })).digest("hex");
}
function value<T>(result: PromiseSettledResult<T>): T { if (result.status === "rejected") throw result.reason; return result.value; }
function sanitize(lines: PackageEditLine[], code: string): PackageEditLine[] {
  const result = lines.map(line => ({ variantId: String(line.variantId ?? ""), qty: Math.trunc(Number(line.qty)) }));
  if (result.some(line => !line.variantId || !Number.isInteger(line.qty) || line.qty <= 0)) throw new Error(code);
  if (new Set(result.map(line => line.variantId)).size !== result.length) throw new Error("subscription_reprice_duplicate_variant");
  return result;
}
const bundleLine = (line: PackageEditLine, isAddon: boolean): BundleLineRef => ({ ...line, isAddon });
/** The entire desired set is quoted verbatim. Cadence changes never resize quantities. */
export function createClassicPackageRepricer(deps: PackageEditQuotePorts & {
  readPort: PackageEditReadPort;
  /** Only the standalone quote may retain an existing above-limit cadence on an unchanged nominal plan. */
  allowHistoricalCadence?: (terms: { subscriptionId: string; nominalPlanDays: number; cadenceDays: number }) => boolean;
}) {
  return buildRepricer(deps, undefined, deps.allowHistoricalCadence);
}
export function classicPackageRepricer(deps: Parameters<typeof createClassicPackageRepricer>[0], group?: GroupEditPricing) {
  return buildRepricer(deps, group);
}
function buildRepricer(deps: PackageEditQuotePorts & { readPort: PackageEditReadPort }, group?: GroupEditPricing,
  allowHistoricalCadence?: Parameters<typeof createClassicPackageRepricer>[0]["allowHistoricalCadence"]) {
  const { readPort, constraintMapper, compositionRulesPort, quotePort, quoteCatalogReadPort } = deps;
  async function quoteLines(skus: ReadonlyMap<string, string>, cadenceDays: number, compositionConstraint: Record<string, unknown> | null,
    lines: { variantId: string; qty: number; isAddon: boolean }[]) {
    return quotePort.createServerAuthoritativeQuote({ mode: "subscription", cadenceDays, compositionConstraint, promoCodes: [],
      lines: lines.map(line => {
        const sku = skus.get(line.variantId); if (!sku) throw new Error(`subscription_reprice_unknown_variant:${line.variantId}`);
        return { sku, quantity: line.qty, modeAtLine: "subscription", isAddon: line.isAddon };
      }) });
  }
  async function currentPrice(skus: ReadonlyMap<string, string>, cadence: number, constraint: Record<string, unknown> | null,
    lines: PackageEditCurrentLine[]): Promise<PackageEditMoney> {
    // Historical comparison prices come from retained billing facts rather than
    // submitting the old cadence to today's fresh-quote admission.
    const historical = cadence > MAX_CADENCE_DAYS;
    const sellable = historical ? [] : lines.filter(line => skus.has(line.variantId));
    const retired = historical ? lines : lines.filter(line => !skus.has(line.variantId));
    let frozen: PackageEditMoney | undefined;
    for (const line of retired) {
      const price = line.frozenLineSubtotalGross;
      if (!price || (frozen && frozen.currency !== price.currency)) throw new Error("subscription_reprice_current_package_unpriceable");
      frozen = { amountMinor: (frozen?.amountMinor ?? 0) + price.amountMinor, currency: price.currency };
    }
    if (!sellable.length) { if (!frozen) throw new Error("subscription_reprice_current_package_unpriceable"); return frozen; }
    const { quote } = await quoteLines(skus, cadence, constraint, sellable.map(line => ({ variantId: line.variantId, qty: line.quantity, isAddon: line.isAddon })));
    if (frozen && frozen.currency !== quote.totalGross.currency) throw new Error("subscription_reprice_current_package_unpriceable");
    return { ...quote.totalGross, amountMinor: quote.totalGross.amountMinor + (frozen?.amountMinor ?? 0) };
  }
  return { async quote(input: Pick<PackageEditRequest, "subscriptionId" | "planDays" | "base" | "addons">): Promise<PackageEditQuote> {
    const { planDays, subscriptionId } = input;
    if (!Number.isSafeInteger(planDays) || planDays < 1 || (planDays > MAX_CADENCE_DAYS && !allowHistoricalCadence)) {
      throw new Error("subscription_reprice_invalid_plan_length");
    }
    const reads = await Promise.allSettled([readPort.readSubscription(subscriptionId), readPort.readLines(subscriptionId)]);
    const subscription = value(reads[0]), current = value(reads[1]);
    const nominal = constraintMapper.nominalPlanDays(subscription.compositionConstraint) ?? subscription.cadenceDays;
    const cadenceDays = planDays === nominal ? subscription.cadenceDays : planDays;
    if (planDays > MAX_CADENCE_DAYS || cadenceDays > MAX_CADENCE_DAYS) {
      if (planDays !== nominal || !Number.isSafeInteger(cadenceDays) || cadenceDays <= MAX_CADENCE_DAYS ||
        allowHistoricalCadence?.({ subscriptionId, nominalPlanDays: planDays, cadenceDays }) !== true) {
        throw new Error("subscription_reprice_invalid_plan_length");
      }
    }
    const skus = new Map((await quoteCatalogReadPort.listQuoteCatalogItems()).filter(item => item.sellability.subscription).map(item => [item.variantId, item.skuCode]));
    if (!current.some(line => !line.isAddon)) throw new Error("subscription_reprice_no_base_lines");
    const base = sanitize(input.base, "subscription_reprice_invalid_base_mix"), addons = sanitize(input.addons ?? [], "subscription_reprice_invalid_addons");
    const validation = await compositionRulesPort.validateComposition({ coreLines: base.map(line => bundleLine(line, false)),
      addonLines: addons.map(line => bundleLine(line, true)), constraint: constraintMapper.toCore(subscription.compositionConstraint) });
    if (!validation.ok) throw new Error(validation.code);
    if (base.reduce((total, line) => total + line.qty, 0) < await readPort.readMinimumBaseUnits()) throw new Error("subscription_reprice_below_minimum_order_units");
    const normalized = await compositionRulesPort.resizeComposition({ coreLines: base.map(line => bundleLine(line, false)),
      constraint: constraintMapper.toCore(subscription.compositionConstraint), lever: { kind: "planLengthConstraint", value: planDays } });
    const constraint = normalized ? constraintMapper.fromCore(normalized.constraint) : subscription.compositionConstraint;
    const desired = [...base.map(line => bundleLine(line, false)), ...addons.map(line => bundleLine(line, true))];
    if (deps.admitSubscriptionTerms) {
      const resolve = (line: PackageEditLine) => {
        const sku = skus.get(line.variantId); if (!sku) throw new Error(`subscription_reprice_unknown_variant:${line.variantId}`);
        return { ...line, sku };
      };
      await deps.admitSubscriptionTerms({ subscriptionId, nominalPlanDays: planDays,
        cadenceDays, base: base.map(resolve), addons: addons.map(resolve) });
    }
    const quotes = await Promise.allSettled([group?.current ?? currentPrice(skus, subscription.cadenceDays, subscription.compositionConstraint, current),
      quoteLines(skus, cadenceDays, constraint, desired)]);
    const before = value(quotes[0]), products = value(quotes[1]).quote;
    const after = group ? { ...products, totalGross: group.total(products.subtotalGross) } : products;
    if (after.lines.length !== desired.length) throw new Error("subscription_reprice_line_count_mismatch");
    if (before.currency !== after.totalGross.currency) throw new Error("subscription_reprice_current_package_unpriceable");
    return { currentRecurringPrice: before, newRecurringPrice: after.totalGross,
      delta: { amountMinor: after.totalGross.amountMinor - before.amountMinor, currency: after.totalGross.currency }, quoteHash: hashPackageEditQuote(after),
      baseLines: base.map((line, index) => ({ ...line, quoteLine: after.lines[index] })),
      addonLines: addons.map((line, index) => ({ ...line, quoteLine: after.lines[base.length + index] })), cadenceDays,
      expectedTemplateVersion: subscription.templateVersion, compositionConstraint: constraint };
  } };
}
