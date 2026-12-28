import { z } from 'zod';
import type { StoreConfig } from './config.ts';
import { smallestCart } from './offer.ts';
import { refusal } from './refusals.ts';
import { minimumCart, soldModes } from './subscription-offer.ts';

/** The prices a store agreed, written by its owner. They never come from a quote of this store. */
export const commerceExpectationsPath = 'owned/commerce-expectations.json';

const amount = z.int().nonnegative();
const common = {
  id: z.string().min(1), sku: z.string().min(1), quantity: z.int().positive(),
  baseUnitMinor: amount, unitMinor: amount, shippingMinor: amount, taxMinor: amount, totalMinor: amount, discountMinor: amount,
  destination: z.strictObject({ country: z.string(), subdivisionCode: z.string(), city: z.string(),
    postalCode: z.string(), line1: z.string() }).optional(),
};
const profileSchema = z.strictObject({
  offerRevision: z.int().positive(), asOf: z.iso.datetime(), currency: z.string().length(3),
  cases: z.array(z.discriminatedUnion('mode', [
    z.strictObject({ ...common, mode: z.literal('one_time'), cadenceDays: z.null() }),
    z.strictObject({ ...common, mode: z.literal('subscription'), cadenceDays: z.int().positive(),
      nextTotalMinor: amount, regularTotalMinor: amount }),
  ])).min(1),
});
const expectations = z.strictObject({ schemaVersion: z.literal(1), profiles: z.record(z.string(), z.unknown()) });
export type CommerceProfile = z.output<typeof profileSchema>;
export type CommerceCase = CommerceProfile['cases'][number];

export interface PriceEvidenceQueryClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

export interface BasePriceEvidenceInput {
  configuration: string;
  sku: string;
  mode: 'one_time' | 'subscription';
  quantity: number;
  variantId: string;
  priceListId: string;
  basePriceEntryId: string;
  storeMarker: string;
  country: string;
  currency: string;
  channel: string;
  reprice?: boolean;
}

/**
 * A profile with one case for every purchase mode the store sells. The configuration supplies what the owner already
 * declared. Every amount that a quote computes is null, and null is refused, so that the owner writes it.
 */
export function commerceProfileToFill(config: StoreConfig) {
  const { offer, market, purchase, quote, subscriptionOffers } = config;
  const cases = soldModes(config).map(mode => {
    const cart = minimumCart(offer, subscriptionOffers.classic, mode);
    const [least] = cart?.lines ?? [];
    const product = offer.products.find(item => item.sku === least?.sku) ?? offer.products.find(item => item.permittedPurchaseModes.includes(mode))!;
    const subscription = mode === 'subscription';
    return {
      id: `${product.slug}-${subscription ? 'subscription' : 'once'}`, mode, sku: product.sku,
      quantity: subscription ? least?.quantity ?? offer.minUnits : offer.minUnits,
      cadenceDays: subscription ? cart?.cadence ?? offer.defaultCadenceDays : null,
      baseUnitMinor: product.unitPrice.amountMinor, unitMinor: null, shippingMinor: null, discountMinor: null, taxMinor: null, totalMinor: null,
      ...(subscription ? { nextTotalMinor: null, regularTotalMinor: null } : {}),
      ...(purchase.taxBasis === 'tax_exclusive' ? { destination: { country: market.country,
        subdivisionCode: purchase.taxExclusive?.registeredSubdivisions[0] ?? 'NY', city: 'Example City', postalCode: '00000', line1: '1 Example Lane' } } : {}),
    };
  });
  return { offerRevision: quote.policy.revisionNo, asOf: quote.policy.effectiveFrom, currency: market.currency, cases };
}

/** The profile of this store, or a refusal that shows what to write. Reads no quote, database or host. */
export function readCommerceExpectations(source: string | undefined, config: StoreConfig): CommerceProfile {
  const { id } = config, at = `${commerceExpectationsPath}#/profiles/${id}`;
  const refuse = (code: string, path: string, observed: string, cause: string, fix: string) =>
    Object.assign(refusal(code, path, observed, cause, fix, 'Run ./lifecycle proof postgres --checkout.'), { message: `${code}: ${observed} ${fix}` });
  const profile = JSON.stringify(commerceProfileToFill(config));
  const write = 'Replace null in every field that ends in Minor with the amount in minor units that this store agreed to charge. Do not copy the amounts from a quote. In a one_time case, cadenceDays stays null.';
  if (source === undefined) throw refuse('commerce_expectations_missing', commerceExpectationsPath, 'The file does not exist.',
    'A checkout proof compares each quote with prices that the store owner wrote.',
    `Create the file with {"schemaVersion":1,"profiles":{${JSON.stringify(id)}:${profile}}}. ${write}`);
  let value: unknown;
  try { value = JSON.parse(source); } catch { /* The refusal below names the file. */ }
  const file = expectations.safeParse(value);
  if (!file.success) throw refuse('commerce_expectations_invalid', commerceExpectationsPath, value === undefined ? 'The file is not valid JSON.'
    : 'The file has other fields than schemaVersion 1 and profiles.', 'The proof reads one JSON object with a profile for each configuration.',
  `Use {"schemaVersion":1,"profiles":{${JSON.stringify(id)}:${profile}}}. ${write}`);
  const found = Object.hasOwn(file.data.profiles, id) ? file.data.profiles[id] : undefined;
  if (found === undefined) throw refuse('commerce_expectations_missing', at, `The file has no profile for ${id}.`,
    'A checkout proof compares each quote with prices that the store owner wrote.', `Add ${JSON.stringify(id)}:${profile} to profiles. ${write}`);
  const parsed = profileSchema.safeParse(found);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(issue => issue.path.join('.') || 'the profile'))];
    throw refuse('commerce_expectations_invalid', at, `These fields are missing or invalid: ${fields.join(', ')}.`,
      'Amounts are whole minor units. A null amount is one that nobody has written yet. cadenceDays is null for one_time and a number of days for subscription.', `Correct these fields. ${write}`);
  }
  const { cases, offerRevision, asOf } = parsed.data, { policy } = config.quote;
  if (offerRevision !== policy.revisionNo) throw refuse('stale_offer_revision', `${at}/offerRevision`, `The profile names revision ${offerRevision}. The store has revision ${policy.revisionNo}.`,
    'The expected prices belong to one revision of the price policy.', `Check every amount against the present policy, then set offerRevision to ${policy.revisionNo}.`);
  if (Date.parse(asOf) < Date.parse(policy.effectiveFrom)) throw refuse('stale_offer_clock', `${at}/asOf`, `The date is before ${policy.effectiveFrom}.`,
    'The policy of this store was not in effect on that date.', `Use a date from ${policy.effectiveFrom} on.`);
  if (new Set(cases.map(row => row.id)).size !== cases.length) throw refuse('duplicate_commerce_case', `${at}/cases`, 'Two cases have the same id.',
    'The proof reports each case by its id.', 'Give every case its own id.');
  const sold = soldModes(config), unsold = cases.find(row => !sold.includes(row.mode));
  if (unsold) throw refuse('commerce_expectations_mode_not_sold', `${at}/cases`, `Case ${unsold.id} expects a ${unsold.mode} price. No product permits ${unsold.mode}.`,
    'The store cannot quote a purchase mode that it does not sell.', `Remove the case, or permit ${unsold.mode} for a product.`);
  const absent = sold.filter(mode => !cases.some(row => row.mode === mode));
  if (absent.length) throw refuse('commerce_expectations_missing', `${at}/cases`, `The profile has no ${absent.join(' and no ')} case.`,
    'Each purchase mode that the store sells needs an agreed price.',
    `Add ${commerceProfileToFill(config).cases.filter(row => absent.includes(row.mode)).map(row => JSON.stringify(row)).join(' and ')} to cases. ${write}`);
  if (sold.includes('one_time') && !cases.some(row => row.mode === 'one_time' && row.quantity === config.offer.minUnits)) {
    throw refuse('commerce_minimum_one_time_required', `${at}/cases`, `No one_time case has quantity ${config.offer.minUnits}.`,
      'The product page shows the price of the smallest one-time purchase, and the proof compares it.', `Add a one_time case with quantity ${config.offer.minUnits}.`);
  }
  const homeless = config.purchase.taxBasis === 'tax_exclusive' && cases.find(row => !row.destination);
  if (homeless) throw refuse('destination_required', `${at}/cases`, `Case ${homeless.id} has no destination.`,
    'This store adds tax by destination.', `Add destination with ${JSON.stringify(commerceProfileToFill(config).cases[0]!.destination)}, or another fictional address.`);
  return parsed.data;
}

/**
 * Whether a fresh product page displays this case's unit price before a shopper selects a cart.
 * Products that permit one-time sales display the one-time minimum; subscription-only products
 * display the smallest single-product subscription offer.
 */
export function checksProductScreenPrice(config: StoreConfig, row: CommerceCase): boolean {
  if (row.mode === 'one_time') return row.quantity === config.offer.minUnits;
  const product = config.offer.products.find(item => item.sku === row.sku);
  if (!product || product.permittedPurchaseModes.includes('one_time')) return false;
  const smallest = smallestCart(config, product, 'subscription');
  return smallest.ok && smallest.cart.lines.length === 1
    && smallest.cart.lines[0]!.sku === row.sku
    && smallest.cart.lines[0]!.quantity === row.quantity
    && smallest.cart.cadenceDays === row.cadenceDays;
}

/**
 * Observe the effective undiscounted base price entry and active subscription policy revision.
 * The installer always seeds the undiscounted base price under `mode='one_time'` (keyed by
 * `${sku}:one_time`), even for subscription-only SKUs, and both tax-inclusive and tax-exclusive
 * subscription quotes derive `unitMinor` from that base entry plus the policy revision.
 * When `reprice` is true, the mutation runs strictly inside an uncommitted transaction that is
 * always rolled back in `finally`.
 */
export async function observeBasePriceEvidence(db: PriceEvidenceQueryClient, input: BasePriceEvidenceInput) {
  const reprice = input.reprice === true;
  let inTransaction = false;
  try {
    if (reprice) {
      // Only mutate the disposable store inside this connection's uncommitted transaction.
      await db.query('BEGIN');
      inTransaction = true;
      const result = await db.query(`UPDATE public.price_entries SET unit_price_minor=unit_price_minor+1
        WHERE id=$1 AND active AND mode='one_time'
        AND shobj_description((SELECT oid FROM pg_database WHERE datname=current_database()),'pg_database')=$2`,
      [input.basePriceEntryId, input.storeMarker]);
      if (result.rowCount !== 1) throw new Error('proof_demo_price_required');
    }
    const { rows } = await db.query(
      `SELECT e.id, e.price_list_id, e.unit_price_minor, e.amount_kind, e.min_qty, e.valid_from, e.valid_to,
                p.digest AS policy_digest, p.revision_no
         FROM public.price_entries e
         JOIN public.subscription_price_policy_revisions p ON p.price_list_id=e.price_list_id
         WHERE e.variant_id=$1 AND e.price_list_id=$2 AND e.mode='one_time' AND e.min_qty <= $3 AND e.active
         AND e.valid_from <= statement_timestamp() AND (e.valid_to IS NULL OR e.valid_to > statement_timestamp())
         AND p.region_code=$4 AND p.currency=$5 AND p.channel=$6 AND p.effective_from <= statement_timestamp()
         AND (p.effective_to IS NULL OR p.effective_to > statement_timestamp())
         ORDER BY e.min_qty DESC, e.valid_from DESC, e.id LIMIT 1`,
      [input.variantId, input.priceListId, input.quantity, input.country, input.currency, input.channel]);
    if (!rows[0]) throw new Error(`commerce_price_missing: ${input.configuration} ${input.sku} ${input.mode}`);
    return { baseUnitMinor: Number(rows[0].unit_price_minor), revision: Number(rows[0].revision_no), row: rows[0] };
  } finally {
    if (inTransaction) await db.query('ROLLBACK');
  }
}
