import { composeCardSetup, readCardBindings, type HostedCardSetup } from './account-card.ts';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { expiryInstantFromMonthYear } from '@openlup/core/payment';
import { operationTypes, type OperationValue } from '../shared/operation-types.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { env } from 'node:process';
import { composeSandboxRecoveryPayments, composeExpiredRecovery } from './checkout-recovery.ts';
import { createPrivateCapture } from './private-capture.ts';
import { readPostgresCustomerAccountClient, createPostgresCustomerAccountMutationPort, createCustomerAccountMutationSchemas, createAccountEventPrivacyContributor } from '@openlup/platform/account-support';
import { createPersonalDataContributorRegistry, createCustomerBillingPrivacyContributor, createCustomerSavedAddressPrivacyContributor,
  createCustomerPreferencePrivacyContributor, createFulfillmentParcelContactPrivacyContributor,
  createDestinationReceiptPrivacyContributor, createDestinationDocumentPrivacyContributor,
  createIdentityPersonalDataContributor, createPostgresPrivacyStore, createTaxCalculationPrivacyContributor,
  PrivacyRefusal, type IdentityPrivacyPolicy, type PersonalDataContributor } from '@openlup/platform/identity';
import type { PersonalDataObligation } from '@openlup/platform/identity/contracts';
import { createEcommerceEventPrivacyContributor, createPostgresTransactionalDeliveryStore } from '@openlup/platform/communications';
import { destinationV2Capabilities } from '@openlup/platform/commerce/server/destinations';
import type { TaxCalculationPortV1 } from '@openlup/platform/tax';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { sandboxRecoveryPolicy } from '../owned/acquisition-policy.ts';
import type { RenewalFrozenSnapshot, SubscriptionCommand } from '@openlup/platform/subscriptions/contracts';
import {
  createNativeRenewalCodec,
  createPostgresProviderRenewalBinding,
  createPostgresRenewalSettlementPort,
  createPostgresSubscriptionCommands,
  createPostgresSubscriptionSaveOfferAcceptor,
  type PostgresProviderRenewalBinding,
} from '@openlup/platform/subscriptions';
import type { ActionResult } from '../shared/api.ts';
import { admitCareCommand, assertSubscriptionCare, nativePauseChoices, retryMaxAgeHours, type SubscriptionCareConfig } from '../shared/renewal-config.ts';
import { isRecord } from '../shared/offer.ts';
import { matchesShipmentSuggestion } from './support.ts';
import { careTransaction, checkCareRevision, CareRefusal, readAccountRenewal } from './account-renewal.ts';
import { composeOperatorRecovery } from './operator-recovery.ts';
import { composeAuthenticatedRecovery, composeSandboxDunningRetry } from './authenticated-recovery.ts';
import pg from 'pg';
import { storeMode, type StoreConfig } from '../shared/config.ts';
import { completeRefusal, storeRefusal, unboundProviderRefusal } from '../shared/refusals.ts';
import { storeMailSigns } from '../shared/store-sign.ts';
import { assertStoreDatabase, warnLegacyStore } from './demonstration-marker.ts';
import type { StoreProviderBindings } from './store-operations.ts';
import type { OwnedPaymentElement } from '../shared/payment-element.ts';
import { assertReminderSchedule } from './checkout-reminders.ts';
import { admitStoreJobs, admitStoreWebhook, upkeepJobs } from './job-admission.ts';
import { readCheckoutRecoveryReminderSchedule } from '@openlup/platform/commerce/server';
import { createPostgresStockAvailability, readRenewalStockProtectionPolicy } from '@openlup/platform/inventory';
import { createStoreEmailDelivery, testEmailTransport, type OwnedTestEmail, type StoreEmailOptions } from './email-delivery.ts';
import { createOrderContactPrivacyContributor, identityMail, signedBody } from './order-mail.ts';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { resolveCustomerSessionBinding, createCapturedCustomerChallengeDelivery,
  createOperatorSessionService, createPostgresOperatorIdentityStore,
  createPostgresCustomerMePort, createOperatorAdminAuth, createPostgresContactClientRegistrar,
  createPostgresCustomerOtpStore, createPostgresOperatorOtpStore,
  createPostgresAccountLinkStore } from '@openlup/platform/identity';
import { createPostgresDataGateway, createPostgresRoleFreeTransactionLane, type PgGatewayClient } from '@openlup/platform/data';
import { type CustomerOrderHistoryRow, createPostgresCustomerOrderHistoryReadStore, createPostgresCustomerSubscriptionSnapshotPort,
  createPostgresCustomerNewsletterPreferencesPort } from '@openlup/platform/account-support';
import type { OmsControlPlaneDetailResponse } from '@openlup/platform/commerce';
import { createPostgresCommerceOmsControlPlane } from '@openlup/platform/commerce/server/postgres';
import { createPostgresPaymentWebhookControlPort, createPostgresProviderPaymentRail, createPostgresPaymentMethodStore, type NormalizedProviderPaymentWebhook, type PaymentProviderExecutor, type PaymentWebhookControlPort, type PostgresProviderPaymentRail } from '@openlup/platform/payments';
import type { PaymentAdapter, PostgresPaymentTruthOptions } from '@openlup/platform/payments/contracts';
import type { FulfillmentProviderAdapter, FulfillmentProviderRegistry } from '@openlup/platform/fulfillment/contracts';
import type { EmailTransport } from '@openlup/platform/communications';
import type { InvoiceProviderPort } from '@openlup/platform/invoicing/contracts';
import type { CreateExclusiveQuoteResponse } from '@openlup/platform/commerce/server/native-checkout';
import type { CreateQuoteResponse } from '@openlup/platform/pricing';
import { createInitialPurchaseActivation, isAcceptedSubscriptionPurchase, operatorPurchaseFacts, repairPaidActivation, singleActivationPending } from './acquisition-predecessors.ts';
import { checkedRequesterKey, requesterKeyFor, type ActionBinding, type ApplicationBindings, type VerifiedActor } from './bindings.ts';
import { referenceCardProvider, createUsTaxLifecycleBridge, matchesMixedPaymentScope, usesExplicitLocalTestTaxTable, type UsTaxLifecycleBridge, type UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';
import { composeOrderRefunds, settleRefundWebhook } from './order-refund.ts';
import { composeReturnRefunds } from './return-refund.ts';
import { renewalAdapter } from './portable-rail-composition.ts';
import { composeWebhookWithTaxLifecycle, createTaxPosting, readOrderRefundDetail } from './tax-transactions.ts';
import type { IncomingMessage } from 'node:http';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import type { OriginPolicy } from './origin-policy.ts';
import { composeAccountCart } from './account-cart.ts';
import { assertRestrictedRuntimeRole, localTrialDatabase } from './runtime-database.ts';
import { createPostgresSessionStore, createSessions, type SessionStore } from './sessions.ts';
import { bootstrapInitialAdminIfEmpty, buildHostCapabilities, type ConfiguredOauthProvider, type HostAuthHandlers } from './auth-routes.ts';
import { createCheckoutRecoveryStartHandler, createPostgresCustomerCheckoutRecoveryStartPort, createPostgresCheckoutRecoveryTokenPort } from '@openlup/platform/commerce/server';
import { createCheckoutRecoveryDelivery } from './checkout-recovery.ts';
import { composePurchaseCapabilities } from './purchase-composition.ts';
import { staffBindings, type TrustedStaff } from './staff.ts';
import { composeAdminPortalActions, type StockCountAuthority } from './admin-composition.ts';
import { createManualReturnStockBinding, type ManualReturnStockMount, type StoreReturnStockBinding } from './return-stock.ts';
import { accountPolicyForMarket, portalResponder, composePortalCapabilities, composeE4Capabilities } from './e4-composition.ts';
import { composeExistingCapabilities } from './e-composition.ts';
import { composeSubscriptionEditors, readEditorSubscriptions } from './subscription-editors.ts';
import { composeCatalogueStorefront } from './catalogue-storefront.ts';
import { installedAcquisitionPredecessors } from './acquisition-predecessors.ts';
import { createNativeQuoteService, quoteProduct } from './quote-composition.ts';
import { mountedPaymentRefusal, refuseUnusedProviderSeams } from './store-operations.ts';
import { resolveBundleCards } from './bundle-cards.ts';
import { resolveDatabasePolicyConfig } from './editor-ports.ts';
import { catalogueWatchdogPrincipalId, startCatalogueReadinessJobs } from './catalogue-readiness-jobs.ts';
import { operatorOrderInput } from '../shared/operator-operation-schemas.ts';

const nobody = (): VerifiedActor => ({ customerRef: null, operatorRef: null });
const refused = (code: string) => ({ ok: false as const, code });
const success = (value: unknown) => ({ ok: true as const, value });
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

// The store checks each returned row. Sum any promotion splits to check coverage of the original lines.
function completeOrderLines(order: CustomerOrderHistoryRow, rows: CustomerOrderHistoryRow[]) {
  const snapshot = isRecord(order.metadata) && order.metadata.quoteSnapshot;
  const quote = isRecord(snapshot) && snapshot.quote;
  const keyed = Array.isArray(order.purchase_lines);
  const expected = keyed ? order.purchase_lines : isRecord(quote) && quote.lines;
  if (!Array.isArray(expected) || !expected.length) return false;
  const remaining = new Map<string, number>();
  for (const line of expected) {
    if (!isRecord(line)) return false;
    const key = keyed ? line.lineKey : line.sku;
    if (typeof key !== 'string' || typeof line.quantity !== 'number') return false;
    remaining.set(key, (remaining.get(key) ?? 0) + line.quantity);
  }
  for (const row of rows) {
    const key = keyed ? row.line_key : isRecord(row.variant_snapshot) && row.variant_snapshot.sku;
    if (typeof key !== 'string') return false;
    remaining.set(key, (remaining.get(key) ?? 0) - Number(row.quantity));
  }
  return [...remaining.values()].every(quantity => quantity === 0);
}

// Renewals have no checkout quote. A discount can split a frozen line across
// multiple paid positions. Keep their IDs and effective amounts for returns.
async function readRenewalReceipt(pool: pg.Pool, actor: VerifiedActor, orderId: string) {
  const { rows: [row] } = await pool.query(`SELECT o.id,o.status,o.client_id,to_jsonb(o.created_at) AS created_at,
    o.currency_code,o.total_amount_minor,o.tax_minor,o.metadata->'cycleSnapshot' AS snapshot,
    public.payment_order_refunds(o.id) AS refunds,
    ARRAY(SELECT jsonb_build_object('id',i.id,'sku_id',i.sku_id,'ordinal',coalesce(i.source_line_ordinal,i.line_ordinal),
      'quantity',i.quantity,'unit_price_cents',i.unit_amount_minor,'total_cents',i.line_amount_minor,
      'original',coalesce(i.catalog_unit_amount_minor,i.unit_amount_minor),
      'discount',coalesce(i.promotion_discount_allocated_minor,0))
      FROM public.commerce_order_items i
      WHERE i.order_id=o.id ORDER BY i.line_ordinal,i.id) AS items
    FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id
    WHERE o.id=$1 AND c.id=$2 AND c.principal_id=$3 AND o.renewal_operation_id IS NOT NULL
      AND o.status IN ('paid','fulfilled')`, [orderId, actor.customerRef, actor.principalRef]);
  if (!row) return null;
  let cycle: RenewalFrozenSnapshot;
  try { cycle = createNativeRenewalCodec().decode(row.snapshot); }
  catch { return refused('native_account_order_money_unavailable'); }
  const price = cycle.pricingSnapshot;
  if (cycle.clientId !== row.client_id || price.currency !== row.currency_code
    || price.totalAmountMinor !== Number(row.total_amount_minor) || (price.taxAmountMinor ?? 0) !== row.tax_minor) {
    return refused('native_account_order_money_mismatch');
  }
  const frozen = cycle.orderSnapshot.lines;
  // The base writer inserts in array order. The discount writer retains source ordinals.
  const sources = new Map(frozen.map((line, index) => [price.discountAmountMinor ? line.lineOrdinal : index + 1, { ...line }]));
  const lines: Array<CustomerOrderHistoryRow & { id: string; variant_snapshot: { sku: string } }> = [];
  let discount = 0;
  for (const item of row.items) {
    const source = sources.get(item.ordinal);
    if (!source || item.original !== source.unitAmountMinor || item.quantity > source.quantity
      || item.total_cents !== item.unit_price_cents * item.quantity
      || item.total_cents + item.discount !== source.unitAmountMinor * item.quantity) return refused('starter_order_lines_unavailable');
    source.quantity -= item.quantity;
    discount += item.discount;
    lines.push({ ...item, variant_snapshot: { sku: source.sku } });
  }
  if (sources.size !== frozen.length || [...sources.values()].some(line => line.quantity !== 0)
    || discount !== (price.discountAmountMinor ?? 0)) return refused('starter_order_lines_unavailable');
  const order: CustomerOrderHistoryRow = {
    id: row.id, status: row.status, created_at: row.created_at, refunds: row.refunds,
    currency: price.currency, total_cents: price.totalAmountMinor, shipping_cents: price.shippingAmountMinor,
    subtotal_cents: frozen.reduce((sum, line) => sum + line.quantity * line.unitAmountMinor, 0),
    discount_cents: discount, shipping_discount_cents: 0, tax_cents: price.taxAmountMinor,
  };
  return { ok: true as const, order, lines };
}

// Project the original checkout lines only for an authorized detail read. The OMS list stays a header-only read.
export async function operatorPurchaseDetail(pool: pg.Pool, detail: OmsControlPlaneDetailResponse) {
  const { purchaseLines, refunds } = await operatorPurchaseFacts(pool, detail.order, 'order');
  return purchaseLines ? { ...detail, purchaseLines, ...(refunds ? { refunds } : {}) } : detail;
}

const starterIdentityPrivacyPolicy: IdentityPrivacyPolicy = {
  retainedContactFields: Object.fromEntries(['lifecycle_stage', 'acquisition_source'].map(field => [field, {
    owner: 'clients', resource: `clients.${field}`, disposition: 'retain' as const,
    reasonCode: 'CONTACT_LIFECYCLE_RETENTION', remote: false,
  }])),
};

const starterSubscriptionObligations: PersonalDataObligation[] = [
  { owner: 'subscriptions', resource: 'subscriptions.lifecycle', disposition: 'retain', reasonCode: 'IDENTITY_ONLY_ERASURE', remote: false },
  ...['consent', 'invoices', 'orders', 'marketing'].map(owner => ({
    owner, resource: `${owner}.personal-data`, disposition: 'retain' as const, reasonCode: 'OWNER_PATH_REQUIRED', remote: true,
  })),
];

function createStarterSubscriptionsPrivacyContributor(): PersonalDataContributor<PgQueryExecutor> {
  return {
    id: 'subscriptions',
    version: 'subscriptions.privacy-veto.v1',
    ownedResources: ['subscriptions.lifecycle'],
    async prepareErasure(db) { await db.query('LOCK TABLE public.subscriptions IN SHARE MODE'); },
    async export(db, subject) {
      const rows = subject.contactId
        ? (await db.query('SELECT id, status FROM public.subscriptions WHERE client_id = $1 ORDER BY id', [subject.contactId])).rows : [];
      return {
        contributorId: 'subscriptions',
        version: 'subscriptions.privacy-veto.v1',
        data: rows.map(row => ({ id: String(row.id), status: String(row.status) })),
        coverage: { complete: false, included: ['subscription IDs and statuses'], unavailable: ['full subscription export', 'processor obligations'] },
        obligations: starterSubscriptionObligations,
      };
    },
    async assessErasure(db, subject) {
      if (subject.contactId) {
        const rows = (await db.query('SELECT id, status FROM public.subscriptions WHERE client_id = $1 ORDER BY id', [subject.contactId])).rows;
        if (rows.some(row => row.status === 'active')) throw new PrivacyRefusal('PRIVACY_ACTIVE_SUBSCRIPTION');
        if (rows.some(row => row.status === 'paused')) throw new PrivacyRefusal('PRIVACY_RESUMABLE_SUBSCRIPTION');
        if (rows.some(row => row.status !== 'cancelled')) throw new PrivacyRefusal('PRIVACY_ASSESSMENT_UNAVAILABLE');
      }
      return { obligations: starterSubscriptionObligations };
    },
    async eraseOrRetain(_db, _subject, assessment) {
      return { contributorId: 'subscriptions', version: 'subscriptions.privacy-veto.v1', obligations: assessment.obligations };
    },
  };
}

/** Native data owners are registered including identity, subscriptions, destination v2, and tax calculations. */
export function createStarterPersonalDataRegistry(additional: readonly PersonalDataContributor<PgQueryExecutor>[] = []) {
  return createPersonalDataContributorRegistry<PgQueryExecutor>([
    ...additional,
    createIdentityPersonalDataContributor(createPostgresPrivacyStore(), starterIdentityPrivacyPolicy, randomUUID),
    createStarterSubscriptionsPrivacyContributor(),
    createOrderContactPrivacyContributor(),
    createCustomerBillingPrivacyContributor(),
    createCustomerSavedAddressPrivacyContributor(),
    createCustomerPreferencePrivacyContributor(),
    createFulfillmentParcelContactPrivacyContributor(),
    createDestinationReceiptPrivacyContributor(),
    createDestinationDocumentPrivacyContributor(),
    createTaxCalculationPrivacyContributor(),
    createEcommerceEventPrivacyContributor(),
    createAccountEventPrivacyContributor({ read: null, assess: null }),
  ], {
    requiredContributorIds: [
      'identity', 'subscriptions', 'account-support', 'fulfillment-parcel-contacts', 'customer-billing',
      'customer-saved-addresses', 'customer-preferences', 'destination-receipts', 'destination-documents',
      'tax-calculations', 'communication-events', 'starter-checkout-contacts',
    ],
  });
}

export interface OwnedPaymentRailModuleLike {
  readonly ownedCardSetup?: HostedCardSetup;
  readonly ownedPaymentAdapters?: readonly PaymentAdapter[] | undefined;
  readonly ownedPaymentElement?: OwnedPaymentElement | undefined;
  readonly createOwnedPaymentRail?: (input?: {
    adapters?: readonly PaymentAdapter[];
    executor?: PaymentProviderExecutor;
    railMode?: 'test' | 'live';
    truth?: PostgresPaymentTruthOptions;
    resolveMethodOwner?: Parameters<typeof createPostgresProviderPaymentRail>[0]['resolveMethodOwner'];
    resolveSavedMethodOwner?: Parameters<typeof createPostgresProviderPaymentRail>[0]['resolveSavedMethodOwner'];
    composeWebhook?: Parameters<typeof createPostgresProviderPaymentRail>[0]['composeWebhook'];
    afterProcessed?: Parameters<typeof createPostgresProviderPaymentRail>[0]['afterProcessed'];
  }) => { mode: 'sandbox' | 'provider'; rails: ReadonlyMap<string, PostgresProviderPaymentRail> };
}

/** Resolves the configured payment adapter and browser payment element from options or owned/payment-rail.ts. */
export function resolveOwnedPaymentComposition(
  ownedRailModule: OwnedPaymentRailModuleLike | undefined,
  options?: {
    paymentRail?: PostgresProviderPaymentRail;
    paymentAdapter?: PaymentAdapter;
    paymentElement?: ApplicationBindings['paymentElement'];
  },
): {
  configuredPaymentAdapter: PaymentAdapter | undefined;
  paymentElement: ApplicationBindings['paymentElement'];
} {
  const ownedAdapters = ownedRailModule?.ownedPaymentAdapters ?? [];
  if (!options?.paymentAdapter && ownedAdapters.length > 1) {
    throw new RangeError('starter_multiple_payment_adapters_unsupported: configure at most one adapter in ownedPaymentAdapters.');
  }
  const configuredPaymentAdapter = options?.paymentAdapter ?? ownedAdapters[0];
  let paymentElement = options?.paymentElement;
  if (!paymentElement && (options?.paymentRail || configuredPaymentAdapter) && ownedRailModule) {
    paymentElement = ownedRailModule.ownedPaymentElement;
  }
  return { configuredPaymentAdapter, paymentElement };
}

/** Loads optional `owned/payment-rail.ts` without static import coupling when absent in upgraded stores. */
export async function loadOwnedPaymentRailModule(): Promise<OwnedPaymentRailModuleLike | undefined> {
  const ownedRail = new URL('../owned/payment-rail.ts', import.meta.url);
  return existsSync(ownedRail)
    ? await import(ownedRail.href) as OwnedPaymentRailModuleLike
    : undefined;
}

export interface RequestedProviderStatus {
  readonly requested: string;
  readonly bound: boolean;
  readonly boundKind: string | null;
  readonly localDefault: boolean;
}

export interface ResolvedProviderBindings {
  readonly payments: RequestedProviderStatus;
  readonly tax: RequestedProviderStatus;
  readonly email: RequestedProviderStatus;
  readonly shipping: RequestedProviderStatus;
}

const normalizeProviderName = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]/gu, '');
const taxAdapterMatches = (requested: string, boundAdapter: string): boolean => {
  const req = normalizeProviderName(requested), bound = normalizeProviderName(boundAdapter);
  return req === bound || (req === referenceCardProvider && bound === `${referenceCardProvider}tax`);
};

function defaultOwnedBrief(): URL {
  const starterDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const appRoot = basename(starterDir) === '_managed' ? dirname(starterDir) : starterDir;
  return pathToFileURL(join(appRoot, 'owned', 'brief.ts'));
}

function unreadableBriefProviders(observed: string): Error {
  return completeRefusal(
    'starter_brief_providers_unreadable',
    'owned/brief.ts',
    observed,
    'An upgraded brief store whose owned/brief-store.ts omits config.briefProviders must read providers from owned/brief.ts; falling back to local defaults is refused.',
    'Repair syntax or export errors in owned/brief.ts, or update owned/brief-store.ts to attach briefProviders onto StoreConfig.',
  );
}

/** Falls back to `owned/brief.ts` providers when an upgraded brief store's `owned/brief-store.ts` omits `config.briefProviders`. */
export async function resolveEffectiveBriefProviders(
  config: StoreConfig,
  briefFile?: URL,
): Promise<StoreConfig['briefProviders']> {
  if (config.briefProviders) return config.briefProviders;
  if (!config.soleStore) return undefined;
  const ownedBrief = briefFile ?? defaultOwnedBrief();
  if (!existsSync(ownedBrief)) return undefined;
  let loaded: unknown;
  try {
    loaded = await import(ownedBrief.href);
  } catch {
    throw unreadableBriefProviders('The store brief module owned/brief.ts could not be loaded.');
  }
  if (!isRecord(loaded) || !Object.hasOwn(loaded, 'brief')) {
    throw unreadableBriefProviders('The store brief module owned/brief.ts does not export `brief`.');
  }
  if (loaded.brief === null || loaded.brief === undefined) return undefined;
  if (!isRecord(loaded.brief) || !isRecord(loaded.brief.providers)) {
    throw unreadableBriefProviders('The exported `brief` in owned/brief.ts is missing a `providers` object.');
  }
  if (isRecord(loaded.brief.store) && typeof loaded.brief.store.id === 'string' && loaded.brief.store.id !== config.id) return undefined;
  const p = loaded.brief.providers;
  const defaults = { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' } as const;
  for (const slot of ['payments', 'email', 'tax', 'shipping'] as const) {
    if (p[slot] !== undefined && typeof p[slot] !== 'string') {
      throw unreadableBriefProviders(`The exported \`brief.providers.${slot}\` in owned/brief.ts must be a string.`);
    }
  }
  return {
    payments: (p.payments as string | undefined) ?? defaults.payments,
    email: (p.email as string | undefined) ?? defaults.email,
    tax: (p.tax as string | undefined) ?? defaults.tax,
    shipping: (p.shipping as string | undefined) ?? defaults.shipping,
  };
}

/** Compares brief-requested provider names against actual bound adapters; a configured name alone is never a binding. */
export function resolveProviderBindingStatus(
  config: StoreConfig,
  mounted: { paymentKind?: string | null; taxAdapterKind?: string | null; emailMode?: string; fulfillmentKind?: string | null } = {},
): ResolvedProviderBindings {
  const briefProviders = config.briefProviders;
  if (!briefProviders) {
    const paymentKind = mounted.paymentKind ?? 'simulator';
    const taxKind = mounted.taxAdapterKind ?? (config.purchase.taxBasis === 'tax_exclusive' ? 'external' : 'none');
    const emailKind = mounted.emailMode ?? 'capture';
    return {
      payments: { requested: paymentKind, bound: true, boundKind: paymentKind, localDefault: paymentKind === 'simulator' },
      tax: { requested: taxKind, bound: true, boundKind: taxKind, localDefault: taxKind === 'none' },
      email: { requested: emailKind, bound: true, boundKind: emailKind, localDefault: emailKind === 'capture' },
      shipping: { requested: mounted.fulfillmentKind ?? 'manual', bound: true, boundKind: mounted.fulfillmentKind ?? 'manual', localDefault: !mounted.fulfillmentKind },
    };
  }
  const match = (requested: string, boundKind: string | null, local: boolean, same = (a: string, b: string) => normalizeProviderName(a) === normalizeProviderName(b)): RequestedProviderStatus =>
    local ? { requested, bound: true, boundKind: requested, localDefault: true }
      : { requested, bound: boundKind !== null && same(requested, boundKind), boundKind, localDefault: false };
  return {
    payments: match(briefProviders.payments, mounted.paymentKind ?? null, briefProviders.payments === 'simulator'),
    tax: match(briefProviders.tax, mounted.taxAdapterKind ?? null,
      (briefProviders.tax === 'none' && config.purchase.taxBasis !== 'tax_exclusive')
      || (briefProviders.tax === 'local-test-table' && usesExplicitLocalTestTaxTable(config)), taxAdapterMatches),
    email: briefProviders.email === 'capture'
      ? { requested: 'capture', bound: true, boundKind: 'capture', localDefault: true }
      : { requested: briefProviders.email, bound: mounted.emailMode === 'test', boundKind: mounted.emailMode === 'test' ? briefProviders.email : null, localDefault: false },
    shipping: match(briefProviders.shipping, mounted.fulfillmentKind ?? null, briefProviders.shipping === 'manual'),
  };
}

function unboundProviderAction(kind: 'payments' | 'tax', requested: string): ActionBinding {
  const { code, observed, cause, fix, recheck } = unboundProviderRefusal(kind, requested);
  const answer = { ok: false as const, code, status: 503 as const, message: `Observed: ${observed} Cause: ${cause} Recheck: ${recheck}`, fix };
  const action: ActionBinding = async () => answer;
  action.readsCheckoutReceipt = true;
  action.unboundProviderRefusal = true;
  return action;
}

/** The host cannot see the key of a ready-made adapter, so a store with an explicit mode uses the simulator only. */
export async function assertNoMountedPayment(config: StoreConfig, loadSlot: () => Promise<StoreProviderBindings | undefined>): Promise<'legacy' | 'simulator'> {
  const { legacy } = storeMode(config);
  let refusal;
  try {
    const slot = await loadSlot();
    refusal = mountedPaymentRefusal(slot, Boolean((await loadOwnedPaymentRailModule())?.ownedPaymentAdapters?.length));
  } catch (error) {
    // A legacy store meets the same load failure later, exactly where it did before this check.
    if (!legacy) throw error;
  }
  if (refusal) {
    if (!legacy) throw refusal;
    warnLegacyStore('payment_test_key_required', refusal.observed);
  }
  return legacy ? 'legacy' : 'simulator';
}

/** Loads optional `owned/tax-adapter.ts` without static import coupling when absent in upgraded stores. */
export async function loadOwnedTaxQuoteAdapter(): Promise<TaxCalculationPortV1 | undefined> {
  const ownedTax = new URL('../owned/tax-adapter.ts', import.meta.url);
  if (!existsSync(ownedTax)) return undefined;
  const mod = await import(ownedTax.href) as {
    taxQuoteAdapter?: TaxCalculationPortV1 | undefined;
    createOwnedTaxQuoteAdapter?: (input?: { adapter?: TaxCalculationPortV1 | undefined }) => { adapter: TaxCalculationPortV1 | null };
  };
  if (mod.createOwnedTaxQuoteAdapter) {
    return mod.createOwnedTaxQuoteAdapter({ adapter: mod.taxQuoteAdapter }).adapter ?? undefined;
  }
  const candidate = mod.taxQuoteAdapter;
  if (!candidate) return undefined;
  if (
    candidate.contractVersion !== 'platform.tax-calculation.v1'
    || typeof candidate.capabilities !== 'function'
    || typeof candidate.quote !== 'function'
    || typeof candidate.readFiscalValidity !== 'function'
    || typeof candidate.closeCalculation !== 'function'
    || typeof candidate.commit !== 'function'
    || typeof candidate.reverse !== 'function'
  ) {
    throw new TypeError('owned_tax_adapter_methods_required');
  }
  return candidate;
}

export async function loadOwnedEmailModule() {
  const ownedEmail = new URL('../owned/email-transport.ts', import.meta.url);
  return existsSync(ownedEmail) ? await import(ownedEmail.href) as OwnedTestEmail & {
    createOwnedEmailTransport?: (input?: { transport?: EmailTransport }) => {
      mode: 'sandbox' | 'provider';
      transport: EmailTransport;
    };
    readOwnedTestEmailStatus?: import('./email-status.ts').ReadEmailStatus;
  } : undefined;
}

export async function composeStoreEmail(connectionString: string, pool: pg.Pool, config: StoreConfig, options: StoreEmailOptions) {
  const createTransport = options.createTransport ?? (options.env.OPENLUP_EMAIL_MODE === 'test'
    ? await testEmailTransport(await loadOwnedEmailModule(), options.env) : undefined);
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString }, { pool });
  return createStoreEmailDelivery({ env: options.env, receipts, signs: storeMailSigns(config),
    ...(createTransport ? { createTransport } : {}) });
}

/** Positively establishes manual stock count authority only when owned/fulfillment-adapter.ts declares it. */
export function resolveOwnedStockCountAuthority(
  composition: {
    readonly mode?: unknown;
    readonly registry?: unknown;
    readonly stockAuthority?: unknown;
  } | undefined,
  fulfillmentAdapters?: readonly FulfillmentProviderAdapter[],
): StockCountAuthority {
  if (fulfillmentAdapters?.length) return { kind: 'provider_owned' };
  if (!isRecord(composition)) return { kind: 'unavailable' };
  if (composition.mode === 'provider' || composition.stockAuthority === 'provider' || composition.registry != null) {
    return { kind: 'provider_owned' };
  }
  if (composition.mode === 'sandbox' && composition.registry === null && composition.stockAuthority === 'manual') {
    return { kind: 'manual' };
  }
  return { kind: 'unmarked' };
}

/** Local demonstration only. Publication uses a private credential on the same database. */
export async function composeNativeBindings(connectionString: string, origin: OriginPolicy, config: StoreConfig, quoteAcceptanceKeyring?: PromotionAcceptanceKeyring,
  publicationPassword?: string, options?: {
    onQuoteDiagnostic?: import('./quote-composition.ts').QuoteDiagnosticSink;
    readinessJobs?: boolean;
    localStorefrontTrial?: true;
    savedCartPool?: pg.Pool;
    staff?: TrustedStaff;
    returnRefunds?: import('./renewal-review.ts').RecoveryReporting;
    decideReturnStock?: StoreReturnStockBinding;
    recoveryReporting?: import('./renewal-review.ts').RecoveryReporting;
    requesterKey?: (request: IncomingMessage) => string | undefined;
    taxAdapter?: TaxCalculationPortV1;
    captureDirectory?: string;
    taxLifecycle?: UsTaxLifecycleBridge;
    channelKey?: string;
    paymentRail?: PostgresProviderPaymentRail;
    /** Test-only reference card binding for one gross box and one loose item. */
    grossBoxPayment?: { installationRef: string; accountRef: string };
    cardSetup?: HostedCardSetup;
    /** The offline fixture uses an explicit marker. Provider test accounts use the adapter scope. */
    paymentAdapter?: PaymentAdapter & { offlineMixedCard?: true };
    paymentRailMode?: 'test' | 'live';
    paymentElement?: ApplicationBindings['paymentElement'];
    fulfillmentAdapters?: readonly FulfillmentProviderAdapter[];
    emailTransport?: EmailTransport;
    email?: StoreEmailOptions;
    invoiceProvider?: InvoiceProviderPort;
    otpSecret?: string;
    oauthCookieSecret?: string;
    oauthProviders?: readonly ConfiguredOauthProvider[];
  }): Promise<ApplicationBindings> {
  const localStorefrontTrial = options?.localStorefrontTrial === true;
  const requesterKey = options?.requesterKey === undefined ? requesterKeyFor : checkedRequesterKey(options.requesterKey);
  const readinessPrincipal = options?.readinessJobs === true && isRecord(config) ? catalogueWatchdogPrincipalId(config) : undefined;
  if (!isRecord(config) || !isRecord(config.inventory) || !isRecord(config.inventory.renewalProtection) || !isRecord(config.checkoutRecoveryReminders)) {
    throw new Error('OPENLUP_E_STARTER_STORE_CONFIG_REQUIRED\n'
      + 'Observed: The third argument is missing a starter StoreConfig.\n'
      + 'Cause: Native composition needs the selected configuration for its installed-policy checks.\n'
      + 'Fix: Pass the selected StoreConfig as argument three and the optional keyring as argument four.\n'
      + 'Recheck: Rerun the same readiness check or startup after correcting the call.');
  }
  const briefProviders = await resolveEffectiveBriefProviders(config);
  // Computed specifiers let upgraded stores typecheck without optional owned seam modules.
  const ownedRailModule = await loadOwnedPaymentRailModule();
  if (localStorefrontTrial) {
    const refusal = mountedPaymentRefusal(options, Boolean(ownedRailModule?.ownedPaymentAdapters?.length), 'composeNativeBindings');
    if (refusal) throw refusal;
    if (!localTrialDatabase(connectionString)) throw storeRefusal('starter_trial_local_database_required', 'connectionString',
      'The trial database URL is outside the local profile.');
  }
  const { configuredPaymentAdapter, paymentElement } = resolveOwnedPaymentComposition(ownedRailModule, options);
  const ownedTaxAdapter = options?.taxAdapter || options?.taxLifecycle ? undefined : await loadOwnedTaxQuoteAdapter();
  const ownedFulfillment = new URL('../owned/fulfillment-adapter.ts', import.meta.url);
  const ownedFulfillmentComposition = existsSync(ownedFulfillment)
    ? (await import(ownedFulfillment.href) as {
      createOwnedFulfillmentRegistry?: (input?: { adapters?: readonly FulfillmentProviderAdapter[] }) => {
        mode: 'sandbox' | 'provider';
        registry: FulfillmentProviderRegistry | null;
        stockAuthority?: 'manual' | 'provider';
      };
    }).createOwnedFulfillmentRegistry?.(options?.fulfillmentAdapters ? { adapters: options.fulfillmentAdapters } : {})
    : undefined;
  const stockCountAuthority = resolveOwnedStockCountAuthority(ownedFulfillmentComposition, options?.fulfillmentAdapters);
  const ownedEmailComposition = (await loadOwnedEmailModule())?.createOwnedEmailTransport?.(
    options?.emailTransport ? { transport: options.emailTransport } : {});
  const ownedInvoice = new URL('../owned/invoice-provider.ts', import.meta.url);
  const ownedInvoiceComposition = existsSync(ownedInvoice)
    ? (await import(ownedInvoice.href) as {
      createOwnedInvoiceProvider?: (input?: { provider?: InvoiceProviderPort }) => {
        mode: 'sandbox' | 'provider';
        provider: InvoiceProviderPort | null;
      };
    }).createOwnedInvoiceProvider?.(options?.invoiceProvider ? { provider: options.invoiceProvider } : {})
    : undefined;
  // A mount counts even when the optional owned file that would compose it is absent.
  refuseUnusedProviderSeams({
    fulfillment: Boolean(options?.fulfillmentAdapters?.length) || ownedFulfillmentComposition?.mode === 'provider' || ownedFulfillmentComposition?.registry != null,
    email: options?.emailTransport !== undefined || ownedEmailComposition?.mode === 'provider',
    invoicing: options?.invoiceProvider !== undefined || ownedInvoiceComposition?.mode === 'provider' || ownedInvoiceComposition?.provider != null,
  });
  const pool = new pg.Pool({ connectionString, max: 4 });
  const publication = publicationPassword === undefined ? undefined : (() => {
    const url = new URL(connectionString);
    url.username = 'openlup_catalog_publication';
    url.password = publicationPassword;
    url.searchParams.delete('user');
    url.searchParams.delete('password');
    return createPostgresRoleFreeTransactionLane<PgQueryExecutor>({ connectionString: url.href });
  })();
  try {
    // Direct trial composition bypasses the normal server startup check.
    if (localStorefrontTrial) await assertStoreDatabase(pool, config);
    if (publication) {
      if (!/^[a-f0-9]{64}$/u.test(publicationPassword!)) throw new Error('starter_catalogue_publication_password_invalid');
      await publication.run(async db => {
        const { rows } = await db.query(`SELECT session_user = 'openlup_catalog_publication'
          AND current_user = session_user AND rolcanlogin AND NOT rolinherit AND NOT rolsuper
          AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = r.oid OR roleid = r.oid) AS allowed
          FROM pg_catalog.pg_roles r WHERE rolname = current_user`);
        if (rows[0]?.allowed !== true) throw new Error('starter_catalogue_publication_login_invalid');
      }).catch(() => { throw new Error('starter_catalogue_publication_login_invalid'); });
    }
    if (!await assertRestrictedRuntimeRole(pool)) throw new Error('starter_runtime_connection_required');
    const ledger = await pool.query(`SELECT routine IS NOT NULL AS present,
      pg_catalog.has_function_privilege(current_user, routine, 'EXECUTE') AS executable
      FROM (SELECT pg_catalog.to_regprocedure(
        'public.commerce_record_checkout_attempt(text,text,text,bigint,bigint,bigint,bigint,bigint)'
      )::oid AS routine) AS checkout_ledger`).catch(() => {
      throw new Error('starter_checkout_attempt_ledger_check_failed');
    });
    if (!Array.isArray(ledger.rows) || ledger.rows.length !== 1) throw new Error('starter_checkout_attempt_ledger_check_failed');
    const readiness = ledger.rows[0];
    if (readiness?.present === false) throw new Error('starter_checkout_attempt_ledger_missing');
    if (readiness?.present !== true || typeof readiness.executable !== 'boolean')
      throw new Error('starter_checkout_attempt_ledger_check_failed');
    if (!readiness.executable) throw new Error('starter_checkout_attempt_ledger_execute_required');
    const installed = await readRenewalStockProtectionPolicy(pool);
    const reminders = await readCheckoutRecoveryReminderSchedule(pool);
    if (config.policyAuthority !== 'database') {
      const expected = config.inventory.renewalProtection;
      if (installed.revision !== expected.revision || installed.renewalProtectionDays !== expected.renewalProtectionDays) {
        throw new Error('starter_installed_policy_drift');
      }
      assertReminderSchedule(config, reminders);
    }
    if (!(await pool.query("SELECT to_regprocedure('public.invoicing_capture_duty_with_buyer(text,text,uuid,uuid,jsonb,timestamp with time zone)') IS NOT NULL AS ready")).rows[0]?.ready)
      throw new Error('starter_billing_installation_required');
  } catch (error) { await Promise.all([pool.end(), publication?.close()]); throw error; }
  const hasPlatformSessions = (await pool.query("SELECT to_regclass('public.platform_sessions') IS NOT NULL AS ready").catch(() => ({ rows: [] }))).rows[0]?.ready === true;
  const sessions: SessionStore = hasPlatformSessions
    ? createPostgresSessionStore(pool, origin.secureCookies, undefined, { partitioned: origin.partitionedCookies })
    : createSessions(origin.secureCookies, undefined, { partitioned: origin.partitionedCookies });
  const gateway = createPostgresDataGateway({ connectionString }, { poolFactory: () => pool });
  const operators = createPostgresOperatorIdentityStore({ connectionString });
  const oms = createPostgresCommerceOmsControlPlane(pool);
  const otpSecret = options?.otpSecret ?? randomBytes(32).toString('hex');
  const oauthCookieSecret = options?.oauthCookieSecret ?? otpSecret;
  const oauthProviders = options?.oauthProviders ?? [];
  const accountLinks = createPostgresAccountLinkStore({ connectionString }, { pool });
  const customerOtpStore = createPostgresCustomerOtpStore({ connectionString }, { pool, otpSecret });
  const operatorOtpStore = createPostgresOperatorOtpStore({ connectionString }, { pool, otpSecret });
  // Private captured mailbox; never an HTTP route, response payload or log.
  const configuredCaptureDirectory = options?.captureDirectory?.trim();
  const envDataDir = env.OPENLUP_DATA_DIR?.trim();
  const captureDirectory = resolve(configuredCaptureDirectory || (envDataDir ? resolve(envDataDir, 'captured-messages') : '.context/captured-messages'));
  const privateCapture = configuredCaptureDirectory || envDataDir ? createPrivateCapture(captureDirectory) : undefined;
  const delivery = await composeStoreEmail(connectionString, pool, config, options?.email ?? { env });
  const identity = identityMail(config, delivery, captureDirectory);
  const challenges = (actor: 'customer' | 'operator') => createCapturedCustomerChallengeDelivery(async message => {
    await identity.send(actor, message);
  });
  const resolved = resolveCustomerSessionBinding({ PLATFORM_BUNDLE: 'node-postgres', DATABASE_URL: connectionString },
    { pool, issuer: sessions.issuer('customer'), delivery: challenges('customer') });
  if (!resolved.binding) { await Promise.all([pool.end(), publication?.close()]); throw new Error('starter_customer_session_binding_required'); }
  const customer = resolved.binding;
  const operator = createOperatorSessionService({ store: operators, delivery: challenges('operator'), issuer: sessions.issuer('operator') });
  const operatorAuth = createOperatorAdminAuth({ authority: operators, verifier: {
    async verifyAccessToken(token) {
      const found = await Promise.resolve(sessions.read({ headers: { cookie: 'starter_session=' + token } }));
      return found?.session.kind === 'operator'
        ? { principalId: found.session.principalId, email: null, emailVerified: false } : null;
    },
  } });
  const asCustomer = <T>(principalId: string, work: (db: PgGatewayClient) => Promise<T>) =>
    gateway.asActor({ role: 'authenticated', sub: principalId }, db => work(db as PgGatewayClient));
  const runtimeLane = createPostgresRoleFreeTransactionLane<PgQueryExecutor>({ connectionString }, { pool });
  const boxCommands = createPostgresRoleFreeTransactionLane<PgGatewayClient>({ connectionString }, { pool });
  const capabilities = composeExistingCapabilities({ executor: pool, customerSupportPool: pool, connectionString,
    publication, runtimeLane, boxCommands, asOperator: asCustomer });
  const contacts = createPostgresContactClientRegistrar({ connectionString });
  const checkoutRecoveryTokenLane = createPostgresRoleFreeTransactionLane({ connectionString });
  const storefront = composeCatalogueStorefront(runtimeLane);
  const recovery = {
    tokens: createPostgresCheckoutRecoveryTokenPort(checkoutRecoveryTokenLane),
    deliver: async (input: Parameters<ReturnType<typeof createCheckoutRecoveryDelivery>>[0]) => {
      const admittedOrigin = input.context.actor.requestOrigin;
      if (!admittedOrigin) throw new Error('starter_recovery_origin_required');
      const capture = privateCapture ?? createPrivateCapture();
      const deliver = createCheckoutRecoveryDelivery(admittedOrigin, async message => {
        const messageKey = `checkout-recovery:${message.orderRef.toLowerCase()}`;
        const contact = { kind: message.kind, orderRef: message.orderRef, email: message.email,
          locale: input.locale, origin: admittedOrigin, channelKey };
        const body = signedBody(config, message.body, input.locale);
        const result = await delivery.send({ messageKey, recipient: message.email, subject: message.subject,
          body, templateReference: 'template:checkout-recovery:' + input.locale },
        () => capture.writeOnce(messageKey, { ...message, ...contact, body }));
        if (result.state !== 'accepted' && result.state !== 'captured') throw new Error('starter_checkout_mail_' + result.state);
      });
      await deliver(input);
    },
  };
  const personalData = createStarterPersonalDataRegistry();
  const destinationV2 = destinationV2Capabilities({ rail: 'native', installed: true, issuanceEnabled: true, privacyRegistry: personalData });
  const taxLane = createPostgresRoleFreeTransactionLane<PgQueryExecutor>({ connectionString }, { pool });
  const explicitLocalTax = !options?.taxAdapter && !options?.taxLifecycle && !ownedTaxAdapter && usesExplicitLocalTestTaxTable(config);
  const effectiveTaxLifecycle = options?.taxLifecycle
    ?? (!options?.taxAdapter && ownedTaxAdapter && config.purchase.taxBasis === 'tax_exclusive' && config.purchase.taxExclusive
      ? createUsTaxLifecycleBridge({ config, adapter: ownedTaxAdapter })
      : explicitLocalTax
        ? createUsTaxLifecycleBridge({ config })
        : undefined);
  const effectiveTaxAdapter = options?.taxAdapter ?? effectiveTaxLifecycle?.taxAdapter ?? ownedTaxAdapter;
  const externalTaxKind = options?.taxAdapter
    ? options.taxAdapter.capabilities().scope.adapter
    : ownedTaxAdapter
      ? ownedTaxAdapter.capabilities().scope.adapter
      : options?.taxLifecycle && !options.taxLifecycle.offline
        ? options.taxLifecycle.taxAdapter.capabilities().scope.adapter
        : null;
  const exclusiveTax = effectiveTaxAdapter && destinationV2.destinationAddressV2.available
    ? {
      pool,
      lane: taxLane,
      privacyRegistry: personalData,
      taxAdapter: effectiveTaxAdapter,
      offline: !options?.taxAdapter && effectiveTaxLifecycle?.offline === true,
      ...(effectiveTaxLifecycle
        ? {
          linkCalculationId: effectiveTaxLifecycle.linkCalculationId,
          getPostingSnapshot: effectiveTaxLifecycle.getPostingSnapshot,
        }
        : {}),
    }
    : undefined;
  const taxPosting = effectiveTaxLifecycle
    ? createTaxPosting({ pool, taxLifecycle: effectiveTaxLifecycle, includeSubscriptions: config.purchase.taxBasis === 'tax_exclusive' })
    : undefined;
  const webhookActivation = createInitialPurchaseActivation(pool);
  const paymentMethodStore = createPostgresPaymentMethodStore(pool);
  let cardSetup: ReturnType<typeof composeCardSetup>;
  const activePaymentRail = options?.paymentRail
    ?? (configuredPaymentAdapter
      ? (() => {
        const adapter = configuredPaymentAdapter;
        const mode = options?.paymentRailMode ?? config.purchase.taxExclusive?.mode ?? 'test';
        const codec = createNativeRenewalCodec();
        const withRenewalTx = careTransaction(pool);
        const settlement = (db: PgQueryExecutor) => createPostgresRenewalSettlementPort(db, codec, withRenewalTx);
        const renewalRef: { current?: PostgresProviderRenewalBinding } = {};
        const composeRenewalThenTax = (
          event: NormalizedProviderPaymentWebhook,
          control: PaymentWebhookControlPort,
        ): PaymentWebhookControlPort => {
          // The renewal decides first: the refund of a renewal that ended unpaid has no paid order to change.
          const renewalInner = (ev: NormalizedProviderPaymentWebhook, ctrl: PaymentWebhookControlPort): PaymentWebhookControlPort => {
            const refund = settleRefundWebhook(pool, adapter, ev, ctrl, db => createPostgresPaymentWebhookControlPort(db, config.purchase.sandbox));
            return renewalRef.current ? renewalRef.current.composeWebhook(ev, refund) : refund;
          };
          return taxPosting
            ? composeWebhookWithTaxLifecycle(pool, taxPosting, renewalInner)(event, control)
            : renewalInner(event, control);
        };
        type AfterProcessed = NonNullable<Parameters<typeof createPostgresProviderPaymentRail>[0]['afterProcessed']>;
        const railConfig: Parameters<typeof createPostgresProviderPaymentRail>[0] & { afterProcessed: AfterProcessed } = {
          executor: pool,
          adapter,
          mode,
          truth: config.purchase.sandbox,
          resolveMethodOwner: async (evidence) => {
            // Hosted setup is confirmed on the account. A delayed registration
            // webhook must never upsert an old card or supersede a newer one.
            if (cardSetup) return null;
            const intentRef = evidence.intentRef;
            if (typeof intentRef === 'string' && uuid(intentRef)) {
              const { rows } = await pool.query<{ client_id: string }>(
                `SELECT o.client_id
                 FROM public.commerce_settlement_intents i
                 JOIN public.commerce_orders o ON o.id = i.order_id
                 WHERE i.id = $1::uuid LIMIT 1`,
                [intentRef],
              );
              if (rows[0]?.client_id) return { clientId: String(rows[0].client_id), subscriptionId: null };
            }
            const stored = await paymentMethodStore.read(evidence.provider, evidence.methodRef);
            return stored ? { clientId: stored.client_id, subscriptionId: stored.subscription_id } : null;
          },
          resolveSavedMethodOwner: async (evidence) => {
            const intentRef = evidence.intentRef;
            if (typeof intentRef === 'string' && uuid(intentRef)) {
              const { rows } = await pool.query<{ client_id: string }>(
                `SELECT o.client_id
                 FROM public.commerce_settlement_intents i
                 JOIN public.commerce_orders o ON o.id = i.order_id
                 WHERE i.id = $1::uuid LIMIT 1`,
                [intentRef],
              );
              if (rows[0]?.client_id) return { clientId: String(rows[0].client_id), subscriptionId: null };
            }
            // Only the store's intent names the owner. A saved method without one would leave a paid subscription without a card,
            // so the event fails and the provider repeats it.
            throw new Error('starter_payment_intent_missing');
          },
          composeWebhook: composeRenewalThenTax,
          afterProcessed: async ({ event, paymentIntentId, resultStatus }) => {
            if (resultStatus !== 'succeeded' || !paymentIntentId || !uuid(paymentIntentId)) return;
            const { rows } = await pool.query<{
              id: string;
              client_id: string;
              currency_code: string;
              external_ref: string | null;
              metadata: Record<string, unknown> | null;
            }>(
              `SELECT o.id, o.client_id, o.currency_code, i.external_ref, o.metadata
               FROM public.commerce_settlement_intents i
               JOIN public.commerce_orders o ON o.id = i.order_id
               WHERE i.id = $1::uuid LIMIT 1`,
              [paymentIntentId],
            );
            const order = rows[0];
            if (!order || !isRecord(order.metadata) || !isRecord(order.metadata.quoteSnapshot)) return;
            const storedQuote = order.metadata.quoteSnapshot as unknown as CreateQuoteResponse | CreateExclusiveQuoteResponse;
            const context = storedQuote.quote?.context as Record<string, unknown> | undefined;
            if (!context || !isAcceptedSubscriptionPurchase(storedQuote)) return;
            const methodRef = event.reusableMethod?.providerMethodRef?.trim();
            if (context.purchaseSelection) {
              // Legacy selections stay on the sandbox. Both card paths and operator
              // repair share a lookup of the original verified attempt and saved method.
              const permitted = context.paymentChannel === 'offline_card' ? offlineMixedCard
                : context.paymentChannel === referenceCardProvider && mode === 'test' && matchesMixedPaymentScope(context, config, adapter);
              if (!methodRef || !permitted) return;
              // A duplicate success needs no repair once every obligation is
              // attached or refunded. Its original card may since have been revoked.
              if (Array.isArray(context.renewalGroups)) {
                const { rows: [receipt] } = await pool.query(
                  `SELECT count(*)=$2 AND bool_and(status IN ('active','refunded')) AS complete
                   FROM public.subscription_purchase_group_links($1,NULL)`,
                  [order.id, context.renewalGroups.length],
                );
                if (receipt?.complete) return;
              }
              const result = await repairPaidActivation(pool, config, order.id);
              if (result?.renewalAttachment !== 'complete') throw new Error('starter_renewal_attachment_pending');
              return;
            }
            const storedMethod = methodRef ? await paymentMethodStore.read(event.provider, methodRef) : null;
            if (!storedMethod || !storedMethod.active || storedMethod.status !== 'active'
              || storedMethod.client_id !== order.client_id) return;
            // Distinct verified events can report the same successful payment. The new
            // checkout records consent once, independently of provider delivery time.
            // Legacy purchases keep their original event-bound registration on replay.
            const acceptedAt = isRecord(context.termsDisclosure) ? context.termsDisclosure.acceptedAt : undefined;
            const checkoutConsent = typeof context.renewalScheduleRevision === 'string'
              && typeof acceptedAt === 'string' && Number.isFinite(Date.parse(acceptedAt));
            const activation = await webhookActivation.activateWithResult({
              editWindowHours: config.subscriptionCreation.editWindowHours,
              orderId: order.id,
              clientId: order.client_id,
              acceptedQuote: storedQuote,
              currency: order.currency_code,
              capturedReference: order.external_ref ?? paymentIntentId,
              settlementChannelKey: event.provider,
              methodFacts: {
                authorizationRef: checkoutConsent ? `payment-intent:${paymentIntentId}` : `provider-event:${event.providerEventId}`,
                unattendedChargeAuthorizedAt: checkoutConsent ? acceptedAt : event.occurredAt,
                payerAccountRef: storedMethod.provider_customer_ref,
                methodRef: storedMethod.provider_method_ref,
                methodEvidenceRef: storedMethod.id,
              },
              stockSourceKey: `starter-demo:${config.id}`,
              templateId: `starter:${config.id}`,
            });
            // Request redelivery while the paid activation is missing its durable terms.
            if (activation?.renewalAttachment === 'pending') throw new Error('starter_renewal_attachment_pending');
          },
        };
        // The buyer has paid, so the subscription starts before tax is asked. A failed start does not hold the sale back.
        const afterProcessed: AfterProcessed = async input => {
          const start = await railConfig.afterProcessed(input).then(() => undefined, (error: unknown) => ({ error }));
          const post = taxPosting && input.resultStatus === 'succeeded' && input.paymentIntentId && uuid(input.paymentIntentId)
            ? await taxPosting.postPaidOrder(input.paymentIntentId).then(() => undefined, (error: unknown) => ({ error })) : undefined;
          const failed = start ?? post;
          if (failed) throw failed.error;
        };
        const createRail = (executor: PaymentProviderExecutor) => {
          const ownedComposed = ownedRailModule?.createOwnedPaymentRail?.({
            adapters: [adapter],
            executor,
            railMode: railConfig.mode,
            truth: railConfig.truth,
            resolveMethodOwner: railConfig.resolveMethodOwner,
            resolveSavedMethodOwner: railConfig.resolveSavedMethodOwner,
            composeWebhook: railConfig.composeWebhook,
            afterProcessed,
          });
          return ownedComposed?.rails.get(adapter.capabilities.providerKind)
            ?? createPostgresProviderPaymentRail({ ...railConfig, afterProcessed, executor });
        };
        const rail = createRail(pool);
        if ((options?.channelKey ?? rail.provider) === rail.provider) {
          cardSetup = composeCardSetup(pool, rail, options?.cardSetup ?? ownedRailModule?.ownedCardSetup);
        }
        renewalRef.current = createPostgresProviderRenewalBinding({
          enabled: true,
          channelKey: adapter.capabilities.providerKind,
          executor: pool,
          withTransaction: withRenewalTx,
          codec,
          settlement,
          truth: config.purchase.sandbox,
          now: () => new Date().toISOString(),
          paymentRail: {
            ...rail,
            adapter: renewalAdapter(adapter, rail),
          },
          search: async () => [],
        });
        return cardSetup ? { ...rail, ingress: cardSetup.ingress(db => createRail(db).ingress) } : rail;
      })()
      : undefined);
  const providerStatus = resolveProviderBindingStatus(briefProviders ? { ...config, briefProviders } : config, {
    paymentKind: activePaymentRail?.provider ?? configuredPaymentAdapter?.capabilities.providerKind ?? null,
    taxAdapterKind: externalTaxKind,
    emailMode: delivery.mode,
    fulfillmentKind: options?.fulfillmentAdapters?.[0]?.capabilities.providerRef ?? null,
  });
  const paymentUnbound = !providerStatus.payments.bound;
  const taxUnbound = !providerStatus.tax.bound;
  const channelKey = options?.channelKey ?? activePaymentRail?.provider ?? (paymentUnbound ? providerStatus.payments.requested : 'sandbox');
  // Sandbox simulator writes need the sandbox channel, no mounted provider rail, and no unbound external payment provider.
  const sandboxWrites = channelKey === 'sandbox' && !activePaymentRail && !paymentUnbound;
  const offlineMixedCard = options?.paymentAdapter?.offlineMixedCard === true
    && options.paymentRailMode === 'test' && !options.paymentRail && activePaymentRail?.adapter === options.paymentAdapter;
  const actions: ApplicationBindings['actions'] = { ...capabilities.actions, 'storefront.catalogue': storefront.action,
    ...composeE4Capabilities(pool, async context => {
      const authorization = await operatorAuth.authorize(context.actor.sessionToken ?? '', { allowedRoles: ['admin'] });
      return authorization.ok && authorization.principalId.toLowerCase() === context.actor.operatorRef?.toLowerCase();
    }), ...composePurchaseCapabilities(pool, contacts, undefined, recovery, {
      ...(quoteAcceptanceKeyring ? { keyring: quoteAcceptanceKeyring } : {}),
      ...(exclusiveTax ? { exclusiveTax } : {}),
      ...(options?.onQuoteDiagnostic ? { onQuoteDiagnostic: options.onQuoteDiagnostic } : {}),
      channelKey, sandboxWrites, offlineMixedCard,
      ...(options?.grossBoxPayment && { grossBoxPayment: options.grossBoxPayment }),
      ...(activePaymentRail ? { paymentRail: activePaymentRail } : {}),
      bindContact(session) {
        // The contact registrar owns a nested unit of the native draft transaction.
        const borrowed = { async connect() {
          return { async query(statement: string, values?: unknown[]) {
            if (statement === 'BEGIN') return session.query('SAVEPOINT checkout_contact');
            if (statement === 'COMMIT') return session.query('RELEASE SAVEPOINT checkout_contact');
            if (statement === 'ROLLBACK') return session.query('ROLLBACK TO SAVEPOINT checkout_contact');
            if (statement === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') return { rows: [] };
            return session.query(statement, values);
          }, release() {} };
        } } as unknown as pg.Pool;
        return createPostgresContactClientRegistrar({ connectionString }, { pool: borrowed });
      },
    }),
    ...composeAuthenticatedRecovery(pool, { channelKey }), ...composeOperatorRecovery(pool, privateCapture, sandboxWrites && config.renewal.enabled), ...composeSubscriptionEditors(pool, quoteAcceptanceKeyring, exclusiveTax) };
  Object.assign(actions, composePortalCapabilities(pool, async context => {
    const auth = await operatorAuth.authorize(context.actor.sessionToken ?? '', { allowedRoles: ['admin'] });
    return auth.ok && auth.principalId.toLowerCase() === context.actor.operatorRef?.toLowerCase();
  }, quoteAcceptanceKeyring, privateCapture));
  const manualReturnStock = (mount?: Omit<ManualReturnStockMount, 'mode'>) => createManualReturnStockBinding({
    pool,
    sourceKey: `starter-demo:${config.id}`,
    providerRef: config.purchase.stock.providerRef,
    staleAfter: config.purchase.stock.staleAfter,
    stockCountAuthority,
    ...(mount?.readCondition ? { readCondition: mount.readCondition } : {}),
    ...(mount?.now ? { now: mount.now } : {}),
  });
  const decideReturnStock = options?.decideReturnStock
    ? options.decideReturnStock.mode === 'manual'
      ? manualReturnStock(options.decideReturnStock)
      : options.decideReturnStock
    : stockCountAuthority.kind === 'manual'
      ? manualReturnStock()
      : undefined;
  Object.assign(actions, composeAdminPortalActions({
    mail: { delivery, capture: privateCapture ?? createPrivateCapture() },
    ...(sandboxWrites && config.renewal.enabled ? { sandboxRetriesOnly: true, retryDunning: composeSandboxDunningRetry(pool, config) } : {}),
    ...(options?.staff ? staffBindings(options.staff) : {}),
    ...composeReturnRefunds(pool, activePaymentRail, options?.returnRefunds, taxPosting),
    orderRefunds: composeOrderRefunds(pool, activePaymentRail, taxPosting),
    ...(decideReturnStock ? { decideReturnStock } : {}),
    ...(options?.recoveryReporting ? { recoveryReporting: options.recoveryReporting } : {}),
    pool,
    resolveCatalogue: storefront.resolveCatalogue,
    sessions,
    stockCountAuthority,
    authorizeOperator: async context => {
      const auth = await operatorAuth.authorize(context.actor.sessionToken ?? '', { allowedRoles: ['admin'] });
      return auth.ok && auth.principalId.toLowerCase() === context.actor.operatorRef?.toLowerCase();
    },
  }));
  Object.assign(actions, composeExpiredRecovery(pool, checkoutRecoveryTokenLane, recovery.tokens, quoteAcceptanceKeyring, { channelKey, sandboxWrites, ...(privateCapture ? { capture: privateCapture } : {}) }));
  Object.assign(actions, composeSandboxRecoveryPayments(pool, checkoutRecoveryTokenLane, recovery.tokens, quoteAcceptanceKeyring, { sandboxWrites, ...(privateCapture ? { capture: privateCapture } : {}) }));
  actions['checkout.recoveryStart'] = async (payload, context) => {
    if (!context.actor.principalRef) return refused('customer_session_required');
    if (Object.keys(payload).some(key => !['orderRef', 'subscriptionRef', 'locale'].includes(key))) return refused('starter_input_invalid');
    return asCustomer(context.actor.principalRef, async db => {
      const response = { result: refused('starter_recovery_unavailable') as Awaited<ReturnType<ActionBinding>> };
      const handler = createCheckoutRecoveryStartHandler<typeof response>({ recoveryEnabled: () => true,
        authenticateUser: async () => ({ ok: true, userId: context.actor.principalRef! }),
        createPort: () => createPostgresCustomerCheckoutRecoveryStartPort(db), respond: portalResponder, lifetimeMs: sandboxRecoveryPolicy.buyerLifetimeMs });
      await handler({ method: 'POST', body: { ...(payload.orderRef !== undefined ? { orderId: payload.orderRef } : {}),
        ...(payload.subscriptionRef !== undefined ? { subscriptionId: payload.subscriptionRef } : {}) } }, response);
      return response.result;
    });
  };
  if (taxUnbound) {
    const refuseTax = unboundProviderAction('tax', providerStatus.tax.requested);
    for (const operation of ['offer.validate', 'checkout.create'] as const) actions[operation] = refuseTax;
  }
  if (paymentUnbound) {
    const refusePayment = unboundProviderAction('payments', providerStatus.payments.requested);
    const guarded = [
      ...(!taxUnbound ? (['checkout.create'] as const) : []),
      'payment.simulate', 'checkout.inlineRetry', 'checkout.tokenPay', 'payment.recover',
      'checkout.recoveryStart', 'checkout.recoverySimulate', 'checkout.payment', 'checkout.paymentSimulate',
    ] as const;
    for (const operation of guarded) actions[operation] = refusePayment;
    const recoveryOp = 'checkout.recovery' as const;
    const originalRecovery = actions[recoveryOp];
    if (originalRecovery) {
      actions[recoveryOp] = async (payload, context) =>
        payload.action === 'pay' || payload.action === 'simulate'
          ? refusePayment(payload, context)
          : originalRecovery(payload, context);
    }
  }
  const email = (value: unknown, limit: number): value is string => typeof value === 'string' && value.trim().length <= limit
    && operationTypes['auth.request'].input.shape.email.safeParse(value, { jitless: true }).success;
  const pad = (started: number) => setTimeout(Math.max(0, 400 - (Date.now() - started)));
  const verify = (kind: 'customer' | 'operator'): ActionBinding => async (payload, context) => {
    if (typeof payload.token !== 'string' || !operationTypes['auth.verify'].input.shape.token.safeParse(payload.token, { jitless: true }).success || !context.setCookie) return refused('starter_input_invalid');
    const session = await (kind === 'customer' ? customer.verifyChallenge(payload.token) : operator.verifyChallenge(payload.token));
    if (!session) return refused('starter_auth_invalid');
    await Promise.resolve(sessions.revoke(context.actor.sessionToken));
    context.setCookie(sessions.cookie(session.accessToken));
    return success({ expiresAt: session.expiresAt });
  };
  if (config.renewal.subscriptionCare.retention.pausePreset === '2_months') {
    const { default: fallback } = nativePauseChoices(config.renewal.subscriptionCare);
    console.warn(fallback
      ? `Native pause save offers use ${fallback} when retention.pausePreset is 2_months.`
      : 'Native pause save offers are unavailable when 2_months is the only allowed preset.');
  }
  actions['subscription.command'] = composeSubscriptionCommands(pool, quoteAcceptanceKeyring, exclusiveTax);
  Object.assign(actions, composeCareActions(pool));
  actions['auth.request'] = async (payload, context) => {
    if (!email(payload.email, context.config.purchase.inputLimits.email)) return refused('starter_input_invalid');
    const started = Date.now();
    const target = payload.email.trim();
    await identity.request(payload.locale, () => customer.requestChallenge(target));
    await pad(started);
    return success({ accepted: true });
  };
  actions['auth.verify'] = verify('customer');
  actions['auth.callback'] = verify('customer');
  actions['auth.operator'] = async (payload, context) => {
    if (Object.hasOwn(payload, 'token')) return verify('operator')(payload, context);
    if (!email(payload.email, context.config.purchase.inputLimits.email)) return refused('starter_input_invalid');
    const started = Date.now();
    const target = payload.email.trim();
    await identity.request(payload.locale, () => operator.requestChallenge(target, async () => { await pad(started); await context.accept?.(); }));
    return success({ accepted: true });
  };
  actions['auth.signOut'] = async (_payload, context) => {
    await Promise.resolve(sessions.revoke(context.actor.sessionToken));
    context.setCookie?.(sessions.clearCookie());
    return success({ signedOut: true });
  };
  if (config.offer.savedCartDays && options?.savedCartPool) {
    actions['account.cart'] = composeAccountCart(options.savedCartPool, sessions);
  }
  actions['account.read'] = async (payload, context) => {
    const principal = context.actor.principalRef;
    if (!principal) return refused('customer_session_required');
    const parsed = accountSchemas.nativeAccountReadInput.safeParse(payload);
    if (!parsed.success) return invalidCareInput();
    const { saveOfferFor } = parsed.data;
    const actor = careActor(context.actor);
    let offerId: string | undefined;
    if (saveOfferFor !== undefined) {
      if (!actor) return refused('customer_session_required');
      offerId = await ownedSubscription(pool, actor, saveOfferFor);
      if (!offerId) return refused('starter_subscription_not_found');
    }
    const account = await asCustomer(principal, async db => ({
      profile: await createPostgresCustomerMePort(db).getCustomerMe(principal),
      subscriptionControl: await createPostgresCustomerSubscriptionSnapshotPort(db).getSnapshot(),
    }));
    // Release the actor transaction before the projection borrows this pool.
    const renewal = actor && await readAccountRenewal(pool, { principalId: actor.actorId, clientId: actor.clientId,
      sandboxRetriesOnly: sandboxWrites && config.renewal.enabled, retryMaxAgeHours: retryMaxAgeHours(config.renewal),
      usSaleRetry: config.renewal.enabled && config.renewal.usSaleRetry === true });
    const ids = renewal ? renewal.subscriptions.map(row => String(row.subscriptionId)) : [];
    const cards = actor && await readCardBindings(pool, { principalId: actor.actorId, clientId: actor.clientId }, ids, cardSetup?.provider);
    const offers = actor && await offerAcceptor(pool, context.config.renewal.subscriptionCare).readPresentations({
      actor, subscriptionIds: offerId ? [...new Set([...ids, offerId])] : ids, now: new Date().toISOString(),
    });
    return success({
      ...account,
      profile: account.profile && context.actor.customerRef ? { ...account.profile,
        phone: (await readPostgresCustomerAccountClient(pool, { principalId: principal, clientId: context.actor.customerRef }))?.phone ?? null } : account.profile,
      renewal: renewal && { subscriptions: renewal.subscriptions.map(row => ({
        ...row, cardBinding: cards?.get(String(row.subscriptionId)), saveOfferGeneration: offers?.get(String(row.subscriptionId))?.generation ?? null,
      })) },
      ...(offerId ? { saveOffer: offers?.get(offerId) ?? null } : {}),
      subscriptionEditors: await readEditorSubscriptions(pool, context.actor, context.config),
      accountEvents: context.actor.customerRef ? await createPostgresCustomerAccountMutationPort(pool,
        { principalId: principal, clientId: context.actor.customerRef }, createCustomerAccountMutationSchemas(accountPolicyForMarket(context.config.market.country)),
        () => new Date().toISOString()).readEvents(principal) : [],
      fullProjection: { ok: false, code: 'starter_account_projection_binding_required' },
    });
  };
  actions['account.orders'] = async (payload, context) => {
    if (!context.actor.principalRef || !context.actor.customerRef) return refused('customer_session_required');
    const store = createPostgresCustomerOrderHistoryReadStore(pool, {
      principalId: context.actor.principalRef, clientId: context.actor.customerRef,
      readInvoiceSummaries: async () => { throw new Error('starter_invoice_history_binding_required'); },
    });
    // Native owned headers, explicitly selected fields. No metadata or invented rich projection.
    const present = (row: Record<string, unknown>) => ({ orderId: row.id, status: row.status,
      ...(Array.isArray(row.purchase_lines) ? { purchaseLines: row.purchase_lines } : {}),
      ...(Array.isArray(row.refunds) ? { refunds: row.refunds } : {}),
      total: { amountMinor: row.total_cents, currency: row.currency }, createdAt: row.created_at,
      recoverableCheckout: row.status === 'pending_payment' && row.subscription_cycle_id == null });
    const parsed = accountSchemas.accountOrdersInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { orderId, limit, cursor, statusFilter } = parsed.data;
    if (orderId !== undefined) {
      try {
        const renewal = 'includeItems' in parsed.data ? await readRenewalReceipt(pool, context.actor, orderId) : null;
        if (renewal && !renewal.ok) return renewal;
        const order = renewal?.order ?? await store.readCustomerOrder(context.actor.customerRef, orderId);
        if (!order) return refused('starter_order_not_found');
        if (!('includeItems' in parsed.data)) return success({ order: present(order) });
        // Keep paid splits distinct. The cart may group SKUs, a return must name the sold item.
        const { rows: [details] } = await pool.query(`SELECT
          ARRAY(SELECT jsonb_build_object('orderItemId',i.id,'quantity',i.quantity,'sku',
            CASE WHEN o.renewal_operation_id IS NOT NULL THEN $4::jsonb->>i.id::text
              ELSE o.metadata#>>ARRAY['orderDraftSnapshot','lines',s.idx,'sku'] END,
            'box',(SELECT (part->>'bundleCode')||' #'||(part->>'bundleIndex')
              FROM jsonb_array_elements(o.metadata#>'{orderDraftSnapshot,context,bundleAllocations}') part
              WHERE part->>'lineKey'=o.metadata#>>ARRAY['orderDraftSnapshot','context','purchaseSelection','lines',s.idx,'lineKey']),
            'requestKey',CASE WHEN NOT EXISTS (SELECT FROM public.commerce_return_operations op
              WHERE op.idempotency_key=s.key||':requested' AND op.operation_type='requested') THEN s.key END)
            FROM public.commerce_order_items i
            CROSS JOIN LATERAL (SELECT (coalesce(i.source_line_ordinal,i.line_ordinal)-1)::text AS idx,
              'return-item-'||i.id::text AS key) s
            WHERE i.order_id=o.id AND o.status IN ('paid','fulfilled') ORDER BY i.line_ordinal,i.id) AS items,
          ARRAY(SELECT (public.commerce_return_contents(r.id) - 'receivedCondition')||jsonb_build_object('returnRequestId',r.id,'status',r.status,'reasonCode',r.reason_code)
            FROM public.commerce_return_requests r WHERE r.order_id=o.id AND r.requested_by=c.id
            ORDER BY r.requested_at,r.id) AS returns
          FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id
          WHERE o.id=$1 AND c.id=$2 AND c.principal_id=$3`, [orderId, context.actor.customerRef, context.actor.principalRef,
          renewal ? Object.fromEntries(renewal.lines.map(line => [line.id, line.variant_snapshot.sku])) : null]);
        return details ? success({ order: { ...present(order), ...details } }) : refused('starter_order_not_found');
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('native_account_order_money_')) return refused(error.message);
        throw error;
      }
    }
    if (limit !== undefined || cursor !== undefined || statusFilter !== undefined) {
      if (!store.readCustomerOrdersPage) return refused('starter_order_pagination_unavailable');
      let decoded: { createdAt: string; id: string } | null = null;
      if (cursor) {
        try {
          const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { createdAt?: unknown; id?: unknown };
          if (typeof raw.createdAt === 'string' && typeof raw.id === 'string' && uuid(raw.id)) {
            decoded = { createdAt: raw.createdAt, id: raw.id };
          } else {
            return refused('starter_input_invalid');
          }
        } catch {
          return refused('starter_input_invalid');
        }
      }
      const page = await store.readCustomerOrdersPage(context.actor.customerRef, {
        hiddenStatuses: ['cancelled', 'expired'],
        limit: limit ?? 20,
        cursor: decoded,
        ...(statusFilter !== undefined ? { statusFilter } : {}),
      });
      return success({
        orders: page.rows.map(present),
        nextCursor: page.nextCursor,
        totalCount: page.totalCount,
      });
    }
    return success({ orders: (await store.readCustomerOrders(context.actor.customerRef, ['cancelled', 'expired'], 30)).map(present) });
  };
  actions['account.orderDetail'] = async (payload, context) => {
    if (!context.actor.principalRef || !context.actor.customerRef) return refused('customer_session_required');
    const parsed = accountSchemas.orderDetailInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { orderRef } = parsed.data;
    const store = createPostgresCustomerOrderHistoryReadStore(pool, {
      principalId: context.actor.principalRef, clientId: context.actor.customerRef,
      readInvoiceSummaries: async () => new Map(),
    });
    const renewal = await readRenewalReceipt(pool, context.actor, orderRef);
    if (renewal && !renewal.ok) return renewal;
    const order = renewal?.order ?? await store.readCustomerOrder(context.actor.customerRef, orderRef);
    if (!order) return refused('starter_order_not_found');
    const rawLines: CustomerOrderHistoryRow[] | null = renewal?.lines ?? await store.readOrderLines(orderRef).catch(() => null);
    if (!rawLines?.length || (!renewal && !completeOrderLines(order, rawLines))) return refused('starter_order_lines_unavailable');
    const [fulfillments, trackingMap, evidence, gaps, groups, refundDetail] = await Promise.all([
      store.readFulfillments(context.actor.customerRef, [orderRef]),
      store.readTracking([orderRef]),
      store.readStatusEvidence([orderRef]),
      store.readPaidActivationGaps([orderRef]),
      pool.query(`SELECT ${singleActivationPending('$4')} AS pending,
        ARRAY(SELECT json_build_object('cadenceDays',g.cadence_days,'status',g.status)
          FROM public.subscription_purchase_group_links(o.id,NULL) g ORDER BY g.cadence_days) AS groups
        FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id
        WHERE o.id=$1 AND c.id=$2 AND c.principal_id=$3`,
      [orderRef, context.actor.customerRef, context.actor.principalRef, context.config.id]),
      readOrderRefundDetail(pool, orderRef),
    ]);
    const currency = String(order.currency);
    const parcels = fulfillments.map(parcel => {
      const tracking = trackingMap.get(orderRef)?.find(row => row.fulfillment_order_id === parcel.id);
      return {
        fulfillmentOrderId: String(parcel.id),
        status: typeof parcel.status === 'string' ? parcel.status : null,
        trackingNumber: typeof tracking?.provider_tracking_id === 'string' ? tracking.provider_tracking_id : null,
        trackingUrl: typeof tracking?.tracking_url === 'string' ? tracking.tracking_url : null,
        trackingTimeline: (evidence.get(orderRef) ?? []).flatMap(row =>
          row.fulfillment_order_id === parcel.id && typeof row.local_status === 'string' ? [{
            eventType: row.local_status, label: row.local_status.replaceAll('_', ' '),
            occurredAt: typeof row.occurred_at === 'string' ? row.occurred_at : null,
          }] : []),
      };
    });
    const fulfillment = parcels.at(-1) ?? null;
    const gap = gaps.get(orderRef);
    return success({
      order: {
        orderId: String(order.id),
        orderRef: String(order.id),
        orderNumber: typeof order.order_number === 'string' ? order.order_number : null,
        status: String(order.status),
        paymentStatus: typeof order.payment_status === 'string' ? order.payment_status : null,
        fulfillmentStatus: fulfillment?.status ?? null,
        ...(Array.isArray(order.purchase_lines) ? { purchaseLines: order.purchase_lines } : {}),
        ...refundDetail,
        ...(groups.rows[0]?.pending ? { activationPending: true } : {}),
        groups: groups.rows[0]?.groups ?? [], parcels, fulfillment,
        shippingDiscount: { amountMinor: order.shipping_discount_cents, currency },
        total: { amountMinor: Number(order.total_cents ?? 0), currency },
        ...(typeof order.subtotal_cents === 'number' ? { subtotal: { amountMinor: order.subtotal_cents, currency } } : {}),
        ...(typeof order.discount_cents === 'number' ? { discount: { amountMinor: order.discount_cents, currency } } : {}),
        ...(typeof order.shipping_cents === 'number' ? { shipping: { amountMinor: order.shipping_cents, currency } } : {}),
        ...(typeof order.tax_cents === 'number' ? { tax: { amountMinor: order.tax_cents, currency } } : {}),
        createdAt: String(order.created_at),
        recoverableCheckout: order.status === 'pending_payment' && order.subscription_cycle_id == null,
        lines: rawLines.map(row => ({
          lineId: String(row.id),
          ...(typeof row.line_key === 'string' ? { lineKey: row.line_key } : {}),
          skuId: typeof row.sku_id === 'string' ? row.sku_id : null,
          title: typeof row.variant_snapshot === 'object' && row.variant_snapshot && 'sku' in row.variant_snapshot
            ? String((row.variant_snapshot as { sku?: unknown }).sku ?? 'Item')
            : 'Item',
          quantity: Number(row.quantity ?? 1),
          unitPrice: { amountMinor: Number(row.unit_price_cents ?? 0), currency },
          total: { amountMinor: Number(row.effective_total_cents ?? row.total_cents), currency },
        })),
        ...(gap ? { paidActivationGaps: [gap] } : {}),
      },
    });
  };
  actions['account.paymentMethods'] = async (payload, context) => {
    if (!context.actor.principalRef || !context.actor.customerRef) return refused('customer_session_required');
    const parsed = accountSchemas.paymentMethodsInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const result = await pool.query<{ methods: unknown }>(
      `SELECT public.customer_payment_method_refs_list($1::uuid) AS methods`,
      [context.actor.customerRef],
    );
    const rows = result.rows[0]?.methods;
    if (!Array.isArray(rows)) return refused('starter_payment_methods_unavailable');
    const methods: OperationValue<'account.paymentMethods'>['methods'] = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== 'string' || !row.id || typeof row.method_kind !== 'string' || !row.method_kind) {
        return refused('starter_payment_methods_unavailable');
      }
      const meta = isRecord(row.metadata) ? row.metadata : {};
      const cardExpiry = expiryInstantFromMonthYear(
        typeof meta.expMonth === 'number' ? meta.expMonth : null,
        typeof meta.expYear === 'number' ? meta.expYear : null,
      );
      const expiry = new Date(cardExpiry ?? (typeof row.expires_at === 'string' ? row.expires_at : NaN));
      const hasExpiry = Number.isFinite(expiry.getTime());
      methods.push({
        id: row.id,
        brand: typeof meta.brand === 'string' && meta.brand.trim() ? meta.brand.trim() : row.method_kind,
        last4: typeof meta.last4 === 'string' && /^\d{4}$/u.test(meta.last4) ? meta.last4 : null,
        expMonth: hasExpiry ? expiry.getUTCMonth() + 1 : null,
        expYear: hasExpiry ? expiry.getUTCFullYear() : null,
        // The list is ordered by update time and carries no default designation.
        isDefault: null,
      });
    }
    return success({ methods, setupAvailable: !!cardSetup });
  };
  actions['account.paymentMethodSetup'] = async (payload, context) => {
    if (!context.actor.principalRef || !context.actor.customerRef) return refused('customer_session_required');
    const parsed = accountSchemas.paymentMethodSetupInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    if (cardSetup && 'phase' in parsed.data) {
      try {
        return success(await cardSetup.execute({ principalId: context.actor.principalRef, clientId: context.actor.customerRef }, parsed.data));
      } catch {
        return { ...refused('starter_card_setup_uncertain'), status: 503 as const };
      }
    }
    return success({ status: 'unconfigured', reasonCode: 'native_prepared_attempt_store_unsupported' });
  };
  actions['account.deliveryAlignmentConfirm'] = async (payload, context) => {
    if (!context.actor.principalRef || !context.actor.customerRef) return refused('customer_session_required');
    const parsed = accountSchemas.deliveryAlignmentConfirmInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { subscriptionRef, shipmentRef } = parsed.data;
    const clientId = context.actor.customerRef;
    const outcome = await careTransaction(pool)(async db => {
      // Serialize with the native replacement command. Re-read after the lock
      // in READ COMMITTED so a replacement created while waiting is visible.
      const args = [shipmentRef, subscriptionRef, clientId];
      const ownedOrder = `FROM public.fulfillment_shipments fs
        JOIN public.commerce_orders o ON o.id = fs.order_id
        JOIN public.subscription_cycles sc ON sc.id = o.subscription_cycle_id
        JOIN public.subscriptions s ON s.id = sc.subscription_id
        WHERE fs.id = $1 AND s.id = $2 AND s.client_id = $3`;
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('commerce-order-delivery|' || o.id::text,0))
        ${ownedOrder}`, args);
      const { rows: [row] } = await db.query(`WITH RECURSIVE chain AS (
          SELECT fs.id, fs.order_id, fs.replaces_shipment_id ${ownedOrder}
          UNION
          SELECT p.id, p.order_id, p.replaces_shipment_id FROM public.fulfillment_shipments p
          JOIN chain ON p.id = chain.replaces_shipment_id AND p.order_id = chain.order_id
        )
        SELECT fs.status, fs.delivered_at, fs.replaces_shipment_id,
          EXISTS (SELECT FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id=fs.id) AS superseded,
          EXISTS (SELECT FROM public.fulfillment_shipments p WHERE p.order_id=fs.order_id
            AND (p.status <> 'delivered' OR p.delivered_at IS NULL)
            AND NOT EXISTS (SELECT FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id=p.id)) AS outstanding,
          (SELECT ac.id FROM public.subscription_delivery_alignment_cases ac
            WHERE ac.subscription_id=$2 AND ac.predecessor_order_id=fs.order_id
              AND ac.state IN ('protected','manual_review')
              AND (ac.shipment_id IS NULL OR ac.shipment_id IN (SELECT id FROM chain))
            ORDER BY ac.id LIMIT 1) AS case_id
        FROM public.fulfillment_shipments fs JOIN chain ON chain.id=fs.id WHERE fs.id=$1`, args);
      if (!row) return refused('starter_shipment_not_found');
      if (!row.replaces_shipment_id) return refused('delivery_alignment_replacement_required');
      if (row.superseded) return refused('delivery_alignment_replacement_superseded');
      if (row.status !== 'delivered' || !row.delivered_at) return refused('delivery_alignment_replacement_not_delivered');
      // Confirmation settles all open cases on the order for this subscription.
      if (row.outstanding) return refused('delivery_alignment_newer_replacement_undelivered');
      if (!row.case_id) return refused('delivery_alignment_case_not_found');
      const { rows: [confirmed] } = await db.query(
        "SELECT public.subscription_delivery_alignment_confirm_replacement($1, 'customer_confirmed_delivery') AS result",
        [row.case_id]);
      const result = confirmed?.result;
      if (!isRecord(result) || result.state !== 'aligned') throw new Error('delivery_alignment_confirmation_failed');
      return success({ outcome: 'aligned', state: 'aligned', nextCycleAt: result.nextCycleAt });
    });
    if (!outcome.ok && outcome.code === 'delivery_alignment_case_not_found') {
      const { rows: [control] } = await pool.query(
        'SELECT mode FROM public.subscription_delivery_alignment_control WHERE singleton',
      ).catch(() => ({ rows: [] as { mode?: unknown }[] }));
      const mode = typeof control?.mode === 'string' ? control.mode : null;
      return {
        ...outcome,
        ...(mode === 'off' || mode === 'shadow'
          ? {
            message: 'Automatic delivery alignment is not enabled for this store, so there is no open delivery-alignment case to confirm.',
            fix: 'Contact store support if your next renewal date needs adjustment.',
          }
          : {
            fix: 'Refresh your subscription details to check whether delivery alignment was already settled, or contact store support.',
          }),
      };
    }
    return outcome;
  };
  actions['account.consent'] = async (payload, context) => {
    if (!context.actor.principalRef) return refused('customer_session_required');
    const parsed = accountSchemas.consentInput.safeParse(payload);
    if (!parsed.success) return refused('host_binding_required');
    return asCustomer(context.actor.principalRef, async db => {
      const port = createPostgresCustomerNewsletterPreferencesPort(db);
      try { return success(parsed.data.granted === false ? await port.withdrawNewsletter() : await port.getPreferences()); }
      catch (error) { if (error instanceof Error && error.message === 'host_binding_required') return refused('host_binding_required'); throw error; }
    });
  };
  actions['operator.orders'] = async () => success(await oms.listOrders({ view: 'control_plane_v1', page: 1, pageSize: 30 }));
  actions['operator.order'] = async payload => {
    const parsed = operatorOrderInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const value = await oms.getOrderDetail({ view: 'control_plane_v1', orderId: parsed.data });
    return value ? success(await operatorPurchaseDetail(pool, value)) : refused('starter_order_not_found');
  };
  const ownedPaymentSummary = activePaymentRail
    ? { mode: 'provider' as const, providerKinds: [activePaymentRail.provider] }
    : ownedRailModule?.createOwnedPaymentRail
      ? (() => {
        const sandbox = ownedRailModule.createOwnedPaymentRail({ adapters: [] });
        return { mode: sandbox.mode, providerKinds: [...sandbox.rails.keys()] };
      })()
      : undefined;
  const ownedSeams: NonNullable<ApplicationBindings['ownedSeams']> = {
    ...(ownedPaymentSummary ? { paymentRail: ownedPaymentSummary } : {}),
    ...(ownedFulfillmentComposition ? { fulfillment: ownedFulfillmentComposition } : {}),
    ...(ownedEmailComposition ? { email: ownedEmailComposition } : {}),
    ...(ownedInvoiceComposition ? { invoicing: ownedInvoiceComposition } : {}),
  };
  const closeReadiness = readinessPrincipal && startCatalogueReadinessJobs(connectionString, readinessPrincipal);
  const requestMetadata = (request: IncomingMessage) => {
    // Every quota consumer reads this one value; see requesterKeyFor.
    const key = requesterKey(request);
    const admittedOrigin = origin.originFor(request.headers.host ?? '');
    return { ...(key ? { requesterKey: key } : {}),
      ...(admittedOrigin ? { requestOrigin: admittedOrigin } : {}) };
  };
  const authenticate: ApplicationBindings['authenticate'] = async request => {
    const requester = requestMetadata(request);
    const found = await Promise.resolve(sessions.read(request));
    if (!found) return { ...nobody(), ...requester };
    const { session, token } = found;
    if (session.kind === 'operator') {
      const authorized = await operatorAuth.authorize(token, { allowedRoles: ['admin'] });
      // Reduced reads require native human admin authority, not a Commerce
      // mutation actor. The control-plane resolver cannot provision that actor.
      return authorized.ok ? { ...requester, customerRef: null, operatorRef: authorized.principalId,
        principalRef: authorized.principalId, sessionToken: token } : { ...nobody(), ...requester };
    }
    const profile = await asCustomer(session.principalId, db => createPostgresCustomerMePort(db).getCustomerMe(session.principalId));
    return profile ? { ...requester, customerRef: profile.clientId, operatorRef: null, principalRef: session.principalId, sessionToken: token } : { ...nobody(), ...requester };
  };
  const requester = (request: IncomingMessage) => ({ ...nobody(), ...requestMetadata(request) });
  authenticate.publicCatalogue = { action: storefront.action, requester };
  const acquisition = actions['acquisition.submit'];
  if (acquisition) authenticate.publicAcquisition = { action: acquisition, requester };
  const initialAdminEmail = env.OPENLUP_INITIAL_ADMIN_EMAIL?.trim().toLowerCase() || undefined;
  // The HTTP answer stays the same for every address. Only the local operator of a captured mailbox sees this line.
  const codeNotIssued = async (actor: 'customer' | 'operator', email: string) => {
    if (delivery.mode === 'capture') {
      process.stderr.write('Sign-in code not captured: the address is not eligible, or its limit of 1 code per minute and 5 per hour is reached. Check the address. Wait a minute and request a new code, or up to an hour after five codes.\n');
      await identity.recordNotIssued(actor, email).catch(() => undefined);
    }
    return { delivered: false };
  };
  const authHandlers: HostAuthHandlers = {
    oauthProviders,
    oauthCookieSecret,
    secureCookies: origin.secureCookies,
    capabilities: buildHostCapabilities({
      paymentMethods: Boolean(activePaymentRail),
      invoices: true,
      consentHistory: true,
      privacyDsar: true,
      deliveryAlignment: true,
      subscriptions: true,
      customerOtp: delivery.mode === 'capture' || delivery.mode === 'test',
      operatorOtp: delivery.mode === 'capture' || delivery.mode === 'test',
      oauthProviders,
    }),
    customerOtp: {
      async requestCode(targetEmail, locale) {
        const result = await customerOtpStore.issueCode(targetEmail);
        if (!result.deliverable) return codeNotIssued('customer', targetEmail);
        const delivered = await identity.send('customer', { kind: 'customer_otp', email: result.email,
          code: result.code, expiresAt: result.expiresAt }, locale);
        return delivered ? { delivered, expiresAt: result.expiresAt } : { delivered };
      },
      verifyCode: input => customerOtpStore.verifyCode(input),
      async issueSession(identity) {
        const issued = await sessions.issuer('customer').issue({ ...identity, authMethod: 'otp_6d' });
        return { ...issued, cookie: sessions.cookie(issued.accessToken) };
      },
    },
    operatorOtp: {
      async requestCode(targetEmail, locale) {
        await bootstrapInitialAdminIfEmpty({
          email: targetEmail,
          ...(initialAdminEmail ? { initialAdminEmail } : {}),
          bootstrap: input => operators.bootstrapFirstAdministrator(input),
        });
        const result = await operatorOtpStore.issueCode(targetEmail);
        if (!result.deliverable) return codeNotIssued('operator', targetEmail);
        const delivered = await identity.send('operator', { kind: 'operator_otp', email: result.email,
          code: result.code, expiresAt: result.expiresAt }, locale);
        return delivered ? { delivered, expiresAt: result.expiresAt } : { delivered };
      },
      verifyCode: input => operatorOtpStore.verifyCode(input),
      async issueSession(identity) {
        const issued = await sessions.issuer('operator').issue({ ...identity, authMethod: 'otp_6d' });
        return { ...issued, cookie: sessions.cookie(issued.accessToken) };
      },
    },
    async issueOauthSession({ provider, email: verifiedEmail, providerSubject }) {
      const existing = await accountLinks.findAccountByEmail(verifiedEmail);
      const principalId = existing?.principalId ?? existing?.id ?? providerSubject;
      if (!existing) return null;
      const issued = await sessions.issuer('customer').issue({
        principalId,
        email: verifiedEmail,
        authMethod: `oauth:${provider}`,
      });
      return { ...issued, cookie: sessions.cookie(issued.accessToken) };
    },
  };
  let healthInFlight: Promise<boolean> | null = null;
  return {
    personalData,
    authHandlers,
    admitJob: definitionId => admitStoreJobs(pool, upkeepJobs.includes(definitionId) ? 'upkeep' : 'recurring'),
    admitWebhook: () => admitStoreWebhook(pool),
    ...(activePaymentRail ? {
      paymentWebhook: {
        path: `/api/webhooks/${activePaymentRail.provider}`,
        receive: input => activePaymentRail.ingress.receive(input),
      },
    } : {}),
    ...(paymentElement ? { paymentElement } : {}),
    ...(Object.keys(ownedSeams).length > 0 ? { ownedSeams } : {}),
    sandboxPayments: sandboxWrites,
    grossBoxQuotes: !!options?.grossBoxPayment && !paymentUnbound,
    ...(localStorefrontTrial && sandboxWrites && !configuredPaymentAdapter && explicitLocalTax
      && privateCapture && delivery.mode === 'capture' && Object.values(providerStatus).every(p => p.bound && p.localDefault)
      ? { localStorefrontTrial: config } : {}),
    offlineMixedQuotes: exclusiveTax?.offline === true,
    scopedMixedQuotes: !!exclusiveTax && !!taxPosting && activePaymentRail?.mode === 'test' && channelKey === referenceCardProvider,
    resolveCatalogue: storefront.resolveCatalogue,
    resolveSaleCatalogue: storefront.resolveSaleCatalogue,
    resolvePublishedOffers: (config, shown) => storefront.resolvePublishedOffers(config, shown, (db, ...offer) =>
      quoteProduct(createNativeQuoteService(db, installedAcquisitionPredecessors(), quoteAcceptanceKeyring, exclusiveTax), ...offer)),
    resolveBundleCards: (config, products) => resolveBundleCards(pool, config, undefined, undefined, undefined, products),
    resolvePolicyConfig: config => resolveDatabasePolicyConfig(pool, config),
    async readAvailability(config, sku) {
      const stock = await createPostgresStockAvailability(pool, { sourceKey: `starter-demo:${config.id}`,
        now: () => new Date().toISOString() }).readInstalled([sku]);
      const row = stock.get(sku);
      return row?.stale ? 0 : row?.availableForNewPurchases ?? null;
    },
    ...(options?.requesterKey !== undefined ? { requesterKey } : {}),
    actions,
    authenticate,
    checkHealth(timeoutMs = 2000) {
      if (healthInFlight) return healthInFlight;
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
      healthInFlight = Promise.race([
        pool.query('SELECT 1').then(() => true, () => false),
        new Promise<boolean>(done => { timer = globalThis.setTimeout(() => done(false), timeoutMs); timer.unref?.(); }),
      ]).finally(() => { if (timer !== undefined) globalThis.clearTimeout(timer); healthInFlight = null; });
      return healthInFlight;
    },
    async close() { await Promise.resolve(sessions.close()); await Promise.all([closeReadiness && closeReadiness(), capabilities.close(),
      taxLane.close(), checkoutRecoveryTokenLane.close(), contacts.close(), operators.close(), customerOtpStore.close(), operatorOtpStore.close(), publication?.close(), options?.savedCartPool?.end(), pool.end()]); },
  };
}

/** Keep the editor request envelope and lifecycle commands on their existing owners. */
export function composeSubscriptionCommands(pool: pg.Pool, keyring?: PromotionAcceptanceKeyring, exclusiveTax?: UsExclusiveQuoteBindings): ActionBinding {
  const edit = composeSubscriptionEditors(pool, keyring, exclusiveTax)['subscription.command']!;
  const care = composeSubscriptionCare(pool);
  return (input, context) => Object.hasOwn(input, 'request') ? edit(input, context) : care(input, context);
}

function careActor(actor: VerifiedActor) {
  if (actor.principalRef && actor.customerRef) return { kind: 'customer' as const, actorId: actor.principalRef, clientId: actor.customerRef };
}
type CareActor = NonNullable<ReturnType<typeof careActor>>;
async function ownedSubscription(pool: pg.Pool, actor: CareActor, subscriptionRef: string) {
  const { rows: [owner] } = await pool.query<{ id: string }>(`SELECT s.id FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id
    WHERE s.id=$1::uuid AND c.id=$2::uuid AND c.principal_id=$3::uuid`, [subscriptionRef, actor.clientId, actor.actorId]);
  return owner?.id;
}
const invalidCareInput = () => ({ ...refused('starter_input_invalid'), status: 400 as const });
function offerAcceptor(pool: pg.Pool, care: SubscriptionCareConfig) {
  const presets = nativePauseChoices(care);
  const preferred = care.retention.pausePreset ?? presets.default;
  return createPostgresSubscriptionSaveOfferAcceptor({
    withTransaction: careTransaction(pool), lifecycleTerms: care.terms,
    admitSubscriptionCommand: facts => admitCareCommand(care, facts),
    offerPolicy: { offerPresentation: care.retention.offerPresentation ?? 'ask_permission_first',
      defaultOffer: care.retention.defaultOffer, allowedPausePresets: presets.allowed,
      preselectedPausePreset: preferred === '2_months' ? presets.default ?? '2_weeks' : preferred ?? '2_weeks',
      rescheduleOfferDays: care.rescheduleOfferDays },
  });
}
const offerRefusals = {
  subscription_save_offer_unavailable: 'starter_save_offer_unavailable',
  subscription_save_offer_stale: 'starter_save_offer_stale',
  subscription_save_offer_consumed: 'starter_save_offer_consumed',
} as const;
const feedbackRefusals = {
  invalid_reason: 'starter_cancel_feedback_invalid_reason',
  cancel_not_found: 'starter_cancel_feedback_cancel_not_found',
  reason_not_offered: 'starter_cancel_feedback_reason_not_offered',
  reason_conflict: 'starter_cancel_feedback_conflict',
} as const;
function admissionRefusal(error: unknown) {
  if (error instanceof CareRefusal) return refused(error.message);
  if (error instanceof Error && ['starter_subscription_action_not_admitted', 'starter_pause_preset_not_admitted'].includes(error.message)) return refused(error.message);
  throw error;
}
export function composeCareActions(pool: pg.Pool, now = () => new Date().toISOString()) {
  const direct = composeSubscriptionCare(pool, now, true);
  const scoped = async (subscriptionRef: string, context: Parameters<ActionBinding>[1],
    work: (scope: { actor: CareActor; subscriptionId: string }, care: SubscriptionCareConfig) => Promise<ActionResult>): Promise<ActionResult> => {
    const actor = careActor(context.actor);
    if (!actor) return refused('customer_session_required');
    const subscriptionId = await ownedSubscription(pool, actor, subscriptionRef);
    if (!subscriptionId) return refused('starter_subscription_not_found');
    return work({ actor, subscriptionId }, context.config.renewal.subscriptionCare);
  };
  return {
    'subscription.cancelDirect': (async (input, context) => {
      const parsed = accountSchemas.cancelDirectInput.safeParse(input);
      return parsed.success ? direct({ action: 'cancel', ...parsed.data }, context) : invalidCareInput();
    }) satisfies ActionBinding,
    'subscription.acceptSaveOffer': (async (input, context) => {
      const parsed = accountSchemas.saveOfferInput.safeParse(input);
      if (!parsed.success) return invalidCareInput();
      const { subscriptionRef, ...choice } = parsed.data;
      return scoped(subscriptionRef, context, async (scope, care) => {
        try {
          const result = await offerAcceptor(pool, care).accept({ ...scope, ...choice, idempotencyKey: context.commandKey, now: now() });
          if (result.outcome !== 'refused') return { ...success(result), replayed: result.outcome === 'replayed' };
          return refused(offerRefusals[result.reason as keyof typeof offerRefusals] ?? result.reason);
        } catch (error) { return admissionRefusal(error); }
      });
    }) satisfies ActionBinding,
    'subscription.cancelFeedback': (async (input, context) => {
      const parsed = accountSchemas.feedbackEnvelope.safeParse(input);
      if (!parsed.success) return invalidCareInput();
      const { subscriptionRef, cancelCommandKey } = parsed.data;
      const reason = accountSchemas.feedbackInput.shape.reasonCode.safeParse(parsed.data.reasonCode);
      if (!reason.success) {
        return { ...refused(feedbackRefusals.invalid_reason), status: 400 };
      }
      const reasonCode = reason.data;
      return scoped(subscriptionRef, context, ({ actor, subscriptionId }, care) => careTransaction(pool)(async db => {
        const { rows: [setup] } = await db.query(`SELECT to_regclass('public.subscription_cancel_feedback') IS NOT NULL
          AND pg_catalog.has_function_privilege(current_user,
            to_regprocedure('public.subscription_cancel_feedback_submit(uuid,uuid,text,boolean)')::oid, 'EXECUTE') AS ready`);
        if (!setup?.ready) return refused('starter_cancel_feedback_setup_required');
        const { rows: [receipt] } = await db.query(`SELECT r.result->>'eventId' AS event_id
          FROM public.subscription_command_receipts r JOIN public.clients c ON c.id=r.client_id
          WHERE r.actor_id=$1::uuid AND c.principal_id=$1::uuid AND c.id=$2::uuid AND r.subscription_id=$3::uuid
            AND r.idempotency_key=$4 AND r.command->>'action'='cancel' AND r.status='applied'`,
        [actor.actorId, actor.clientId, subscriptionId, cancelCommandKey]);
        if (!receipt?.event_id) return refused(feedbackRefusals.cancel_not_found);
        const { rows: [result] } = await db.query(`SELECT public.subscription_cancel_feedback_submit($1::uuid,$2::uuid,$3::text,$4::boolean) AS status`,
          [receipt.event_id, actor.clientId, reasonCode, care.retentionReasons.includes(reasonCode)]);
        const status = result?.status;
        if (status === 'recorded' || status === 'replayed') return success({ status });
        if (typeof status === 'string' && Object.hasOwn(feedbackRefusals, status)) {
          return { ...refused(feedbackRefusals[status as keyof typeof feedbackRefusals]), status: status === 'invalid_reason' ? 400 : 409 };
        }
        throw Error('starter_cancel_feedback_response_invalid');
      }));
    }) satisfies ActionBinding,
  };
}

/** The session supplies authority; the package owns lifecycle, timing, receipts and all writes. */
export function composeSubscriptionCare(pool: pg.Pool, now = () => new Date().toISOString(), direct = false): ActionBinding {
  return async (payload, context) => {
    const refuse = (code: string) => ({ ok: false as const, code });
    const actor = careActor(context.actor);
    if (!actor) return refuse('customer_session_required');
    const admitted = accountSchemas.lifecycleEnvelope.safeParse(payload);
    if (!admitted.success) return refuse('starter_input_invalid');
    const subscriptionId = await ownedSubscription(pool, actor, admitted.data.subscriptionRef);
    if (!subscriptionId) return refuse('starter_subscription_not_found');
    assertSubscriptionCare(context.config.renewal.subscriptionCare);
    const parsed = accountSchemas.lifecycleInput.safeParse(admitted.data);
    if (!parsed.success) {
      const { action, confirmedChargeTiming } = admitted.data;
      if ((action === 'order_now' || action === 'reactivate') && confirmedChargeTiming !== true) {
        return refuse('subscription_command_charge_timing_not_confirmed');
      }
      return action === 'set_pause_resume_date' ? invalidCareInput() : refuse('starter_input_invalid');
    }
    const input = parsed.data;
    const suggestion = input.action === 'slide' && input.shipmentRequestId
      ? { request: input.shipmentRequestId, target: input.newNextCycleAt } : null;
    const port = createPostgresSubscriptionCommands({
      lifecycleTerms: context.config.renewal.subscriptionCare.terms,
      retentionReasonCodes: context.config.renewal.subscriptionCare.retentionReasons,
      admitSubscriptionCommand: facts => { if (!direct) admitCareCommand(context.config.renewal.subscriptionCare, facts); },
      withTransaction: work => careTransaction(pool, direct ? undefined : 'BEGIN')(async db => {
        if ('careRevision' in input && input.careRevision) {
          await checkCareRevision(db, { ...actor, subscriptionId, revision: input.careRevision, key: context.commandKey,
            matchesSuggestion: suggestion ? () => matchesShipmentSuggestion(db, actor.clientId, subscriptionId, suggestion.request, suggestion.target) : undefined,
            checkCutoff: ['skip', 'slide', 'order_now'].includes(input.action), clock: now });
        }
        return work(db);
      }),
      async futureTerms() { return { outcome: 'refused', reason: 'subscription_command_unsupported_action' }; },
    });
    const base = { actor, subscriptionId, idempotencyKey: context.commandKey, now: now() };
    if (input.action === 'set_pause_resume_date') {
      const { action, mode } = input;
      const command = mode === 'set' ? { ...base, action, mode, pausePreset: input.pausePreset } : { ...base, action, mode };
      return apply(command);
    }
    // Keep the request identity in the native command fingerprint on retry.
    const reason = suggestion ? 'shipment:' + suggestion.request : input.reason ?? null;
    type ScheduleCommand = Extract<SubscriptionCommand, { action: 'skip' | 'slide' }>;
    const attribution = {
      ...(input.survey !== undefined && { survey: input.survey as NonNullable<ScheduleCommand['survey']> }),
      ...(input.saveOffer !== undefined && { saveOffer: input.saveOffer as NonNullable<ScheduleCommand['saveOffer']> }),
    };
    let command: SubscriptionCommand;
    switch (input.action) {
      case 'order_now': case 'reactivate':
        command = { ...base, action: input.action, confirmedChargeTiming: input.confirmedChargeTiming }; break;
      case 'pause':
        command = { ...base, action: 'pause', pausePreset: input.pausePreset, reason,
          survey: input.survey as Extract<SubscriptionCommand, { action: 'pause' }>['survey'] ?? null,
          saveOffer: input.saveOffer as Extract<SubscriptionCommand, { action: 'pause' }>['saveOffer'] ?? null }; break;
      case 'slide':
        command = { ...base, action: 'slide', newNextCycleAt: input.newNextCycleAt, reason, ...attribution, confirmedChargeTiming: input.confirmedChargeTiming === true }; break;
      case 'cancel':
        command = { ...base, action: 'cancel', reason, confirmedChargeTiming: input.confirmedChargeTiming === true,
          survey: input.survey as Extract<SubscriptionCommand, { action: 'cancel' }>['survey'] ?? null,
          saveOffer: input.saveOffer as Extract<SubscriptionCommand, { action: 'cancel' }>['saveOffer'] ?? null }; break;
      case 'skip':
        command = { ...base, action: 'skip', reason, ...attribution, confirmedChargeTiming: input.confirmedChargeTiming === true }; break;
      default:
        command = { ...base, action: 'resume', reason, confirmedChargeTiming: input.confirmedChargeTiming === true };
    }
    if (command.action === 'resume') {
      const { rows: [health] } = await pool.query<{
        paused: boolean; has_receipt: boolean; chargeable: boolean;
      }>(
        `SELECT EXISTS(SELECT 1 FROM public.subscriptions WHERE id=$1::uuid AND status='paused') AS paused,
         EXISTS(SELECT 1 FROM public.subscription_command_receipts
           WHERE actor_id=$2::uuid AND subscription_id=$1::uuid AND idempotency_key=$3) AS has_receipt,
         CASE WHEN public.subscription_method_uses_recorded_refs($1::uuid)
           THEN public.subscription_method_chargeable_unattended($1::uuid, $4::timestamptz)
           ELSE EXISTS(SELECT 1 FROM public.subscription_method_states WHERE subscription_id=$1::uuid AND health_state='healthy')
         END AS chargeable`,
        [subscriptionId, actor.actorId, context.commandKey, base.now],
      );
      if (health?.paused && !health.has_receipt && !health.chargeable) {
        return refuse('subscription_command_payment_blocked');
      }
    }
    return apply(command);

    async function apply(command: SubscriptionCommand): Promise<ActionResult> {
      try {
        const result = await port.apply(command);
        if ('supported' in result) return refuse(result.refusalCode);
        if (result.outcome === 'refused') return refuse(result.reason);
        return { ok: true, value: result, replayed: result.outcome === 'replayed' };
      } catch (error) {
        return admissionRefusal(error);
      }
    }
  };
}
