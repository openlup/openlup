import type { SubscriptionTermsAdmission } from '@openlup/platform/subscriptions/contracts';
import { admitsTerms } from '../shared/subscription-offer.ts';
import { createPostgresCommerceQuoteCatalogReadPort } from '@openlup/platform/catalog';
import { readCheckoutRecoveryReminderSchedule, readCommerceReturnReasonsPolicy } from '@openlup/platform/commerce/server';
import { createPostgresCommercePriceAuthorityReadPort } from '@openlup/platform/commerce/server/postgres';
import { createCommercePriceAuthorityPort, createDbBackedCommerceQuotePort,
  type CreateQuoteRequest, type CommerceQuoteCatalogItem } from '@openlup/platform/pricing';
import { createPostgresStockAvailability, readRenewalStockProtectionPolicy } from '@openlup/platform/inventory';
import type { CompositionRulesPort } from '@openlup/core/bundle';
import { readSubscriptionRescheduleTimeZonePolicy, readSubscriptionRetrySchedulePolicy,
  type SizedCatalogFact, type SizedHostPorts, type SubscriptionQueryExecutor, type PackageEditConstraintMapper } from '@openlup/platform/subscriptions';
import { assertConfig, resolvePolicyAuthority, type StoreConfig } from '../shared/config.ts';
import { bindRecurringVariants, isRecord, starterQuoteCatalogMaxItems } from '../shared/offer.ts';
import type { EditorCandidate } from '../shared/subscription-edit.ts';
import { databaseTime } from './bundle-cards.ts';
import { readRecurringVariants } from './catalogue-storefront.ts';
import { documentDigest, editorProducts, demoIdentifier, verifyProductDocument, verifySizedProductDocument } from './editor-catalogue.ts';

export function editorQuotePorts(db: SubscriptionQueryExecutor, config: StoreConfig) {
  const quoteCatalogReadPort = createPostgresCommerceQuoteCatalogReadPort(db, { maxItems: starterQuoteCatalogMaxItems,
    verifyDocument: async (value,envelope) => verifyProductDocument(value,envelope,config.quote.document.schemaId) });
  const taxProfile = { included: true as const,country: config.market.country,category: config.purchase.tax.category,
    vatRateBps: config.purchase.tax.vatRateBps,legalBasis: config.purchase.tax.legalBasis };
  const quoteAt = (atTime: string) => createDbBackedCommerceQuotePort<CreateQuoteRequest,CommerceQuoteCatalogItem,Record<string, never>,{ mode: 'one_time' | 'subscription'; promoCodes: string[]; cadenceDays: number | null }>({
    quoteCatalogReadPort,isStrictD1Quote: true,commercePriceAuthorityPort: createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(db)),
    regionCode: config.market.country,currency: config.market.currency,taxProfile,supportedTaxProfiles: [taxProfile],hasPromotionCodePort: false,
    now: () => atTime,
    lineContext: () => ({}),quoteContext: request => () => ({ mode: request.mode,promoCodes: [],cadenceDays: request.cadenceDays ?? null }),
    resolveAutomaticQuotePromotions: async () => ({ discounts: [],codeRejections: [] }),
    applyPromotionCodesV2: async () => ({ discounts: [],codeRejections: [],codeRejectionDetails: [] }),
  });
  // The save stores this price without another catalogue check, so choose it at the database time.
  const quotePort: ReturnType<typeof quoteAt> = {
    createQuote: async (...input) => quoteAt(await databaseTime(db)).createQuote(...input),
    createServerAuthoritativeQuote: async (...input) => quoteAt(await databaseTime(db)).createServerAuthoritativeQuote(...input),
  };
  const constraintMapper: PackageEditConstraintMapper = {
    toCore: stored => ({ kind: 'starter:composition',version: 1,data: stored ?? {} }),
    fromCore: constraint => constraint.data,
    nominalPlanDays: stored => stored?.kind === 'plan_days' && Number.isSafeInteger(stored.value) ? Number(stored.value) : null,
  };
  const compositionRulesPort: CompositionRulesPort = {
    async validateComposition({ coreLines }) {
      const catalogue = await quoteCatalogReadPort.listQuoteCatalogItems();
      if (!coreLines.length || coreLines.some(line => !Number.isSafeInteger(line.qty) || line.qty < 1
        || !catalogue.some(item => item.variantId === line.variantId && !item.isAddon && item.sellability.subscription))) return { ok: false,code: 'subscription_reprice_non_base_variant' };
      return new Set(coreLines.map(line => line.variantId)).size !== coreLines.length
        ? { ok: false,code: 'subscription_reprice_duplicate_variant' } : { ok: true };
    },
    async resizeComposition({ coreLines,constraint,lever }) {
      if (lever.kind !== 'planLengthConstraint' || constraint.data.kind !== 'plan_days') return null;
      return { coreLines,constraint: { ...constraint,data: { ...constraint.data,value: lever.value } } };
    },
  };
  const admit = starterTermsAdmission(db, config, 'classic');
  // The editor recomputes these facts for fresh saves after the receipt lookup.
  const admitSubscriptionTerms: SubscriptionTermsAdmission = async terms => {
    await admit(terms);
    // Installed availability excludes protected renewals. Keeping or reducing
    // an existing quantity needs no extra units from that pool.
    const held = await db.query(`SELECT variant_id, sum(quantity) AS units FROM public.subscription_lines
      WHERE subscription_id=$1 GROUP BY variant_id`, [terms.subscriptionId]);
    const prior = new Map(held.rows.map(row => [String(row.variant_id), Number(row.units)]));
    const demand = new Map<string, number>();
    for (const line of [...terms.base, ...terms.addons]) {
      const increase = line.qty - (prior.get(line.variantId) ?? 0);
      if (increase > 0) demand.set(line.sku, increase);
    }
    if (!demand.size) return;
    const sourceKey = `starter-demo:${config.id}`, skus = [...demand.keys()];
    // Match the allocator's lock order. Availability needs a new statement
    // snapshot after waiting for another agreement to commit its demand.
    const locked = await db.query(`SELECT sku FROM public.fulfillment_stock_current
      WHERE source_key=$1 AND sku=ANY($2::text[])
        AND current_setting('transaction_isolation') IN ('read committed','read uncommitted')
      ORDER BY sku FOR UPDATE`, [sourceKey, skus]);
    if (locked.rows.length !== skus.length) throw new Error('subscription_edit_inventory_unavailable');
    const stock = await createPostgresStockAvailability(db, {
      sourceKey, now: () => new Date().toISOString(),
    }).readInstalled(skus);
    for (const [sku, quantity] of demand) {
      const reading = stock.get(sku);
      if (!reading || reading.stale || (reading.availableForNewPurchases ?? 0) < quantity)
        throw new Error('subscription_edit_inventory_unavailable');
    }
  };
  return { quoteCatalogReadPort,quotePort,constraintMapper,compositionRulesPort,admitSubscriptionTerms };
}

/** A seeded synthetic profile is shared by this demonstration's owned customer subjects.
 * Locking its installed row protects fact equality through the package's apply transaction. */
export function sizedHostPorts(config: StoreConfig, now: () => string, connection: SubscriptionQueryExecutor): Omit<SizedHostPorts, 'quotePort'> {
  const read = async (db: SubscriptionQueryExecutor, context: { subscriptionId: string; clientId: string }, lock = false) => {
    const row = (await db.query(`SELECT settings.value_text FROM public.commerce_settings settings
      WHERE settings.key=$1 AND EXISTS(SELECT 1 FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id
      WHERE s.id=$2::uuid AND s.client_id=$3::uuid) ${lock ? 'FOR UPDATE OF settings' : ''}`,
    [`starter_sized_subject:${config.id}`,context.subscriptionId,context.clientId])).rows[0];
    let value: unknown;
    try { value = JSON.parse(String(row?.value_text)); } catch { throw new Error('subscription_reprice_sized_subject_facts_unreadable'); }
    if (!isRecord(value) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1
      || !Number.isSafeInteger(value.dailyNeed) || Number(value.dailyNeed) < 1) throw new Error('subscription_reprice_sized_subject_facts_unreadable');
    const exclusions = Object.hasOwn(value,'currentExclusions') ? value.currentExclusions : value.inheritedExclusions;
    if (!Array.isArray(exclusions) || exclusions.some(key => typeof key !== 'string' || !key)) throw new Error('subscription_reprice_sized_subject_facts_unreadable');
    return { value,exclusions: exclusions as string[],dailyNeed: Number(value.dailyNeed) };
  };
  // Only the starter's own documents hold the portion facts, so a product published elsewhere stays out of the sized editor.
  const configuredIds = editorProducts(config).map(product => demoIdentifier(config,'sku',product.sku));
  const readCatalog = async (db: SubscriptionQueryExecutor,ids: string[] = configuredIds): Promise<SizedCatalogFact[]> => {
    const rows = (await db.query(`SELECT sku.id,sku.sku,sku.product_id,sku.is_addon,sku.status,sku.sellable_in_subscription,sku.net_weight_g,product.status AS product_status,
      product.current_document_revision_id,revision.document_payload,revision.digest FROM public.catalog_skus sku
      JOIN public.catalog_products product ON product.id=sku.product_id
      JOIN public.catalog_product_document_revisions revision ON revision.id=product.current_document_revision_id
      WHERE sku.id=ANY($1::uuid[]) ORDER BY sku.id`, [ids])).rows;
    const stock = await createPostgresStockAvailability(db, { sourceKey: `starter-demo:${config.id}`,now })
      .readInstalled(rows.map(row => String(row.sku)));
    return rows.map((row): SizedCatalogFact => {
      const variant = verifySizedProductDocument(row.document_payload,config.quote.document.schemaId, {
        skuId: row.id, sku: row.sku, productId: row.product_id, netWeightG: row.net_weight_g,
        documentRevisionId: row.current_document_revision_id, documentDigest: row.digest,
      });
      const availability = stock.get(String(row.sku));
      return { variantId: String(row.id).toLowerCase(),sku: String(row.sku),groupId: String(row.product_id),isAddon: row.is_addon === true,
        sellable: row.status === 'active' && row.product_status === 'active' && row.sellable_in_subscription === true,physicalSize: variant.physical.netWeightG,demandPerUnit: variant.demandPerUnit,
        documentRevisionId: String(row.current_document_revision_id),documentDigest: String(row.digest),verified: true,exclusions: [...variant.exclusions].sort(),
        sellableNow: availability?.stale ? 0 : availability?.availableForNewPurchases ?? null };
    });
  };
  return {
    admitSubscriptionTerms: starterTermsAdmission(connection,config,'sized'),
    async readFacts(db,context) { const facts = await read(db,context);
      return { subscriptionId: context.subscriptionId,clientId: context.clientId,subjectRef: `starter:${context.clientId}`,exclusions: facts.exclusions,snapshot: facts.value }; },
    async resolveOptInNeed(db,context) { const facts = await read(db,context); return { dailyNeed: facts.dailyNeed,snapshot: facts.value }; },
    async assertCurrentFacts(db,context,expected,need,catalogFacts) {
      const facts = await read(db,context,true);
      const current = { subscriptionId: context.subscriptionId,clientId: context.clientId,subjectRef: `starter:${context.clientId}`,
        exclusions: facts.exclusions,snapshot: facts.value };
      if (documentDigest(current) !== documentDigest(expected) || need !== null && documentDigest(need) !== documentDigest(facts.value)) {
        throw new Error('subscription_edit_invalid_subject_snapshot');
      }
      const ids = catalogFacts.map(fact => fact.variantId.toLowerCase()).sort();
      // Catalogue reads stay non-locking; concurrent publication remains the named fence limit.
      let catalog: SizedCatalogFact[];
      try { catalog = await readCatalog(db,ids); }
      catch { throw new Error('subscription_edit_invalid_subject_snapshot'); }
      if (documentDigest(catalog) !== documentDigest(catalogFacts)) throw new Error('subscription_edit_invalid_subject_snapshot');
    },
    readCatalog: db => readCatalog(db),
    // The demonstration intentionally supplies no demand-driven resize policy.
    proposePortion: async () => { throw new Error('starter_subscription_resize_unconfigured'); },
  };
}

async function readInstalledMinimumBaseUnits(db: SubscriptionQueryExecutor): Promise<number> {
  const raw = (await db.query("SELECT value_text FROM public.commerce_settings WHERE key='subscription_minimum_base_units'")).rows[0]?.value_text;
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/u.test(raw)) throw new Error('subscription_reprice_terms_not_admitted');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2147483647) throw new Error('subscription_reprice_terms_not_admitted');
  return parsed;
}

async function readInstalledSizedIntroPhase(db: SubscriptionQueryExecutor): Promise<{ fixedThroughCycle: number; graduationCycle: number }> {
  const raw = (await db.query("SELECT value_text FROM public.commerce_settings WHERE key='subscription_sized_intro_phase'")).rows[0]?.value_text;
  let parsed: unknown;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : undefined; } catch { throw new Error('subscription_edit_invalid_sized_configuration'); }
  if (!isRecord(parsed) || Object.keys(parsed).length !== 2
    || !Number.isSafeInteger(parsed.fixedThroughCycle) || Number(parsed.fixedThroughCycle) < 1 || Number(parsed.fixedThroughCycle) > 2147483647
    || !Number.isSafeInteger(parsed.graduationCycle) || Number(parsed.graduationCycle) < 1 || Number(parsed.graduationCycle) > 2147483647
    || Number(parsed.graduationCycle) <= Number(parsed.fixedThroughCycle)) {
    throw new Error('subscription_edit_invalid_sized_configuration');
  }
  return { fixedThroughCycle: Number(parsed.fixedThroughCycle), graduationCycle: Number(parsed.graduationCycle) };
}

/** Resolves sized edit policy, reading DB intro-phase and minimum-base-unit settings under `policyAuthority: 'database'`. */
export async function resolveSizedPolicy(db: SubscriptionQueryExecutor, config: StoreConfig) {
  const base = config.subscriptionEditing.sized;
  if (resolvePolicyAuthority(config) !== 'database') return base;
  const [intro, minimum] = await Promise.all([readInstalledSizedIntroPhase(db), readInstalledMinimumBaseUnits(db)]);
  return {
    ...base,
    ...intro,
    minimumCoreUnits: minimum,
    offer: { ...base.offer, minimumBaseUnits: minimum },
  };
}

function fallbackReasonLabel(code: string, locales: readonly string[]) {
  const text = code.replaceAll('_', ' ').replace(/^[a-z]/u, ch => ch.toUpperCase());
  const entries = [...new Set(['en', 'pl', ...locales])].map(locale => [locale, text] as const);
  return Object.fromEntries(entries) as StoreConfig['returns']['reasons'][number]['label'];
}

/** Overlays all seven installed database settings onto a StoreConfig when `policyAuthority: 'database'` is active. */
export async function resolveDatabasePolicyConfig(db: SubscriptionQueryExecutor, config: StoreConfig): Promise<StoreConfig> {
  if (resolvePolicyAuthority(config) !== 'database') return config;
  const [renewalProtection, checkoutRecoveryReminders, minimumBaseUnits, introPhase, rescheduleTimeZone, retrySchedule, returnReasons] = await Promise.all([
    readRenewalStockProtectionPolicy(db),
    readCheckoutRecoveryReminderSchedule(db),
    readInstalledMinimumBaseUnits(db),
    readInstalledSizedIntroPhase(db),
    readSubscriptionRescheduleTimeZonePolicy(db),
    readSubscriptionRetrySchedulePolicy(db),
    readCommerceReturnReasonsPolicy(db),
  ]);
  const existingLabels = new Map(config.returns.reasons.map(reason => [reason.code, reason.label]));
  const reasons = returnReasons.reasons.map(code => ({
    code,
    label: existingLabels.get(code) ?? fallbackReasonLabel(code, config.market.locales),
  }));
  const resolved: StoreConfig = {
    ...config,
    inventory: { ...config.inventory, renewalProtection },
    checkoutRecoveryReminders,
    market: { ...config.market, timezone: rescheduleTimeZone.timeZone },
    renewal: { ...config.renewal, retryBackoffHours: [...retrySchedule.backoffHours] },
    returns: { ...config.returns, reasons },
    subscriptionOffers: {
      classic: {
        ...config.subscriptionOffers.classic,
        checkoutMinimumBaseUnits: config.subscriptionOffers.classic.checkoutMinimumBaseUnits ?? config.subscriptionOffers.classic.minimumBaseUnits,
        minimumBaseUnits,
      },
      sized: { ...config.subscriptionOffers.sized, minimumBaseUnits },
    },
    subscriptionEditing: {
      ...config.subscriptionEditing,
      minimumBaseUnits,
      sized: {
        ...config.subscriptionEditing.sized,
        ...introPhase,
        minimumCoreUnits: minimumBaseUnits,
        offer: { ...config.subscriptionEditing.sized.offer, minimumBaseUnits },
      },
    },
  };
  assertConfig(resolved);
  return resolved;
}

/** A store can list a product that was already published, and that product keeps its own ID. Published variants are classic bases. */
export async function editorOffer(db: SubscriptionQueryExecutor, config: StoreConfig, mode: 'classic' | 'sized', skus: readonly string[]) {
  const seeds = editorProducts(config), seedSkus = new Set(seeds.map(item => item.sku));
  const published = mode === 'classic' && skus.some(sku => !seedSkus.has(sku))
    ? (await readRecurringVariants(db, config)).filter(item => !seedSkus.has(item.sku)) : [];
  const installed = new Map((await db.query('SELECT id, sku FROM public.catalog_skus WHERE sku=ANY($1::text[])', [[...seedSkus]]))
    .rows.map(row => [String(row.sku), String(row.id)]));
  const products = new Map<string, Pick<EditorCandidate,'variantId' | 'isAddon' | 'name' | 'minQuantity' | 'groupId'>>();
  for (const { sku, name, groupKey, isAddon, permittedPurchaseModes } of seeds) {
    const variantId = installed.get(sku);
    if (variantId && permittedPurchaseModes.includes('subscription'))
      products.set(sku, { variantId, name, groupId: groupKey, isAddon });
  }
  for (const { sku, variantId, name, minQuantity, productSlug } of published) {
    products.set(sku, { variantId, name, minQuantity, groupId: productSlug, isAddon: false });
  }
  const basePlan = bindRecurringVariants(config, published).subscriptionOffers[mode];
  const plan = resolvePolicyAuthority(config) === 'database'
    ? { ...basePlan, minimumBaseUnits: await readInstalledMinimumBaseUnits(db) }
    : basePlan;
  return { products, plan };
}

/** Effect-free admission of the full resulting set; completed receipts bypass it in the package. */
export function starterTermsAdmission(db: SubscriptionQueryExecutor, config: StoreConfig, mode: 'classic' | 'sized'): SubscriptionTermsAdmission {
  return async terms => {
    const { plan, products } = await editorOffer(db, config, mode, terms.base.map(line => line.sku));
    if (![terms.nominalPlanDays,terms.cadenceDays].every(days => admitsTerms(plan,days,terms.base,terms.addons))
      || [...terms.base,...terms.addons].some(line => {
        const product = products.get(line.sku);
        return !product || product.variantId !== line.variantId || product.isAddon !== terms.addons.includes(line);
      })) {
      throw new Error('subscription_reprice_terms_not_admitted');
    }
    if (resolvePolicyAuthority(config) !== 'database') {
      const installed = await readInstalledMinimumBaseUnits(db);
      if (installed !== config.subscriptionOffers.classic.minimumBaseUnits) throw new Error('subscription_reprice_terms_not_admitted');
    }
  };
}
