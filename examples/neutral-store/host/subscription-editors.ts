import type { UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';
import { readBundlePackages, editBundle, sameBundleVersion } from './bundle-editor.ts';
import { databaseTime, resolveBundleCards } from './bundle-cards.ts';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { isDeepStrictEqual } from 'node:util';
import { listCheckoutBundles } from '@openlup/platform/catalog';
import { choices } from '../shared/subscription-offer.ts';
import type { Pool } from 'pg';
import { createPostgresAccountReadSources, createPostgresCustomerOrderHistoryReadStore,
  computeEditState, editCutoff, isCustomerVisibleSubscription, recurringPrice } from '@openlup/platform/account-support';
import { assertActiveSubscriptionRepriceAllowed, createPostgresPackageEditor, createPostgresSizedEditor, createOfferDispatchedSubscriptionEditor, GovernedSubscriptionPolicyError, mapSizedEditError,
  type GovernedPricingMode, type PackageEditActor, type SubscriptionQueryExecutor } from '@openlup/platform/subscriptions';
import type { EditorCandidate, EditorSubscription } from '../shared/subscription-edit.ts';
import type { ActionContext, ApplicationBindings, VerifiedActor } from './bindings.ts';
import { isRecord } from '../shared/offer.ts';
import { editorProducts } from './editor-catalogue.ts';
import { editorOffer, editorQuotePorts, resolveSizedPolicy, sizedHostPorts } from './editor-ports.ts';

const success = (value: unknown) => ({ ok: true as const,value });
const refused = (code: string, status: 400 | 403 | 409 | 503 = 409) => ({ ok: false as const,code,status });
const unavailable = () => { throw new Error('starter_account_projection_binding_required'); };

/** Narrow account projection, using the package's owned sources and eligibility functions. */
export async function readEditorSubscriptions(db: SubscriptionQueryExecutor, actor: VerifiedActor,
  config?: ActionContext['config'], selected?: { id: string; packages: Awaited<ReturnType<typeof readBundlePackages>> }): Promise<EditorSubscription[]> {
  if (!actor.customerRef || !actor.principalRef) throw new Error('customer_session_required');
  const scope = { clientId: actor.customerRef,principalId: actor.principalRef };
  const sources = createPostgresAccountReadSources(db, { ...scope,now: () => new Date().toISOString(),
    additional: { readExtension: unavailable,readNextCharges: unavailable },
    orders: createPostgresCustomerOrderHistoryReadStore(db, { ...scope,readInvoiceSummaries: unavailable }),
    orderProjection: { automaticHoldSource: '',automaticReleaseSource: '',orderReference: unavailable,
      fulfillmentEvidence: unavailable,presentation: { display: unavailable } } });
  const rows = (await sources.readSubscriptionRows(scope.clientId,50))
    .filter(row => (!selected || String(row.id) === selected.id) && isCustomerVisibleSubscription(row));
  const ids = rows.map(row => String(row.id)), cycles = new Map(rows.map(row => [String(row.id),typeof row.next_cycle_at === 'string' ? row.next_cycle_at : null]));
  const [lines,blockers,methods,packages] = await Promise.all([sources.readSubscriptionLines(ids),
    sources.readSubscriptionBlockers(ids,cycles),sources.readPaymentEvidence(ids),selected?.packages ?? readBundlePackages(db,ids)]);
  // Only a buyer-facing read needs choices. Preview and apply resolve the selected basket again.
  const atTime = config && !selected && [...packages.values()].some(entry => entry.bundle)
    ? await databaseTime(db).catch(() => null) : undefined;
  const offers = config && atTime !== undefined
    ? atTime === null ? [] : await listCheckoutBundles(db, { mode: 'subscription', amountKind: config.purchase.taxBasis === 'tax_exclusive' ? 'net' : 'gross',
      currency: config.market.currency, regionCode: config.market.country, atTime }).catch(() => [])
    : undefined;
  const current = config && offers ? await resolveBundleCards(db, config, atTime ?? undefined, offers) : config;
  return rows.map(row => {
    const id = String(row.id), nextCycleAt = cycles.get(id) ?? null, cutoff = editCutoff(nextCycleAt,Number(row.edit_window_hours));
    if (row.configured_offer_version !== 'classic' && row.configured_offer_version !== 'sized.v1') throw new Error('subscription_edit_invalid_offer_binding');
    const items = lines.get(id) ?? [], retained = packages.get(id), pkg = retained?.bundle;
    const subtotal = recurringPrice(items)?.subtotalGross;
    const recurringTotal = pkg?.recurringTotal ?? (subtotal && retained
      ? { ...subtotal, amountMinor: retained.total(subtotal.amountMinor) } : subtotal ?? null);
    const state = computeEditState({ subscriptionId: id,status: row.status as 'active',nextCycleAt,editCutoffAt: cutoff,
      paymentMethodKind: 'native',paymentMethodRefPresent: methods.get(id)?.healthState === 'healthy' },blockers,() => true);
    if (pkg && offers) for (const bundle of pkg.bundles) {
      if (!bundle.editable) continue;
      const prior = pkg.bundleRefs.get(bundle.lineKey)!;
      const offer = offers.find(item => item.code === bundle.code && item.bundleId === prior.bundleId);
      const versioned = config?.offer.bundleOffers?.some(card => card.nativeVersions?.includes(bundle.code));
      const card = current?.offer.bundleOffers?.find(item => item.code === bundle.code);
      if (!offer?.choice?.editable || (versioned && !sameBundleVersion(prior, offer))
        || !card?.permittedPurchaseModes.includes('subscription') || !('groups' in card.contents)
        || card.contents.pricing !== offer.choice.pricing || !isDeepStrictEqual(card.contents.groups, offer.choice.groups)) {
        bundle.editable = false;
        continue;
      }
      bundle.groups = offer.choice.groups;
      bundle.limits = Object.fromEntries(offer.components.map(item => [item.sku, item.quantity]));
    }
    const templatePresent = pkg ? pkg.bundles.some(bundle => bundle.editable) : items.some(line => !line.isAddon) && typeof row.price_list_id === 'string' && typeof row.currency_code === 'string';
    return { subscriptionId: id,status: String(row.status),cadenceDays: Number(row.cadence_days),nextCycleAt,editCutoffAt: cutoff,
      templateVersion: Number(row.template_version),compositionConstraint: isRecord(row.size_constraint) ? row.size_constraint : null,
      offerVersion: row.configured_offer_version,canEditUpcomingPackage: state.canEdit && templatePresent,
      editBlockedReason: state.reason ?? (templatePresent ? null : 'starter_subscription_template_unavailable'),
      recurringTotal,
      ...(pkg ? { bundles: pkg.bundles } : {}),
      lines: pkg?.lines ?? items.map(line => ({ lineId: line.lineId,variantId: line.variantId,qty: line.qty,isAddon: line.isAddon,sortOrder: line.sortOrder,
        sku: line.sku,title: line.title,unitPrice: line.unitPrice ?? null,lineSubtotal: line.lineSubtotal ?? null })) };
  });
}

/** Session actor/client, command header and time never come from the editor's JSON. */
export function composeSubscriptionEditors(pool: Pool, keyring?: PromotionAcceptanceKeyring, exclusiveTax?: UsExclusiveQuoteBindings): ApplicationBindings['actions'] {
  const withConnection = async <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) => {
    const db = await pool.connect();
    try { return await work(db); } finally { db.release(); }
  };
  const owned = async (db: SubscriptionQueryExecutor, context: ActionContext, id: string, lock = false, bundleEdit = false) => {
    const actor = context.actor;
    if (!actor.customerRef || !actor.principalRef) throw new Error('customer_session_required');
    const row = (await db.query(`SELECT s.configured_offer_version,
      EXISTS(SELECT FROM public.subscription_renewal_terms t WHERE t.subscription_id=s.id
        AND jsonb_typeof(to_jsonb(t)->'bundle_template')='object') AS has_bundle
      FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id
      WHERE s.id=$1::uuid AND s.client_id=$2::uuid AND c.principal_id=$3::uuid ${lock ? 'FOR UPDATE OF s' : ''}`, [id,actor.customerRef,actor.principalRef])).rows[0];
    if (!row) throw new Error('subscription_command_forbidden');
    if (row.has_bundle && !bundleEdit) throw new Error('subscription_edit_bundle_not_allowed');
    return row.configured_offer_version;
  };
  const requireBinding = (binding: unknown) => {
    if (binding !== 'classic' && binding !== 'sized.v1') throw new Error('subscription_edit_invalid_offer_binding');
    return binding;
  };
  const compose = (db: SubscriptionQueryExecutor, context: ActionContext, id: string, applyRequest?: Record<string, unknown>) => {
    const config = context.config, now = () => new Date().toISOString();
    const transaction = async <T>(work: (connection: SubscriptionQueryExecutor) => Promise<T>) => {
      await db.query('BEGIN');
      try { const result = await work(db); await db.query('COMMIT'); return result; }
      catch (error) { await db.query('ROLLBACK'); throw error; }
    };
    const editorTransaction = (classic: boolean) => async <T>(work: (connection: SubscriptionQueryExecutor) => Promise<T>) => {
      // The apply dispatcher owns and authorizes this entire transaction.
      if (applyRequest) return work(db);
      return transaction(async connection => {
        const binding = requireBinding(await owned(connection,context,id,true));
        if (classic && binding !== 'classic') throw new Error('subscription_reprice_configured_offer_action_mismatch');
        return work(connection);
      });
    };
    const ports = editorQuotePorts(db,config), values = config.subscriptionEditing;
    const classic = createPostgresPackageEditor({ ...ports,withTransaction: editorTransaction(true),now,
      limits: { maximumPlanDays: Math.max(...choices(config.subscriptionOffers.classic.days)),maximumBaseLines: values.maximumBaseLines,
        maximumAddonLines: values.maximumAddonLines,maximumQuantity: values.maximumQuantity } });
    // Load DB sized policy lazily on sized operations only so classic paths and completed-receipt replays stay isolated.
    let sizedPromise: Promise<ReturnType<typeof createPostgresSizedEditor>> | undefined;
    const loadSized = () => (sizedPromise ??= resolveSizedPolicy(db, config).then(sizedPolicy =>
      createPostgresSizedEditor({ ...sizedHostPorts(config, now, db), quotePort: ports.quotePort, policy: sizedPolicy, withTransaction: editorTransaction(false), now }),
    ));
    const sized: ReturnType<typeof createPostgresSizedEditor> = {
      candidates: async (...args) => (await loadSized()).candidates(...args),
      preview: async (actor, request) => (await loadSized()).preview(actor, request),
      apply: async (actor, key, request) => (await loadSized()).apply(actor, key, request),
    };
    // The chosen editor parses after offer binding, ownership and the apply acceptance fence.
    const checkedRequest = <Request>(request: Request): Request => {
      const parsed = accountSchemas.editorRequest.safeParse(request);
      if (!parsed.success) throw new Error('subscription_reprice_invalid_request');
      return parsed.data as Request;
    };
    const dispatched = createOfferDispatchedSubscriptionEditor({
      classic: {
        preview: (actor, request) => classic.preview(actor, checkedRequest(request)),
        apply: (actor, key, request) => classic.apply(actor, key, checkedRequest(request)),
      },
      sized: { ...sized,
        preview: (actor, request) => sized.preview(actor, checkedRequest(request)),
        apply: (actor, key, request) => sized.apply(actor, key, checkedRequest(request)),
      },
      readBinding: async (_actor,id) => requireBinding(await owned(db,context,id)),
      ...(applyRequest ? { applyScope: {
        withTransaction: transaction,
        async authorize(connection, _actor, subscriptionId) {
          await owned(connection, context, subscriptionId, true);
        },
        async admitFresh(connection) {
          requireBinding(await owned(connection, context, id));
          admitResize(applyRequest);
          const termRow = (await connection.query(
            `SELECT public.subscription_renewal_purchase_terms($1::uuid)#>>'{renewalTerms,pricingMode}' AS pricing_mode`, [id],
          )).rows[0];
          const pricingMode = termRow?.pricing_mode === 'net_fixed' || termRow?.pricing_mode === 'gross_fixed'
            ? (termRow.pricing_mode as GovernedPricingMode) : undefined;
          assertActiveSubscriptionRepriceAllowed({
            ...(pricingMode ? { pricingMode } : {}),
            actorKind: context.actor.operatorRef ? 'operator' : 'customer',
            hasFreshCustomerAcceptance: typeof applyRequest.acceptedQuoteHash === 'string' && applyRequest.acceptedQuoteHash.length > 0,
          });
        },
      } } : {}) });
    return { ...dispatched,sized,ports };
  };
  const actor = (context: ActionContext): PackageEditActor => ({ actorId: context.actor.principalRef!,clientId: context.actor.customerRef! });
  const admitResize = (request: Record<string, unknown>) => {
    if (request.action === 'update_plan_length' || request.action === 'update_portion'
      || request.action === 'resize_bundle' && isRecord(request.resizeLever) && request.resizeLever.kind === 'portionMode') {
      throw new Error('starter_subscription_resize_unconfigured');
    }
  };
  const execute = (phase: 'preview' | 'apply'): NonNullable<ApplicationBindings['actions']['subscription.command']> => async (payload,context) => {
    if (!context.actor.customerRef || !context.actor.principalRef) return refused('customer_session_required',403);
    const envelope = accountSchemas.editorEnvelope.safeParse(payload);
    if (!envelope.success) return refused('starter_input_invalid',400);
    const { request } = envelope.data;
    try {
      return await withConnection(async db => {
        if (request.action === 'edit_checkout_bundle') {
          requireBinding(await owned(db, context, request.subscriptionId, false, true));
          return success(await editBundle(db, context, phase, request, keyring,
            packages => readEditorSubscriptions(db, context.actor, context.config, { id: request.subscriptionId, packages }), exclusiveTax));
        }
        if (phase === 'preview') {
          requireBinding(await owned(db,context,request.subscriptionId));
          admitResize(request);
          return success(await compose(db,context,request.subscriptionId).preview(actor(context),request));
        }
        const editor = compose(db,context,request.subscriptionId,request);
        return success(await editor.apply(actor(context),context.commandKey,request));
      });
    } catch (error) {
      if (error instanceof GovernedSubscriptionPolicyError) return refused(error.code, 403);
      if (error instanceof Error && error.message === 'subscription_command_forbidden') return refused(error.message,403);
      if (error instanceof Error && ['starter_subscription_resize_unconfigured','subscription_edit_inventory_unavailable'].includes(error.message)) return refused(error.message);
      if (request.action === 'edit_checkout_bundle') {
        const code = error instanceof Error ? error.message : '';
        if (code === 'minimum_units' || code === 'subscription_edit_below_minimum_order_units') {
          return refused('subscription_reprice_below_minimum_order_units');
        }
        if (['subscription_reprice_minimum_base_units_unavailable', 'subscription_reprice_terms_not_admitted',
          'bundle_stock_unavailable', 'subscription_edit_inventory_unavailable', 'subscription_edit_window_closed',
          'subscription_edit_stale_template', 'subscription_edit_idempotency_conflict', 'subscription_edit_bundle_not_allowed',
          'edit_window_closed', 'payment_blocked', 'cycle_locked', 'not_active', 'missing_payment_method'].includes(code)) return refused(code);
        return refused('starter_quote_refresh_required');
      }
      const mapped = mapSizedEditError(error,phase,typeof request.action === 'string' ? request.action : undefined);
      return refused(mapped.reason ?? (phase === 'preview' ? 'starter_subscription_preview_unavailable' : 'starter_subscription_save_unavailable'),mapped.status);
    }
  };
  return {
    'subscription.preview': execute('preview'),
    'subscription.command': execute('apply'),
    'subscription.catalog': async (payload,context) => {
      if (!context.actor.customerRef || !context.actor.principalRef) return refused('customer_session_required',403);
      const parsed = accountSchemas.editorCatalogueInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid',400);
      const { subscriptionRef: id, mode, optIn } = parsed.data;
      try {
        return await withConnection(async db => {
          const binding = requireBinding(await owned(db,context,id)), editor = compose(db,context,id);
          if (mode === 'classic') {
            if (binding !== 'classic') return refused('subscription_reprice_configured_offer_action_mismatch',400);
            const items = (await editor.ports.quoteCatalogReadPort.listQuoteCatalogItems()).filter(item => item.sellability.subscription);
            const { products } = await editorOffer(db, context.config, mode, items.map(item => item.skuCode));
            const candidates: EditorCandidate[] = items.flatMap(item => {
              const product = products.get(item.skuCode);
              if (!product || product.variantId !== item.variantId || product.isAddon !== item.isAddon) return [];
              return [{ ...product, sku: item.skuCode,
                sellable: true, selectable: true, physicalSize: item.netWeightG,
                demandPerUnit: 0, sellableNow: null }];
            });
            // Keep the existing base candidate order for clients that append a base line.
            return success({ candidates: candidates.sort((a, b) => Number(a.isAddon) - Number(b.isAddon)) });
          }
          if (binding === 'classic' && optIn !== true) return refused('subscription_reprice_configured_offer_action_mismatch',400);
          const products = editorProducts(context.config);
          const name = (sku: string) => products.find(product => product.sku === sku)?.name ?? { en: sku,pl: sku };
          const result = await editor.sized.candidates(actor(context),id,optIn === true);
          return success({ context: result.context,candidates: result.catalog.map(item => ({ ...item,name: name(item.sku) })) });
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'subscription_command_forbidden') return refused(error.message,403);
        const mapped = mapSizedEditError(error,'preview'); return refused(mapped.reason ?? 'starter_subscription_catalog_unavailable',mapped.status);
      }
    },
  };
}
