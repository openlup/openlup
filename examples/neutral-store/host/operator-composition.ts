import { reviewBenefit } from './benefit.ts';
import { createHash } from 'node:crypto';
import { resolveThresholdShipping } from '@openlup/platform/shipping';
import { readPriceImpact } from './price-impact.ts';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import * as catalogueSchemas from '../shared/operator-catalogue-operation-schemas.ts';
import { customerInput, customerSearchInput } from '../shared/operator-operation-schemas.ts';
import { z } from 'zod';
import { clearTimeout, setTimeout } from 'node:timers';
import type { Pool } from 'pg';
import { createPostgresStockAvailability } from '@openlup/platform/inventory';
import { createPostgresCustomerSupportJourneyPort } from '@openlup/platform/account-support/postgres';
import { BundleCatalogReadError, createPostgresBundleCatalogStore, createPostgresBundleAdminWriteStore,
  createPostgresCatalogDraftStoreV4, createCatalogDraftHandlerV4, createCatalogCandidateServiceWithPublication, CatalogCandidateError, BundleRpcError,
  buildCatalogReleaseDraftV3, evaluateBundleComposition, createPostgresCatalogPublicationCommands, createPostgresCatalogPublicationReads, nativeCatalogPublication,
  type CatalogHeadRef, type CatalogPublicationCommand, type CatalogPublicationFailure, type CatalogDraftPayloadV3, type CatalogProductTypeRef } from '@openlup/platform/catalog';
import { reviewedBox } from './box-command.ts';
import type { PgGatewayClient, PgQueryExecutor, PostgresRoleFreeTransactionLane } from '@openlup/platform/data';
import { assertSubscriptionPricePolicyDigest, createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore,
  deriveSubscriptionUnitPrice } from '@openlup/platform/pricing';
import { installationFinding } from '../shared/refusals.ts';
import { isRecord } from '../shared/offer.ts';
import { neverFreeFromMinor } from '../shared/offer-estimate.ts';
import { additionSource, buildProduct, productDraftSummary, readProductForm, successorDraft } from './catalogue-form.ts';
import { verifyStarterMedia } from './catalogue-media.ts';
import type { ActionBinding, ActionContext, ApplicationBindings } from './bindings.ts';
import { missingPackBuild, starterCatalogue, starterCatalogueType } from './editor-catalogue.ts';
import { demonstrationMarkerQuery, storeMarker } from './demonstration-marker.ts';
import { catalogueFailedJobFilter } from './catalogue-readiness-jobs.ts';

const refused = (code: string) => ({ ok: false as const, code });
const success = (value: unknown) => ({ ok: true as const, value });
function publicationRefused({ reason: code, message, path, subject }: CatalogPublicationFailure, failedJobs?: string[]) {
  return { ...refused(code), ...(message === undefined ? {} : { message }), ...(path === undefined ? {} : { path }),
    ...(subject === undefined ? {} : { subject }),
    ...(code === 'publication_price_readiness' && subject !== undefined ? { reason: subject } : {}),
    ...(path === undefined ? {} : { issues: [{ code, path, message, subject, ...(failedJobs?.length ? { failedJobs } : {}) }] }) };
}
function invalidPublicationQuery() {
  try { nativeCatalogPublication.publicationRefuse('catalog_publication_query_invalid'); }
  catch (error) { return publicationRefused(nativeCatalogPublication.publicationReadFailure(error)); }
}

async function watchdogFailureEvidence(
  lane: PostgresRoleFreeTransactionLane<PgQueryExecutor>, filter: ReturnType<typeof catalogueFailedJobFilter>,
) {
  let deadline: NodeJS.Timeout | undefined;
  let expired = false;
  try {
    return await Promise.race([
      lane.run(async db => {
        if (expired) return;
        await db.query("SET LOCAL statement_timeout = '500ms'");
        await db.query("SET LOCAL lock_timeout = '500ms'");
        if (expired) return;
        const { rows } = await db.query(`SELECT r.metadata->'failedJobs' AS jobs FROM public.platform_job_controls c
          JOIN public.platform_job_runs r ON (r.id,r.job_name)=(c.last_run_id,c.job_name)
          WHERE c.job_name='platform-watchdog' AND c.enabled AND c.last_status='success'
            AND c.metadata->>'health'='degraded' AND c.metadata->'promotionReady'='false'::jsonb
            AND c.last_success_at BETWEEN statement_timestamp()-interval '6 hours' AND statement_timestamp()
            AND r.status='success' AND r.finished_at=c.last_success_at AND r.driver='scheduler'
            AND r.metadata->>'invocationSource'='starter-catalogue'`);
        const jobs = rows[0]?.jobs;
        return Array.isArray(jobs) && jobs.every(name => typeof name === 'string') ? filter(jobs) : [];
      }),
      new Promise<undefined>(resolve => {
        deadline = setTimeout(() => { expired = true; resolve(undefined); }, 500);
      }),
    ]);
  } catch { return undefined; }
  finally { clearTimeout(deadline); }
}
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const only = (payload: Record<string, unknown>, keys: string[]) =>
  Object.keys(payload).every(key => key === 'locale' || keys.includes(key));

type PublicationLane = PostgresRoleFreeTransactionLane<PgQueryExecutor>;
type OperatorTransaction = <T>(actorId: string, work: (db: PgQueryExecutor) => Promise<T>) => Promise<T>;

async function effectivePriceTarget(db: PgQueryExecutor, marketCurrency: string, lane: 'publication' | 'runtime' = 'publication') {
  // The runtime reads settlement settings directly. Only the publication lane can call the setup helpers.
  const settlement = lane === 'publication'
    ? 'region_code=public.catalog_price_setup_region_code() AND currency=public.catalog_price_setup_settlement_currency()'
    : `region_code=(SELECT value_text FROM public.commerce_settings WHERE key='settlement_region')
      AND currency=(SELECT value_text FROM public.commerce_settings WHERE key='settlement_currency')`;
  const { rows: [target, overlapping] } = await db.query(`WITH list AS (
      SELECT id, region_code, currency, amount_basis FROM public.price_lists
      WHERE ${settlement}
        AND status='active' AND valid_from<=statement_timestamp() AND (valid_to IS NULL OR valid_to>statement_timestamp())
      LIMIT 2
    ) SELECT l.id AS "priceListId", l.currency, l.amount_basis AS basis, p.policies FROM list l
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id',p.id,'revisionNo',p.revision_no,'priceListId',p.price_list_id,
        'regionCode',p.region_code,'currency',p.currency,'channel',p.channel,'digest',p.digest,
        'discountBps',p.discount_bps,'roundingQuantumMinor',p.rounding_quantum_minor,'roundingRule',p.rounding_rule,
        'effectiveFrom',to_char(p.effective_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'effectiveTo',to_char(p.effective_to AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'closedFromOpen',p.closed_from_open)) AS policies
      FROM public.subscription_price_policy_revisions p
      WHERE (p.price_list_id,p.region_code,p.currency)=(l.id,l.region_code,l.currency) AND p.channel='D2C'
        AND p.effective_from<=statement_timestamp() AND (p.effective_to IS NULL OR p.effective_to>statement_timestamp())
    ) p`);
  if (overlapping) return refused('active_price_list_ambiguous');
  const priceListId = catalogueSchemas.publicationProductId.safeParse(target?.priceListId).data;
  if (!priceListId || typeof target?.currency !== 'string') return refused('price_list_not_active');
  if (target.currency !== marketCurrency) return refused('starter_catalogue_currency_mismatch');
  if (target.basis === 'tax_exclusive') return refused('catalog_price_setup_basis_mismatch');
  const revision = Array.isArray(target.policies) && target.policies.length === 1
    ? await assertSubscriptionPricePolicyDigest(target.policies[0]).catch(() => undefined) : undefined;
  if (!revision) return refused('starter_catalogue_d2c_policy_required');
  const policy = catalogueSchemas.pricePolicy.parse({ ...revision, revisionId: revision.id });
  return { ok: true as const, priceListId, currency: target.currency, policy };
}

type PublishInput = Extract<z.output<typeof catalogueSchemas.publishInput>, { action: 'publish' }>;

async function activationRefusal(stock: PgQueryExecutor, db: PgQueryExecutor, context: ActionContext,
  sku: string, variantId: string, price: NonNullable<PublishInput['price']>) {
  const sourceKey = `starter-demo:${context.config.id}`;
  // Never wait on a warehouse writer while the other transaction holds catalogue locks.
  const locked = await stock.query(`SELECT sku FROM public.fulfillment_stock_current
    WHERE source_key=$1 AND sku=$2 FOR SHARE NOWAIT`, [sourceKey, sku]);
  if (!locked.rows.length) return refused('operator_stock_unavailable');
  const { rows: [entry, duplicate] } = await db.query(`SELECT locked.*, EXISTS (
    SELECT 1 FROM public.price_entries WHERE variant_id=$1 AND price_list_id=$2
      AND mode='one_time' AND min_qty=1 AND active AND valid_from>statement_timestamp()
      AND (valid_to IS NULL OR valid_to>statement_timestamp())) AS pending
    FROM public.catalog_publication_lock_effective_base_price($1,$2) locked`, [variantId, price.priceListId]);
  if (duplicate || entry?.pending !== false || entry.id !== price.entryId || entry.unit_price_minor !== price.unitPriceMinor)
    return refused('expected_state_mismatch');
  const availability = await createPostgresStockAvailability(stock, { sourceKey, now: () => new Date().toISOString() }).readInstalled([sku]);
  const row = availability.get(sku);
  if (!row || row.catalogSkuId !== variantId || row.source === 'missing' || row.stale || (row.availableForNewPurchases ?? 0) <= 0)
    return refused('operator_stock_unavailable');
  const target = await effectivePriceTarget(db, context.config.market.currency);
  if (!target.ok) return target;
  if (target.priceListId !== price.priceListId || target.policy.revisionId !== price.policyRevisionId)
    return refused('expected_state_mismatch');
}

type Policy = z.output<typeof catalogueSchemas.pricePolicy>;

export function comparePrice(base: number, policy: Policy, { config }: ActionContext) {
  const recurring = deriveSubscriptionUnitPrice(base, policy);
  const { freeShippingFromMinor, shippingMinor } = config.offer;
  // Shipping is constant above an explicit threshold, even if the two-unit subtotal exceeds int32.
  const shipping = (quantity: number) => freeShippingFromMinor === neverFreeFromMinor
    ? shippingMinor
    : resolveThresholdShipping({
      version: 'shipping-threshold.v1', currency: config.market.currency,
      flatMinor: shippingMinor, freeThresholdMinor: freeShippingFromMinor,
    }, Math.min(freeShippingFromMinor, recurring * quantity)).grossMinor;
  return { base, recurring, shipping28: shipping(1), shipping56: shipping(2) };
}

function priceReviewKey(actor: string, variant: string, list: string, entry: string, policy: Policy,
  before: number, after: number, population: string, context: ActionContext) {
  return createHash('sha256').update(JSON.stringify([actor, variant, list, entry, context.config.market.currency, policy,
    comparePrice(before, policy, context), comparePrice(after, policy, context), population])).digest('hex');
}

class PriceReviewRefusal extends Error {}

// Replay the native receipt before consulting mutable policy or agreement facts. A new
// write only commits if the predecessor, sales audience and reviewed agreements still match.
async function applyReviewedPrice(input: z.output<typeof catalogueSchemas.priceApplyInput>, context: ActionContext,
  actorId: string, asOperator: OperatorTransaction) {
  const { variantId, priceListId, expected, unitPriceMinor } = input;
  if (!expected?.entryId) return refused('expected_state_mismatch');
  const stale = new PriceReviewRefusal('expected_state_mismatch');
  const { currency } = context.config.market;
  try {
    return await asOperator(actorId, async db => {
      const handler = createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db),
        authorizeOperator: async () => ({ actorId }) });
      const result = await handler.apply({ variantId, priceListId, schemaVersion: 1, commandKey: context.commandKey,
        mode: 'one_time', minQty: 1, amountKind: 'gross', unitPriceMinor, expected }, context);
      // A malformed native receipt can mean SQL already wrote. Refuse only after rollback.
      if ('reason' in result) throw new PriceReviewRefusal(result.reason);
      if (result.outcome === 'replayed') return { ...success({ currency, ...result }), replayed: true };
      const preview = await handler.preview({ variantId, priceListId }, context);
      if ('reason' in preview || !preview.inGate || preview.current?.entryId !== result.receipt.current.entryId) throw stale;
      await db.query('RESET ROLE');
      const target = await effectivePriceTarget(db, currency, 'runtime');
      if (!target.ok) throw new PriceReviewRefusal(target.code);
      if (target.priceListId !== priceListId || target.policy.revisionId !== input.policyRevisionId
        || !deriveSubscriptionUnitPrice(unitPriceMinor, target.policy)) throw stale;
      const population = await readPriceImpact(db, variantId, currency);
      if (context.commandKey !== priceReviewKey(actorId, variantId, priceListId, expected.entryId, target.policy,
        expected.unitPriceMinor, unitPriceMinor, population.digest, context)) throw stale;
      return success({ currency, ...result });
    });
  } catch (error) {
    if (error instanceof PriceReviewRefusal) return refused(error.message);
    throw error;
  }
}

async function cataloguePrice(payload: Record<string, unknown>, context: ActionContext, actorId: string,
  lane: PublicationLane, asOperator?: OperatorTransaction): Promise<Awaited<ReturnType<ActionBinding>>> {
  const parsed = catalogueSchemas.priceAction.safeParse(payload);
  if (!parsed.success) return refused('starter_input_invalid');
  if (!asOperator) return refused('host_binding_required');
  const input = parsed.data;
  if (input.action === 'price-apply' && input.reviewed) return applyReviewedPrice(input, context, actorId, asOperator);
  const target = await lane.run(async db => {
    await db.query('SET TRANSACTION READ ONLY');
    return effectivePriceTarget(db, context.config.market.currency);
  });
  if (!target.ok) return target;
  const { priceListId, currency, policy } = target;
  if (input.action === 'price-target') return success({ actorId, priceListId, currency, policy });
  const query = { variantId: input.variantId, priceListId: input.priceListId };
  if (input.action === 'price-apply' && query.priceListId !== priceListId) return refused('price_list_not_active');
  return asOperator(actorId, async db => {
    const previewAt = input.action === 'price-preview'
      ? (await db.query('SELECT statement_timestamp()::text AS instant')).rows[0]?.instant : undefined;
    if (input.action === 'price-preview' && typeof previewAt !== 'string') return refused('price_setup_dependency_unavailable');
    const handler = createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db),
      authorizeOperator: async () => ({ actorId }) });
    const priceSetup = await handler.preview(input.action === 'price-preview' && input.unitPriceMinor !== undefined
      ? { ...query, unitPriceMinor: input.unitPriceMinor } : query, context);
    if ('reason' in priceSetup) return { ...refused(priceSetup.reason), ...(priceSetup.reasons && {
      issues: priceSetup.reasons.map(code => ({ code, path: 'basePrices' })),
    }) };
    if (input.action === 'price-preview') {
      // The actor preview is complete. Use the runtime's existing read grants on this transaction.
      await db.query('RESET ROLE');
      const { rows: [state] } = await db.query(`WITH lists AS (
        SELECT id, name FROM public.price_lists WHERE status='active' AND valid_from<=statement_timestamp()
          AND (valid_to IS NULL OR valid_to>statement_timestamp())
          AND region_code=(SELECT value_text FROM public.commerce_settings WHERE key='settlement_region')
          AND currency=(SELECT value_text FROM public.commerce_settings WHERE key='settlement_currency')
        LIMIT 2
      ) SELECT count(*) > 1 AS "listAmbiguous",
        count(*)=1 AND coalesce(bool_and(id=$2::uuid),false) AS "listEffective",
        max(name) FILTER (WHERE id=$2::uuid) AS "priceListName",
        EXISTS(SELECT 1 FROM public.price_entries WHERE variant_id=$1 AND price_list_id=$2
          AND mode='one_time' AND min_qty=1 AND active AND valid_from > $3::timestamptz
          AND (valid_to IS NULL OR valid_to > $3::timestamptz)) AS "hasPending" FROM lists`, [query.variantId, query.priceListId, previewAt]);
      if (!state) return refused('price_setup_dependency_unavailable');
      if (state.listAmbiguous) return refused('active_price_list_ambiguous');
      const response = { listEffective: state.listEffective,
        ...(input.productDetails && state.priceListName ? { priceListName: state.priceListName } : {}),
        currency, priceSetup: { ...priceSetup, hasPending: state.hasPending } };
      if (!input.impact) return success(response);
      const { digest, recurringMinimum, ...population } = await readPriceImpact(db, query.variantId, currency);
      const { rows: [scheduled] } = state.hasPending ? await db.query(`SELECT valid_from AS "validFrom",
        unit_price_minor AS "unitPriceMinor" FROM public.price_entries
        WHERE variant_id=$1 AND price_list_id=$2 AND mode='one_time' AND min_qty=1 AND active AND valid_from>$3
        AND (valid_to IS NULL OR valid_to>$3) ORDER BY valid_from,id LIMIT 1`,
      [query.variantId, query.priceListId, previewAt]) : { rows: [] };
      const { current, proposed, subscription } = priceSetup;
      const before = current && comparePrice(current.unitPriceMinor, policy, context);
      const after = proposed ? comparePrice(proposed.unitPriceMinor, policy, context) : null;
      const eligible = state.listEffective && !state.hasPending && priceSetup.inGate && priceSetup.currentCount === 1
        && subscription.kind === 'derived' && subscription.revisionId === policy.revisionId
        && proposed?.readiness.reasons.every(reason => priceSetup.readiness.reasons.includes(reason));
      const reviewKey = eligible && current && after && after.recurring > 0 && current.unitPriceMinor !== after.base
        ? priceReviewKey(actorId, query.variantId, priceListId, current.entryId, policy,
          current.unitPriceMinor, after.base, digest, context) : null;
      return success({ ...response, impact: { ...population, ...(input.productDetails && { recurringMinimum }),
        observedAt: new Date(String(previewAt)).toISOString(),
        scheduled: scheduled ? { validFrom: z.date().parse(scheduled.validFrom).toISOString(), unitPriceMinor: scheduled.unitPriceMinor } : null,
        before, after, reviewKey } });
    }
    if (typeof input.expected?.entryId === 'string' && priceSetup.inGate !== true)
      return refused('starter_catalogue_reprice_requires_active');
    const subscription = priceSetup.subscription;
    if (subscription.kind !== 'derived' || subscription.revisionId !== input.policyRevisionId)
      return refused('starter_catalogue_d2c_policy_required');
    if (deriveSubscriptionUnitPrice(input.unitPriceMinor, { ...subscription, roundingRule: 'FLOOR_TO_QUANTUM' }) <= 0)
      return refused('starter_catalogue_derived_price_zero');
    const result = await handler.apply({ ...query, schemaVersion: 1, commandKey: context.commandKey,
      mode: 'one_time', minQty: 1, amountKind: 'gross', unitPriceMinor: input.unitPriceMinor,
      expected: input.expected ?? { entryId: null, unitPriceMinor: null } }, context);
    if ('reason' in result) return { ...refused(result.reason), ...(result.reasons && {
      issues: result.reasons.map(code => ({ code, path: 'basePrices' })),
    }) };
    return { ...success({ currency, ...result }), ...(result.outcome === 'replayed' ? { replayed: true } : {}) };
  });
}

function publicationExample(type: CatalogProductTypeRef): CatalogDraftPayloadV3 {
  const title = 'Fictional item';
  return buildCatalogReleaseDraftV3({ namespace: 'starter', type: { key: type.key, version: type.version },
    slug: 'fictional-item', name: title, presentation: { title }, skus: [
      { code: 'STARTER-EXAMPLE', title, options: {}, netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '100', scale: 0 },
        identifiers: [{ scheme: 'gs1:gtin', issuer: 'starter:example', value: '5901234123457', packagingLevel: 'unit' }],
        sell: { oneTime: true, subscription: false } },
    ] }).release.payload;
}

/** Operator identity is established by native request authentication before dispatch. */
export function composeOperatorCapabilities(input: {
  executor: PgQueryExecutor; connectionString: string; publication?: PublicationLane | undefined;
  customerSupportPool?: Pool;
  boxCommands?: Pick<PostgresRoleFreeTransactionLane<PgGatewayClient>, 'run'>;
  asOperator?: OperatorTransaction;
  runtimeLane?: PublicationLane | undefined;
}):
Pick<ApplicationBindings, 'actions' | 'close'> {
  const catalogue = starterCatalogue();
  function registerBuildCheck(context: ActionContext, ref: unknown) {
    context.registerCatalogueBuildCheck?.(() => {
      const found = catalogue.lookupBuild(ref);
      return found.outcome === 'missing' ? installationFinding(missingPackBuild(found.pair, found.path)) : undefined;
    });
  }
  const current = catalogue.current;
  const installed = current && catalogue.readInstalled(current)?.type;
  const rulesVersionIssue = (version: number) => ({ path: 'product.type', code: 'type_not_installed',
    message: `rules version ${version} is not installed; run ./lifecycle up` });
  const catalog = createPostgresBundleCatalogStore(input.executor);
  const writer = createPostgresBundleAdminWriteStore({ connectionString: input.connectionString });
  const draftsFor = (db: PgQueryExecutor) => createCatalogDraftHandlerV4<ActionContext>({
    store: createPostgresCatalogDraftStoreV4(db),
    registry: catalogue.registry,
    authorizeOperator: async context => context.actor.operatorRef ? { actorId: context.actor.operatorRef } : null,
  });
  const drafts = draftsFor(input.executor);
  const actions: ApplicationBindings['actions'] = {};
  // Native request authentication has already verified the operator session and active admin membership.
  const authorizeHuman = async ({ actor }: ActionContext) => actor.operatorRef && actor.sessionToken
    ? { ok: true as const, userId: actor.operatorRef, role: 'admin', isMachineActor: false } : { ok: false as const };
  const publicationLane = input.publication;
  const commandsFor = (catalogPublicationOwner: Pick<PublicationLane, 'run'>) => createPostgresCatalogPublicationCommands({
    catalogPublicationOwner, authorizeHuman, registry: catalogue.registry,
    verifyMedia: (_db, claim) => verifyStarterMedia(claim),
  });
  const commands = publicationLane && commandsFor(publicationLane);
  const publication = input.publication && createPostgresCatalogPublicationReads({ transactions: input.publication, authorizeHuman });
  const filterFailedJobs = catalogueFailedJobFilter();
  if (publicationLane) actions['catalogue.demoTarget'] = (payload, context) => {
    if (!accountSchemas.demoTargetInput.safeParse(payload).success) return Promise.resolve(refused('starter_input_invalid'));
    return publicationLane.run(async db => {
      await db.query('SET TRANSACTION READ ONLY');
      await db.query("SET LOCAL statement_timeout = '1s'");
      const { rows: [result] } = await db.query(demonstrationMarkerQuery);
      return success({ marked: result?.marker === storeMarker(context.config), configurationId: context.config.id });
    });
  };
  if (commands && publication && publicationLane) actions['operator.catalogPublication'] = async (payload, context) => {
    const human = await authorizeHuman(context);
    if (!human.ok) return refused('operator_required');
    if (payload.action === 'benefit-preview' || payload.action === 'benefit-apply') {
      const parsed = catalogueSchemas.benefitInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.asOperator) return refused('host_binding_required');
      const applying = parsed.data.action === 'benefit-apply';
      let checkingReceipt = applying;
      let confirmed = false;
      try {
        return await input.asOperator(human.userId, async db => {
          const result = await reviewBenefit(db, context, parsed.data, () => { checkingReceipt = false; });
          confirmed = applying && result.ok;
          return result;
        });
      } catch (error) {
        // The gateway commits only after the callback returns. Keep the key
        // for a lost COMMIT reply or an unavailable lookup of a prior receipt.
        const refusedByWriter = error instanceof Error && 'code' in error
          && (error.code === 'P0001' || error.code === '42501');
        if (confirmed || (checkingReceipt && !refusedByWriter))
          return { ...refused('starter_dependency_unavailable'), status: 503 };
        return refused('starter_quote_refresh_required');
      }
    }
    if (typeof payload.action === 'string' && payload.action.startsWith('price-'))
      return cataloguePrice(payload, context, human.userId, publicationLane, input.asOperator);
    if (payload.action === 'approve' || payload.action === 'publish') {
      const { locale: _locale, ...command } = payload;
      if (Object.hasOwn(command, 'commandKey')) return refused('starter_input_invalid');
      const parsed = catalogueSchemas.publishInput.safeParse(payload);
      if (!parsed.success) return invalidPublicationQuery();
      const { locale: _requestLocale, ...raw } = parsed.data;
      let publisher = commands;
      let activationFailure: ReturnType<typeof refused> | undefined;
      const preparePublish = async (candidate: Extract<typeof raw, { action: 'publish' }>) => {
        const { price, ...request } = candidate;
        // A previous publication owns its result even if the price or stock changed since.
        const reader = await publication.authorize(context);
        if (!reader) return refused('operator_required');
        const receipt = await publication.receipt({ productId: request.productId, commandKey: context.commandKey }, reader);
        if ('reason' in receipt) return publicationRefused(receipt);
        if (receipt.outcome === 'found') return request;
        if (!request.expectedHead) return price ? refused('head_conflict') : request;
        // The saved payload determines the workflow. Native changes are optional assertions.
        const ref = /^v1:([^@]+)@([1-9][0-9]*)\//u.exec(request.candidateRef);
        const draftId = catalogueSchemas.publicationProductId.safeParse(ref?.[1]).data;
        if (!ref || !draftId) return refused('starter_input_invalid');
        const saved = await drafts.get({ draftId, revision: Number(ref[2]) }, context);
        if ('reason' in saved) return publicationRefused(saved);
        if (!saved.record) return refused('draft_not_found');
        const definition = catalogue.registry.resolve(saved.record.payload.product.type);
        const form = definition && readProductForm(definition, saved.record);
        if (!form?.ok || !form.value.saved || (form.value.saved.stage !== 'activate' && form.value.saved.stage !== 'restore'))
          return price ? refused('starter_input_invalid') : request;
        const [change] = request.changes;
        if (request.changes.length !== 1 || change?.state !== 'active' || !price || context.config.purchase.taxBasis === 'tax_exclusive')
          return refused('starter_catalogue_review_required');
        const exact = await publication.readbackV3(request.expectedHead, null);
        if ('reason' in exact) return publicationRefused(exact);
        const { variantId, expectedRevision } = change;
        const { fields, sourceRevision, skus } = form.value.saved;
        const sku = exact.items.find(row => row.reference.skuId === variantId);
        if (exact.product.id !== request.productId || exact.product.source.draftId !== draftId
          || exact.product.source.revision !== sourceRevision || exact.items.length !== skus.length || sku?.reference.skuId !== variantId
          || sku.reference.revision !== expectedRevision || sku.facts.code !== fields.sku || sku.facts.logisticsRef !== fields.logisticsRef)
          return refused('starter_catalogue_mapping_required');
        const runtime = input.runtimeLane;
        if (!runtime) return refused('host_binding_required');
        // Only the runtime can lock stock. Hold that row through the inner publication
        // commit. Native issuance already holds the price context and candidate locks.
        publisher = commandsFor({ run: work => runtime.run(stock => publicationLane.run(async db => {
          const result = await work(db);
          if (isRecord(result) && result.outcome === 'replayed') return result;
          activationFailure = await activationRefusal(stock, db, context, fields.sku, variantId, price);
          // Throw before the lane commits so the projection and receipt roll back together.
          if (activationFailure) throw new Error(activationFailure.code);
          return result;
        })) });
        return request;
      };
      const request = raw.action === 'approve' ? raw : await preparePublish(raw);
      if ('ok' in request) return request;
      const capability = await publisher.authorize(context);
      if (!capability) return refused('operator_required');
      const result = await publisher.execute({ ...request, commandKey: context.commandKey } satisfies CatalogPublicationCommand, capability);
      if (activationFailure) return activationFailure;
      if ('reason' in result) return publicationRefused(result, request.action === 'publish'
        && result.reason === 'publication_price_readiness' && result.subject === 'promotion_watchdog_not_ready' && input.runtimeLane
        ? await watchdogFailureEvidence(input.runtimeLane, filterFailedJobs) : undefined);
      return { ...success(result), ...(result.outcome === 'replayed' ? { replayed: true } : {}) };
    }
    const parsed = catalogueSchemas.publicationReadRequest.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const request = parsed.data;
    if (request.action === 'exact') {
      const head = request.head as unknown as CatalogHeadRef;
      const cursor = request.cursor ?? null;
      const legacy = await publication.readbackV2(head, cursor);
      const result = 'reason' in legacy && legacy.reason === 'catalog_publication_use_readback_v3'
        ? await publication.readbackV3(head, cursor) : legacy;
      return 'reason' in result ? publicationRefused(result) : success(result);
    }
    if (request.action === 'receipt') {
      const capability = await publication.authorize(context);
      if (!capability) return refused('operator_required');
      const result = await publication.receipt({ productId: request.productId, commandKey: request.commandKey }, capability);
      return 'reason' in result ? publicationRefused(result) : success(result);
    }
    const result = request.action === 'current' ? await publication.reads.current(request.productId)
      : await publication.reads.history(request.productId, request.cursor ?? null);
    return 'reason' in result ? publicationRefused(result) : success(result);
  };
  const support = (detail: boolean): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const parsed = (detail ? customerInput : customerSearchInput).safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    // The port fixes operatorId per request. The host owns the borrowed pool.
    const port = createPostgresCustomerSupportJourneyPort({ connectionString: input.connectionString,
      operatorId: context.actor.operatorRef }, input.customerSupportPool ? { pool: input.customerSupportPool } : undefined);
    try {
      const request = parsed.data;
      const value = 'customerRef' in request ? await port.getCustomerJourney({ subjectId: request.customerRef, pageSize: 10 })
        : await port.searchCustomerJourney({ query: request.query, pageSize: 10 });
      return value === null ? refused('starter_customer_not_found') : success(value);
    } catch (error) {
      // The native adapter deliberately erases the underlying SQLSTATE. Do not
      // mislabel every read failure as a known missing roster row.
      if (error instanceof Error && error.message === 'customer_support_read_failed') return refused(error.message);
      throw error;
    } finally { await port.close(); }
  };
  actions['operator.customerSearch'] = support(false);
  actions['operator.customer'] = support(true);
  actions['operator.bundles'] = async (payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    if (!catalogueSchemas.bundlesInput.safeParse(payload).success) return refused('starter_input_invalid');
    const versions = context.config.offer.bundleOffers?.flatMap(card => card.nativeVersions ?? []);
    const page = await catalog.listBundles({ status: 'all', limit: 30, offset: 0 });
    return success(versions?.length ? { ...page, allowedVersions: versions } : page);
  };
  actions['operator.bundle'] = async (payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const input = catalogueSchemas.bundleInput.safeParse(payload);
    if (!input.success) return refused('starter_input_invalid');
    const value = await catalog.getBundle({ code: input.data.bundleCode, currency: context.config.market.currency });
    return value ? success(value) : refused('starter_bundle_not_found');
  };
  actions['operator.bundleCommand'] = async (payload, context) => {
    const actor = context.actor.operatorRef;
    if (!actor) return refused('operator_required');
    const parsed = catalogueSchemas.bundleCommandInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const request = parsed.data;
    const command = { code: request.bundleCode, mode: 'commit' as const, idempotencyKey: context.commandKey };
    try {
      const family = context.config.offer.bundleOffers?.find(card => card.nativeVersions?.includes(request.bundleCode)
        || (request.action === 'clone' && card.nativeVersions?.includes(request.newCode)));
      if (family) {
        if (!input.boxCommands) return refused('host_binding_required');
        return await input.boxCommands.run(db => reviewedBox(db, context, request, family));
      }
      if (request.mode || request.action === 'set_choice') return refused('bundle_not_connected');
      let value;
      switch (request.action) {
        case 'create':
          value = await writer.upsertDraft(actor, { ...command,
            bundle: { code: command.code, title: request.title, fulfillmentMode: 'virtual' } });
          break;
        case 'set_composition': {
          const components = request.components.map((component, sortOrder) => ({ ...component, sortOrder }));
          if (!evaluateBundleComposition(components).ok) return refused('starter_input_invalid');
          value = await writer.setComposition(actor, { ...command, components });
          break;
        }
        case 'set_target_price':
          value = await writer.setTargetPrice(actor, { ...command, price: { mode: 'any',
            targetPriceMinor: request.amountMinor, currency: context.config.market.currency, amountKind: 'gross' } });
          break;
        case 'clone':
          value = await writer.cloneDraft(actor, { ...command, sourceCode: command.code, code: request.newCode });
          break;
        case 'activate': case 'deactivate': case 'archive': case 'restore':
          value = await writer[request.action](actor, command);
          break;
        default: return refused('starter_input_invalid');
      }
      return { ...success(value), ...(value.idempotent ? { replayed: true } : {}) };
    } catch (error) {
      if (error instanceof BundleCatalogReadError) return refused('bundle_not_ready');
      if (error instanceof BundleRpcError) return refused(error.sqlstate === '42501' ? 'bundle_forbidden'
        : error.sqlstate === 'P0002' ? 'bundle_not_found' : error.sqlstate === 'P0001' ? 'bundle_rule_conflict' : 'bundle_write_failed');
      throw error;
    }
  };
  actions['operator.catalogDrafts'] = async (payload, context) => {
    if (!context.actor.operatorRef) return refused('operator_required');
    const fields = payload.action === 'successor' ? ['action', 'draftId', 'expectedRevision', 'change']
      : payload.action === 'activation' ? ['action', 'draftId', 'expectedRevision']
      : payload.action === 'form' ? ['action', 'draftId'] : payload.action === 'build' ? ['action', 'type', 'fields']
      : payload.action === undefined ? ['afterDraftId', 'productDetails'] : payload.action === 'example' ? ['action'] : payload.action === 'get'
      ? ['action', 'draftId', 'revision'] : ['action', 'draftId', 'expectedRevision', payload.action === 'prepare' ? 'expectedHead' : 'payload'];
    if (!only(payload, fields)) return refused('starter_input_invalid');
    const parsed = catalogueSchemas.draftInput.safeParse(payload);
    if (!parsed.success) return refused(payload.action === 'prepare' ? 'starter_input_invalid' : 'catalog_draft_input_invalid');
    const request = parsed.data;
    if (request.action === 'form' || request.action === 'build' || request.action === 'activation' || request.action === 'successor') {
      if (!installed) return refused('starter_catalogue_rules_required');
      if (context.config.purchase.taxBasis === 'tax_exclusive') return refused('starter_catalogue_advanced_draft');
      if (request.action === 'build') return buildProduct(installed, request.type, request.fields, input.executor);
      if (!request.draftId) return readProductForm(installed);
      const saved = await drafts.get({ draftId: request.draftId }, context);
      if ('reason' in saved) return publicationRefused(saved);
      if (request.action !== 'form' && saved.record?.revision !== request.expectedRevision) return refused('catalog_revision_conflict');
      if (!saved.record) return refused('draft_not_found');
      const form = request.action === 'form' || request.action === 'successor' && request.change.kind === 'add'
        ? readProductForm(installed, saved.record) : undefined;
      if (form && (!form.ok || request.action === 'form' && form.value.saved?.stage !== 'add')) return form;
      if (!publication) return refused('host_binding_required');
      const current = await publication.reads.current(saved.record.productId);
      if ('reason' in current) return publicationRefused(current);
      if (current.outcome !== 'found') return refused('head_conflict');
      const exact = await publication.readbackV3(current.head, null);
      if ('reason' in exact) return publicationRefused(exact);
      const pending = form?.value.saved;
      if (pending?.stage === 'add' && exact.product.source.revision !== pending.revision) {
        const source = await drafts.get({ draftId: pending.draftId, revision: exact.product.source.revision }, context);
        if ('reason' in source) return publicationRefused(source);
        if (!source.record || !additionSource(installed, pending, exact, source.record)) return refused('head_conflict');
        pending.sourceRevision = source.record.revision;
        if (request.action === 'successor' && request.change.kind === 'add') {
          if (request.change.fields.sku !== pending.fields.sku) return refused('catalog_revision_conflict');
          const built = await successorDraft(installed, source.record, exact, request.change, input.executor);
          if (built.ok && built.value.skus[1]?.id !== pending.variantId) return refused('catalog_revision_conflict');
          return built;
        }
      }
      if (request.action === 'form') return form!;
      const change = request.action === 'activation' ? { kind: 'activate' } as const : request.change;
      const prior = change.kind === 'compensate' && request.expectedRevision > 1
        ? await drafts.get({ draftId: request.draftId, revision: request.expectedRevision - 1 }, context) : undefined;
      if (prior && 'reason' in prior) return publicationRefused(prior);
      return successorDraft(installed, saved.record, exact, change, input.executor, prior?.record ?? undefined);
    }
    if (request.action === 'example') {
      if (installed) return success(publicationExample(installed));
      return { ...refused('starter_catalogue_rules_required'), ...(current ? { issues: [rulesVersionIssue(current.version)] } : {}) };
    }
    if (request.action === 'prepare') {
      const { draftId, expectedRevision: draftRevision, expectedHead: pin } = request;
      if (commands && publicationLane) {
        const capability = await commands.authorize(context);
        if (!capability) return refused('operator_required');
        const saved = await drafts.get({ draftId, revision: draftRevision }, context);
        if ('reason' in saved) return publicationRefused(saved);
        if (!saved.record) return refused('draft_not_found');
        registerBuildCheck(context, saved.record.payload.product.type);
        const { productId } = saved.record;
        // The native candidate runner decides whether the draft can repair live drift.
        const { rows: [lineage] } = await publicationLane.run(db => db.query(`SELECT
          (SELECT public.catalog_publication_head_ref(product_id,publication_id)
            FROM public.catalog_publication_heads WHERE product_id=$1) AS head,
          EXISTS (SELECT 1 FROM public.catalog_products WHERE id=$1) AS live,
          public.catalog_publication_assert_head($1,false)`, [productId]));
        if (!lineage || (lineage.head === null && lineage.live !== false)) return refused('catalog_publication_lineage_unknown');
        const expectedHead = pin === undefined ? lineage.head as CatalogHeadRef | null : pin;
        const preview = await commands.prepareCandidate({ draftId, draftRevision, expectedHead }, capability);
        return 'reason' in preview ? publicationRefused(preview) : success({ ...preview, expectedHead });
      }
      if (pin !== undefined) return refused('host_binding_required');
      let rulesVersion: number | undefined;
      const service = createCatalogCandidateServiceWithPublication({ registry: catalogue.registry,
        async readDraft(draftId, revision) {
          const result = await drafts.get({ draftId, ...(revision === undefined ? {} : { revision }) }, context);
          const record = 'record' in result ? result.record : null;
          if (revision !== undefined && record?.payload.product.type.key === starterCatalogueType.key)
            rulesVersion = record.payload.product.type.version;
          if (revision !== undefined && record) registerBuildCheck(context, record.payload.product.type);
          return record;
        },
        installedDefinitionDigest: async ref => catalogue.readInstalled(ref)?.digest ?? null,
        async currentHead() { return { outcome: 'unsupported', reason: 'publication_not_supported' }; },
        async resolveHead() { return null; },
      }, { async readEvidence() { return null; } });
      try {
        const preview = await service.prepareCandidate({ draftId, draftRevision, expectedHead: null });
        return success(preview.preparation ?? { structural: { outcome: 'unknown', issues: preview.issues } });
      } catch (error) {
        if (error instanceof CatalogCandidateError)
          return { ...refused(error.code), ...(error.code === 'catalog_definition_drift' && rulesVersion !== undefined && rulesVersion > 1
            ? { issues: [rulesVersionIssue(rulesVersion)] } : {}) };
        throw error;
      }
    }
    let authored = 'payload' in request ? request.payload : undefined;
    if (current && isRecord(authored) && isRecord(authored.product) && isRecord(authored.product.type)
      && authored.product.type.key === current.key && authored.product.type.version === starterCatalogueType.version
      && 'draftId' in request && uuid(request.draftId)) {
      // Old forms used a placeholder. Reconstruct the submitted command using
      // its authorized receipt pin before the handler checks its fingerprint.
      const receipt = await drafts.get({ draftId: request.draftId, commandKey: context.commandKey }, context);
      const original = 'record' in receipt && receipt.record?.actorId === context.actor.operatorRef ? receipt.record : null;
      const saved = !original && request.action === 'revise' ? await drafts.get({ draftId: request.draftId, revision: request.expectedRevision }, context) : null;
      const pin = original?.payload.product.type ?? (saved && 'record' in saved ? saved.record?.payload.product.type : undefined);
      authored = { ...authored, product: { ...authored.product, type: { ...authored.product.type, version: pin?.version ?? current.version } } };
    }
    let schemaVersion = isRecord(authored) && [2, 3, 4].includes(Number(authored.schemaVersion)) ? authored.schemaVersion : 1;
    if (request.action === 'abandon' || request.action === 'resume') {
      // These commands have no payload. Pin the version to the same revision even on replay.
      const prior = await drafts.get({ draftId: request.draftId, revision: request.expectedRevision }, context);
      if ('reason' in prior) return refused(`catalog_${prior.reason}`);
      schemaVersion = prior.record?.payload.schemaVersion === 4 ? 4 : 1;
    }
    const write = async (command: Record<string, unknown>) => {
      if (request.action !== 'revise' || !installed || schemaVersion !== 4 || !isRecord(authored?.publication)
        || !Array.isArray(authored.publication.operations) || authored.publication.operations[0]?.op !== 'create_sku')
        return drafts.execute(command, context);
      const conflict = new Error('catalog_revision_conflict');
      if (!input.runtimeLane) return refused('host_binding_required');
      try {
        return await input.runtimeLane.run(async db => {
          const result = await draftsFor(db).execute(command, context);
          if (result.outcome !== 'committed') return result;
          // Native revise and publish lock the same draft head. Check for an earlier
          // publication under that lock and roll back the stale correction if it won.
          const form = readProductForm(installed, result.record);
          const saved = form.ok && form.value.saved;
          if (saved && saved.stage === 'add' && (await db.query('SELECT id FROM public.catalog_skus WHERE id=$1', [saved.variantId])).rows.length)
            throw conflict;
          return result;
        });
      } catch (error) {
        if (error === conflict) return refused(conflict.message);
        throw error;
      }
    };
    const result = request.action === undefined ? await drafts.list({ limit: 30, afterDraftId: request.afterDraftId }, context)
      : request.action === 'get' ? await drafts.get({ draftId: request.draftId,
        ...(request.revision === undefined ? {} : { revision: request.revision }) }, context)
        : await write({ schemaVersion,
          action: request.action, draftId: request.draftId,
          expectedRevision: request.expectedRevision, ...(authored === undefined ? {} : { payload: authored }),
          commandKey: context.commandKey });
    if ('ok' in result) return result;
    if ('reason' in result) {
      const issues = 'issues' in result && Array.isArray(result.issues) ? result.issues : [];
      const type = isRecord(authored) && isRecord(authored.product) && isRecord(authored.product.type) ? authored.product.type : undefined;
      if (result.reason === 'draft_dependency_unavailable') registerBuildCheck(context, type);
      const detail = issues.map(issue => issue.code === 'type_not_installed' && type && Number.isSafeInteger(type.version)
        ? { ...issue, ...rulesVersionIssue(Number(type.version)) } : issue);
      return { ...refused(`catalog_${result.reason}`), ...(detail.length ? { issues: detail } : {}) };
    }
    // The governed store hydrates revisions. Listing still exposes summaries only.
    if (result.outcome === 'listed') {
      const definition = context.config.purchase.taxBasis === 'tax_exclusive' ? undefined : installed;
      const items = result.page.items.map(({ payload: _payload, ...summary }) => summary);
      const list = { outcome: 'listed', page: { ...result.page, items } };
      if (request.action !== undefined || !request.productDetails) return success(list);
      return success({ ...list, products: result.page.items.flatMap(record => productDraftSummary(definition, record)) });
    }
    return { ...success(result), ...(result.outcome === 'replayed' ? { replayed: true } : {}) };
  };
  return { actions, close: () => writer.close() };
}
