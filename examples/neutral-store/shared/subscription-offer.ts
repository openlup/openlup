import { starterDiagnostic } from './refusals.ts';
import { MAX_CADENCE_DAYS } from '@openlup/core/subscription/limits';
import { contains, choices, maximum, range, type Numbers } from './policy.ts';
export { set, range, contains, choices, maximum, type Numbers } from './policy.ts';

// Mirror checkoutCommandSchemas.ts's private transport bounds for startup validation.
export const MAX_CHECKOUT_LINE_QUANTITY = 99;
export const MAX_CHECKOUT_LINES = 50;

/** A store sells a purchase mode when at least one product permits it. */
export const sellsMode = (config: { readonly offer: { readonly products: readonly { readonly permittedPurchaseModes: readonly string[] }[] } },
  mode: string) => config.offer.products.some(product => product.permittedPurchaseModes.includes(mode));
export const soldModes = (config: Parameters<typeof sellsMode>[0]) => (['one_time', 'subscription'] as const).filter(mode => sellsMode(config, mode));

export interface SubscriptionOffer {
  days: Numbers;
  checkoutDays?: Numbers;
  preferredDays?: Numbers;
  checkoutMinimumBaseUnits?: number;
  defaultDays: number;
  minimumBaseUnits: number;
  maximumUnits: number;
  maximumBaseLines: number;
  maximumAddonLines: number;
  bySku: Readonly<Record<string, readonly { days: Numbers; quantities: Numbers }[]>>;
}
/** An explicit second membership opts a published base SKU into the installed classic rules. */
export const recurringTemplateVersion = 'starter-classic-v1';
export function recurringTemplateRule(plan: SubscriptionOffer, minQuantity: number) {
  if (!Number.isInteger(minQuantity) || minQuantity < 1 || minQuantity > Math.min(plan.maximumUnits, MAX_CHECKOUT_LINE_QUANTITY)) return;
  return { days: plan.days, quantities: range(minQuantity, MAX_CHECKOUT_LINE_QUANTITY, 1) };
}

export type SubscriptionOffers = { classic: SubscriptionOffer; sized: SubscriptionOffer };
export function quantityChoices(offer: SubscriptionOffer, sku: string, days: number): number[] {
  if (!contains(offer.days,days)) return [];
  return [...new Set((Object.hasOwn(offer.bySku,sku) ? offer.bySku[sku]! : [])
    .filter(rule => contains(rule.days,days)).flatMap(rule => choices(rule.quantities)))].sort((a,b) => a-b);
}
export function admitsLine(offer: SubscriptionOffer, sku: string, days: number, quantity: number): boolean {
  return contains(offer.days,days) && Object.hasOwn(offer.bySku,sku) && offer.bySku[sku]!.some(rule => contains(rule.days,days) && contains(rule.quantities,quantity));
}
type CartLine = { sku: string; quantity: number };
/**
 * The smallest cart checkout accepts in a purchase mode: one product where possible, at the default cadence where
 * possible. Only a minimum that no single product reaches takes several products. Undefined when no cart reaches it.
 */
export function minimumCart(
  { products, minUnits, maxUnits, cadenceDays, defaultCadenceDays }: { readonly minUnits: number; readonly maxUnits: number;
    readonly products: readonly { readonly sku: string; readonly permittedPurchaseModes: readonly string[] }[];
    readonly cadenceDays: readonly number[]; readonly defaultCadenceDays: number },
  classic: SubscriptionOffer | undefined, mode: 'one_time' | 'subscription',
): { cadence: number | null; lines: readonly CartLine[] } | undefined {
  const plan = mode === 'subscription' ? classic : undefined;
  if (mode === 'subscription' && !plan) return;
  const least = plan ? Math.max(minUnits, plan.checkoutMinimumBaseUnits ?? plan.minimumBaseUnits) : minUnits;
  const most = Math.min(maxUnits, plan?.maximumUnits ?? Infinity);
  const maximumLines = Math.min(MAX_CHECKOUT_LINES, plan?.maximumBaseLines ?? Infinity);
  const skus = products.filter(product => product.permittedPurchaseModes.includes(mode)).map(product => product.sku);
  const cadences = plan ? [...new Set([defaultCadenceDays, ...cadenceDays, ...choices(plan.checkoutDays ?? plan.days)])].filter(days => contains(plan.checkoutDays ?? plan.days, days)) : [null];
  const quantities = (sku: string, cadence: number | null, from: number, to: number) =>
    Array.from({ length: Math.max(0, Math.min(to, MAX_CHECKOUT_LINE_QUANTITY) - from + 1) }, (_, index) => from + index)
      .filter(quantity => cadence === null || admitsLine(plan!, sku, cadence, quantity));
  for (const cadence of cadences) for (const sku of skus) {
    const [quantity] = quantities(sku, cadence, least, most);
    if (quantity !== undefined) return { cadence, lines: [{ sku, quantity }] };
  }
  if (least > Math.min(skus.length, maximumLines) * MAX_CHECKOUT_LINE_QUANTITY) return;
  for (const cadence of cadences) {
    // The fewest lines found for each number of units, one product at a time.
    const carts = new Map<number, readonly CartLine[]>([[0, []]]);
    for (const sku of skus) {
      if (carts.has(least)) break;
      const admitted = quantities(sku, cadence, 1, most);
      for (const [units, lines] of [...carts]) for (const quantity of admitted) {
        const total = units + quantity;
        if (total <= most && lines.length < maximumLines && lines.length + 1 < (carts.get(total)?.length ?? Infinity)) carts.set(total, [...lines, { sku, quantity }]);
      }
    }
    const reached = Math.min(...[...carts.keys()].filter(units => units >= least));
    if (Number.isFinite(reached)) return { cadence, lines: carts.get(reached)! };
  }
}
export function admitsTerms(offer: SubscriptionOffer, days: number,
  base: readonly { sku: string; qty: number }[], addons: readonly { sku: string; qty: number }[] = []): boolean {
  return contains(offer.days,days) && base.length > 0 && base.length <= offer.maximumBaseLines && addons.length <= offer.maximumAddonLines
    && base.reduce((sum,line) => sum+line.qty,0) >= offer.minimumBaseUnits
    && [...base,...addons].reduce((sum,line) => sum+line.qty,0) <= offer.maximumUnits
    && [...base,...addons].every(line => admitsLine(offer,line.sku,days,line.qty));
}
export function assertSubscriptionOffer(offer: SubscriptionOffer, skus: readonly string[]): void {
  const invalid = (cause: string) => { throw starterDiagnostic('starter_subscription_offer_invalid', new Error('starter_subscription_offer_invalid', { cause: `subscriptionOffers.<mode>.${cause}` })); };
  const integerRule = 'integers from 1 through 2147483647';
  const positive = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
  const numbers = (domain: Numbers, path: string) => {
    if (!domain || (domain.kind !== 'set' && domain.kind !== 'range')) return invalid(`${path}: a set or range is required`);
    if (domain.kind === 'set') {
      if (!domain.values.length || !domain.values.every(positive) || new Set(domain.values).size !== domain.values.length) {
        invalid(`${path}: a nonempty set of distinct ${integerRule}`);
      }
    } else if (![domain.min,domain.max,domain.step].every(positive) || domain.max < domain.min) {
      invalid(`${path}: min, max and step must be ${integerRule}, with max at least min`);
    }
  };
  numbers(offer.days, 'days');
  if (maximum(offer.days) > MAX_CADENCE_DAYS) invalid(`days: maximum is ${MAX_CADENCE_DAYS}`);
  for (const path of ['checkoutDays', 'preferredDays'] as const) {
    const domain = offer[path];
    if (!domain) continue;
    numbers(domain, path);
    if (maximum(domain) > maximum(offer.days)) invalid(`${path}: maximum cannot exceed the maximum in days`);
    if (choices(domain).some(day => !contains(offer.days,day))) invalid(`${path}: every cadence must be in days`);
  }
  if (offer.checkoutMinimumBaseUnits !== undefined && !positive(offer.checkoutMinimumBaseUnits)) {
    invalid(`checkoutMinimumBaseUnits: use an integer from 1 through 2147483647`);
  }
  if (!contains(offer.days,offer.defaultDays) || !contains(offer.checkoutDays ?? offer.days,offer.defaultDays)) {
    invalid('defaultDays: use a cadence in days and in checkoutDays when supplied');
  }
  for (const path of ['minimumBaseUnits', 'maximumUnits', 'maximumBaseLines', 'maximumAddonLines'] as const) {
    if (!positive(offer[path])) invalid(`${path}: use an integer from 1 through 2147483647`);
  }
  if (offer.maximumUnits < offer.minimumBaseUnits) invalid('maximumUnits: must be at least minimumBaseUnits');
  if (offer.maximumBaseLines + offer.maximumAddonLines > MAX_CHECKOUT_LINES) {
    throw starterDiagnostic('starter_lines_above_representation');
  }
  for (const [sku,rules] of Object.entries(offer.bySku)) {
    const path = `bySku.${sku}`;
    if (!skus.includes(sku)) invalid(`${path}: SKU must be in the editor catalogue`);
    if (!rules.length) invalid(`${path}: at least one rule is required`);
    const seen = new Set<number>();
    let index = 0;
    for (const rule of rules) {
      const days = `${path}.${index}.days`;
      numbers(rule.days, days);
      numbers(rule.quantities, `${path}.${index}.quantities`);
      if (maximum(rule.days) > maximum(offer.days)) invalid(`${days}: maximum cannot exceed the maximum in days`);
      if (maximum(rule.quantities) > MAX_CHECKOUT_LINE_QUANTITY) throw starterDiagnostic('starter_units_above_representation');
      for (const day of choices(rule.days)) {
        if (!contains(offer.days,day)) invalid(`${days}: every cadence must be in days`);
        if (seen.has(day)) invalid(`${days}: cadence cannot repeat across rules for this SKU`);
        seen.add(day);
      }
      index += 1;
    }
  }
}
