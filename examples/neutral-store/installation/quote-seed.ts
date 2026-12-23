import { assertNoAcquisitionCampaign } from '../host/acquisition-predecessors.ts';
import { AcquisitionTermsError } from '@openlup/platform/pricing';
import { starterDiagnostic } from '../shared/refusals.ts';
import { createHash } from 'node:crypto';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { digestSubscriptionPricePolicy, ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import type { StoreConfig } from '../shared/config.ts';
import { demoAcquisitionPromotion, demoBundlePromotion } from '../shared/quote-config.ts';
import type { DemonstrationInstallation } from './install.ts';
import { demoIdentifier, type buildDemoSeed } from '../owned/demo-seed.ts';

export const documentDigest = (value: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(value)).digest('hex');

export function usesExplicitBundlePrices(config: StoreConfig) {
  return config.offer.bundleOffers?.some(card => card.nativeVersions !== undefined) ?? false;
}

async function seedSubscriptionPolicy(config: StoreConfig, seed: ReturnType<typeof buildDemoSeed>, connection: DemonstrationInstallation['connection']) {
  if (usesExplicitBundlePrices(config)) {
    // Even expired history prevents the native reader from using explicit subscription prices.
    const { rows } = await connection.query(
      'SELECT 1 FROM public.subscription_price_policy_revisions WHERE price_list_id=$1 LIMIT 1',
      [seed.priceLists[0]!.id]);
    if (rows.length) throw starterDiagnostic('starter_policy_seed_conflict');
    return;
  }
  const policy = { id: demoIdentifier(config, 'subscription-policy', String(config.quote.policy.revisionNo)),
    revisionNo: config.quote.policy.revisionNo, priceListId: seed.priceLists[0]!.id,
    regionCode: config.market.country, currency: config.market.currency, channel: config.quote.policy.channel,
    effectiveFrom: new Date(config.quote.policy.effectiveFrom).toISOString(), effectiveTo: null,
    discountBps: config.offer.subscriptionDiscountBps, roundingQuantumMinor: config.offer.subscriptionRoundingQuantumMinor,
    roundingRule: 'FLOOR_TO_QUANTUM' as const };
  const digest = await digestSubscriptionPricePolicy(policy);
  const history = (await connection.query(
    'SELECT id,digest,revision_no,effective_from,effective_to FROM public.subscription_price_policy_revisions WHERE price_list_id=$1 AND region_code=$2 AND currency=$3 AND channel=$4 ORDER BY revision_no ASC, id ASC FOR UPDATE',
    [policy.priceListId, policy.regionCode, policy.currency, policy.channel],
  )).rows;
  const latest = history.at(-1);
  if (latest) {
    const matchesLatest = latest.id === policy.id && latest.digest === digest && latest.effective_to == null;
    const validRotation = !matchesLatest
      && latest.revision_no !== undefined && latest.effective_from !== undefined
      && policy.revisionNo > Number(latest.revision_no)
      && Date.parse(policy.effectiveFrom) > Date.parse(new Date(latest.effective_from as string | Date).toISOString());
    if (!matchesLatest && !validRotation) throw starterDiagnostic('starter_policy_seed_conflict');
    if (validRotation) {
      await connection.query(
        'UPDATE public.subscription_price_policy_revisions SET effective_to=$1 WHERE id=$2 AND effective_to IS NULL',
        [policy.effectiveFrom, latest.id],
      );
    }
  }
  await connection.query(`INSERT INTO public.subscription_price_policy_revisions
    (id,revision_no,price_list_id,region_code,currency,channel,effective_from,effective_to,discount_bps,rounding_quantum_minor,rounding_rule,digest)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING`,
  [policy.id,policy.revisionNo,policy.priceListId,policy.regionCode,policy.currency,policy.channel,policy.effectiveFrom,null,
    policy.discountBps,policy.roundingQuantumMinor,policy.roundingRule,digest]);
  const saved = (await connection.query('SELECT digest FROM public.subscription_price_policy_revisions WHERE id=$1 FOR SHARE', [policy.id])).rows;
  if (saved.length !== 1 || saved[0]!.digest !== digest) throw starterDiagnostic('starter_policy_seed_conflict');
}

/** Install-only composition on the caller's existing transaction; rotates subscription price policy only when revisionNo and effectiveFrom strictly advance. */
export async function seedQuoteAuthority(config: StoreConfig, seed: ReturnType<typeof buildDemoSeed>, connection: DemonstrationInstallation['connection']) {
  await seedSubscriptionPolicy(config, seed, connection);
  for (const row of seed.documents) {
    const document = row.document;
    await connection.query(`INSERT INTO public.catalog_product_document_revisions
      (id,product_id,revision_no,schema_id,document_ref,document_payload,provenance,source_ref,digest)
      VALUES($1,$2,$3,$4,$5,$6,'{}',$7,$8) ON CONFLICT (id) DO NOTHING`,
    [row.id,row.productId,document.revisionNo,document.schemaVersion,
      `demo-document:${config.id}:${row.id}`,document,document.sourceRef,row.digest]);
    const existing = (await connection.query('SELECT digest FROM public.catalog_product_document_revisions WHERE id=$1 FOR SHARE', [row.id])).rows;
    if (existing.length !== 1 || existing[0]!.digest !== row.digest) throw starterDiagnostic('starter_document_seed_conflict');
    const primary = document.variants[0]!;
    const facts = (await connection.query(`SELECT p.primary_sku_id,p.current_document_revision_id,s.net_weight_g
      FROM public.catalog_products p JOIN public.catalog_skus s ON s.product_id=p.id WHERE p.id=$1 AND s.id=$2`, [row.productId,primary.skuId])).rows[0];
    if (!facts || (facts.primary_sku_id !== null && facts.primary_sku_id !== primary.skuId)
      || (facts.current_document_revision_id !== null && facts.current_document_revision_id !== row.id)
      || (facts.current_document_revision_id !== null && facts.net_weight_g !== primary.physical.netWeightG)) throw starterDiagnostic('starter_document_seed_conflict');
    await connection.query('UPDATE public.catalog_products SET primary_sku_id=$2,current_document_revision_id=$3 WHERE id=$1', [row.productId,primary.skuId,row.id]);
    for (const variant of document.variants) {
      await connection.query('UPDATE public.catalog_skus SET net_weight_g=$2 WHERE id=$1', [variant.skuId,variant.physical.netWeightG]);
      await connection.query(`INSERT INTO public.catalog_sku_identifiers
        (catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity,is_primary)
        VALUES($1,$2,'gtin',$3,'unit',1,true) ON CONFLICT DO NOTHING`, [variant.skuId,variant.physical.issuer,variant.physical.unitGtin]);
    }
  }
  const offer = config.quote.acquisition;
  const definition = demoAcquisitionPromotion(config.id, config.market.country, offer, ACQUISITION_TERMS_CAPABILITY);
  const bundle = demoBundlePromotion(config.id, config.market.country, seed.priceLists[0]!.valid_from);
  try {
    await assertNoAcquisitionCampaign(connection, config);
  } catch (error) {
    if (error instanceof AcquisitionTermsError) throw starterDiagnostic('starter_promotion_seed_conflict');
    throw error;
  }
  const promotionsToSeed: Array<readonly [Record<string, unknown>, boolean]> = [
    ...(offer.enabled ? [[definition, true] as const] : []),
    ...(config.soleStore ? [] : [[bundle, true] as const]),
  ];
  for (const [expected, active] of promotionsToSeed) {
    await connection.query(`INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active)
      VALUES($1,$2,$3) ON CONFLICT (promotion_id) DO NOTHING`, [expected.id,expected,active]);
    const { rows } = await connection.query('SELECT definition,active FROM public.commerce_promotion_definitions WHERE promotion_id=$1 FOR SHARE', [expected.id]);
    if (expected === definition && rows.length === 1) {
      const approved = await connection.query(`SELECT public.commerce_promotion_schedule_managed(
        d.promotion_id,d.revision,d.definition,d.active) AS managed,
        (d.definition - ARRAY['status','valid_from','valid_to'] #- '{applies_to_payload,acquisitionTerms,revision}')
          = ($2::jsonb - ARRAY['status','valid_from','valid_to'] #- '{applies_to_payload,acquisitionTerms,revision}') AS same_terms
        FROM public.commerce_promotion_definitions d WHERE d.promotion_id=$1`, [expected.id,expected]);
      const row = approved.rows[0];
      if (row?.managed === true && row.same_terms === true) continue;
      if (row?.managed !== null) throw starterDiagnostic('starter_promotion_seed_conflict');
    }
    if (rows.length !== 1 || rows[0]!.active !== active
      || canonicalCatalogDraftJson(rows[0]!.definition) !== canonicalCatalogDraftJson(expected)) throw starterDiagnostic('starter_promotion_seed_conflict');
  }
}
