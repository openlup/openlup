import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { PromotionRow } from '@openlup/core/promo';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { createPostgresPromotionSchedule, type PromotionScheduleInput, type PromotionScheduleReview } from '@openlup/platform/promotions';
import type { benefitInput } from '../shared/operator-catalogue-operation-schemas.ts';
import { benefitRestriction, emptyCart } from '../shared/offer.ts';
import { installedAcquisitionPredecessors } from './acquisition-predecessors.ts';
import type { ActionContext } from './bindings.ts';
import { databaseTime } from './bundle-cards.ts';
import { createNativeQuoteService } from './quote-composition.ts';

export async function reviewBenefit(db: PgQueryExecutor, context: ActionContext, input: z.infer<typeof benefitInput>,
  onMissingReceipt: () => void) {
  const { config } = context;
  const { benefit, change, sku, quantity, coupon, reviewKey } = input;
  const intro = benefit === 'intro';
  if (benefitRestriction(config, benefit) || (reviewKey && reviewKey !== context.commandKey))
    return { ok: false as const, code: 'starter_input_invalid' };
  const writer = createPostgresPromotionSchedule(db);
  const command: PromotionScheduleInput = {
    promotionId: (intro ? 'demo-acquisition:' : 'coupon:') + config.id, action: change,
    ...(input.validFrom && input.validTo ? { validFrom: input.validFrom, validTo: input.validTo } : {}),
    ...(coupon && { coupon: { code: coupon.code, region: config.market.country, discountBps: coupon.percent * 100, limit: coupon.limit } }),
  };
  const receipt = ({ reviewKey, revision, active }: PromotionScheduleReview) =>
    ({ benefit, reviewKey, revision, active, applied: !!input.reviewKey });
  if (reviewKey) {
    const saved = await writer.replay(command, reviewKey);
    if (saved) return { ok: true as const, replayed: true, value: receipt(saved) };
    onMissingReceipt();
  }
  // Ask the owner for the prospective definition, then price a sample without signing a checkout.
  const proposal = await writer.preview(command, '0'.repeat(64));
  await db.query('RESET ROLE');
  const now = await databaseTime(db);
  // A benefit that starts later is priced at its start.
  const atTime = input.validFrom && Date.parse(input.validFrom) > Date.parse(now) ? new Date(input.validFrom).toISOString() : now;
  // Use the catalogue writer's per-list and SKU lock before reading the price.
  const lock = await db.query(`SELECT pg_advisory_xact_lock(hashtextextended(
    'catalog-price-setup:' || l.id::text || ':' || s.id::text,0))
    FROM public.price_lists l CROSS JOIN public.catalog_skus s WHERE s.sku=$1
      AND l.region_code=$2 AND l.currency=$3 AND l.status='active'
      AND l.valid_from<=$4 AND (l.valid_to IS NULL OR l.valid_to>$4)`, [sku,config.market.country,config.market.currency,atTime]);
  if (lock.rows.length !== 1) return { ok: false as const, code: 'starter_quote_refresh_required' };
  const selected = await context.resolveCheckoutCatalogue?.(config);
  if (selected && !selected.ok) return selected;
  const service = createNativeQuoteService(db, installedAcquisitionPredecessors());
  const observed = await service.quote({
    cart: { ...emptyCart(config), mode: intro ? 'subscription' : 'one_time',
      cadenceDays: intro ? config.offer.defaultCadenceDays : null, lines: [{ sku, quantity }] },
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, email: 'preview@example.invalid',
    ...(coupon && { promoCodes: [coupon.code] }),
  }, { ...context, ...(selected?.ok && { quoteProducts: selected.value.products }),
    actor: { ...context.actor, customerRef: null } }, undefined, atTime, undefined,
  { preview: proposal.definition as unknown as PromotionRow });
  const { projection, snapshot, terms } = observed;
  const facts = snapshot.quote.lines[0]?.catalogFacts;
  if (!facts || (intro && (terms?.sourcePromotionId === command.promotionId) !== proposal.active))
    return { ok: false as const, code: 'starter_quote_refresh_required' };
  const { atTime: _clock, ...basis } = facts;
  const sample = { sku, quantity, currency: projection.currency, baseMinor: facts.baseUnitAmountMinor,
    totalMinor: projection.totalMinor, nextMinor: projection.renewalSchedule?.nextTotalMinor ?? null,
    regularMinor: projection.renewalSchedule?.regularTotalMinor ?? null };
  const digest = createHash('sha256').update(canonicalCatalogDraftJson([basis, sample, proposal.definition])).digest('hex');
  await db.query('SET LOCAL ROLE authenticated');
  if (reviewKey) return { ok: true as const, value: receipt(await writer.apply(command, digest, reviewKey)) };
  const reviewed = await writer.preview(command, digest);
  if (canonicalCatalogDraftJson(reviewed.definition) !== canonicalCatalogDraftJson(proposal.definition))
    return { ok: false as const, code: 'starter_quote_refresh_required' };
  return { ok: true as const, value: { ...receipt(reviewed), sample } };
}
