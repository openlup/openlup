import { reconcileSupportAssignments } from './support-assignments.ts';
import { findPackageJSON } from 'node:module';
import { readFileSync } from 'node:fs';
import { createPostgresTransactionalDeliveryStore } from '@openlup/platform/communications';
import { createPostgresPlatformJobRunLedger } from '@openlup/platform/job-ledger';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { createPrivateCapture, type PrivateCapture } from './private-capture.ts';
import { createLifecycleNoticeHost, createCareCapture } from './lifecycle-notices.ts';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { buildSchemaObjectProbe } from '@openlup/core/readiness';
import {
  createNativeRenewalCodec,
  createPostgresRenewalSettlementPort,
  createPostgresSubscriptionAutoResume,
  createPostgresLifecycleMessages,
  createPostgresSubscriptionWinback,
  type ProviderRenewalPaymentRecorder,
  type ProviderRenewalSettle,
  type NativeRetryDiagnosticReason,
  type NativeRetryDriverOptions,
} from '@openlup/platform/subscriptions';
import type { RenewalDynamicTaxPort, RenewalExecutionRequest, RenewalFrozenSnapshot, RenewalPaymentRail, RenewalSettlementPort } from '@openlup/platform/subscriptions/contracts';
import type { RenewalFailureHandoffPort } from '@openlup/platform/subscriptions/contracts';
import { createPostgresRenewalReservationPort } from '@openlup/platform/inventory';
import type { StoreConfig } from '../shared/config.ts';
import { starterDiagnosticCode, unboundProviderRefusal } from '../shared/refusals.ts';
import { assertRenewalConfig, assertSubscriptionCare, retryMaxAgeHours } from '../shared/renewal-config.ts';
import { ensureStarterRenewalEvidence } from './acquisition-predecessors.ts';
import { renewalSalePolicy, type RenewalSaleOwner } from './renewal-sale-policy.ts';
import { createSaleRetry } from './renewal-sale-retry.ts';
import { createProviderRetry } from './provider-retry.ts';
import { createRenewalJob, renewalLedgerReady, summarizeRenewalRun } from './renewal-job.ts';
import { retryHours } from './renewal-review.ts';
import { composeRenewalSandbox } from './renewal-sandbox.ts';
import { createStoreEmailDelivery, testEmailTransport, type StoreEmailOptions } from './email-delivery.ts';
import { createPaidMailHost } from './paid-mail.ts';
import {
  assertNoMountedPayment, createStarterPersonalDataRegistry, loadOwnedEmailModule, loadOwnedPaymentRailModule, loadOwnedTaxQuoteAdapter, resolveEffectiveBriefProviders, resolveOwnedPaymentComposition, resolveProviderBindingStatus,
} from './native-composition.ts';
import { assertRestrictedRuntimeRole } from './runtime-database.ts';
import { assertStoreDatabase } from './demonstration-marker.ts';
import { storeMailSigns } from '../shared/store-sign.ts';
import { composePortablePaymentRail } from './portable-rail-composition.ts';
import { referenceCardProvider, createUsRenewalDynamicTaxPort, createUsTaxLifecycleBridge, matchesMixedPaymentScope, mixedPaymentScope, usesExplicitLocalTestTaxTable, type UsTaxLifecycleBridge } from './us-exclusive-tax.ts';
import { postPendingSales } from './tax-transactions.ts';
import { admitStoreJobs, otherStores, otherStoreSubscriptions, readJobsHold, refusedJob, refusedMail } from './job-admission.ts';

/** Structural contract satisfied by composePortablePaymentRail and direct provider bindings. */
export interface ScheduledRenewalProviderRail {
  /** Without it, `./lifecycle renewal-result` cannot record a payment of this rail. */
  readonly recordProviderPayment?: ProviderRenewalPaymentRecorder['recordProviderPayment'];
  /** Without it, a renewal payment of this rail that has no final result waits for its event. */
  readonly settlePayments?: ProviderRenewalSettle['settlePayments'];
  readonly subscriptionPorts: {
    readonly paymentRails: { resolve(channelKey: string): RenewalPaymentRail | null };
    readonly providerLifecycle: {
      failureHandoff: RenewalFailureHandoffPort;
      settlement: RenewalSettlementPort;
    };
    readonly retry: Pick<NativeRetryDriverOptions, 'readFrozenMandate' | 'retryInput' | 'payments' | 'recoveredTemplate' | 'retryCadence' | 'freshOperationIds'>;
  };
}

export interface ScheduledRenewalOptions {
  email?: StoreEmailOptions;
  stripeRail?: ScheduledRenewalProviderRail;
  composeProviderRail?: (context: {
    executor: pg.Pool;
    withTransaction: <T>(work: (db: pg.PoolClient) => Promise<T>) => Promise<T>;
    codec: ReturnType<typeof createNativeRenewalCodec>;
    now: () => string;
  }) => ScheduledRenewalProviderRail;
  paymentAdapter?: PaymentAdapter & { offlineMixedCard?: true };
  paymentRailMode?: 'live' | 'test';
  searchPaymentIntentsByMetadata?: (input: { key: string; value: string; limit: number }) => Promise<{ ids: string[] }>;
  dynamicTax?: RenewalDynamicTaxPort;
  taxLifecycle?: UsTaxLifecycleBridge;
  saleOwner?: RenewalSaleOwner;
  diagnostics?: boolean;
  now?: () => string;
  capture?: PrivateCapture;
  publicOrigin?: string;
  /** False leaves the pending sales and corrections to `runScheduledTaxPosting`, which the worker repeats beside this pass. */
  taxPosting?: false;
}

type RecordInput = Parameters<ProviderRenewalPaymentRecorder['recordProviderPayment']>[0];
type RecordResult = Awaited<ReturnType<ProviderRenewalPaymentRecorder['recordProviderPayment']>>;
type RecordAnswer = RecordResult | { kind: 'refused'; reason: 'other_store_renewal' | 'payment_rail_unavailable' | 'payment_scope_mismatch' };

const checkReference = 'Check the payment reference.';
const askMaintainer = 'Give the case to the person who maintains the store.';
const recordFix: Record<Extract<RecordAnswer, { kind: 'refused' }>['reason'] | Extract<RecordResult, { result: 'pending' }>['reason'], string> = {
  operation_unknown: 'Copy the renewal ID from the case reference in the operator panel.',
  already_settled: 'This renewal is paid with another payment. If the provider collected this one too, the renewal job sends it back or shows it in the operator panel.',
  payment_not_prepared: 'No payment of this renewal waits for a result. ' + checkReference,
  payment_ambiguous: 'This renewal has more than one payment attempt, and this command cannot record any of them. The renewal job asks the provider about all of them and records the result.',
  provider_mismatch: 'Select the configuration whose payment provider took this payment.',
  another_reference_saved: 'The store has another payment reference for this renewal. If the provider collected two payments, the renewal job books one, and sends the other back or shows it in the operator panel.',
  reference_in_use: 'This payment belongs to another order. ' + checkReference,
  input_invalid: 'Give a payment reference, an operator name and a reason.',
  renewal_changed: 'The renewal changed while the provider was asked, so nothing was saved. Repeat the command.',
  provider_payment_unproven: 'The provider does not say which order this payment belongs to, so the store records nothing. The payment client must return the order that the payment names.',
  provider_account_mismatch: 'This payment is on another account of the provider. Use the account that the subscription started with.',
  readback_unsupported: 'The payment adapter cannot read a payment. ' + askMaintainer,
  provider_payment_absent: 'The provider has no such payment. ' + checkReference,
  provider_payment_mismatch: 'The provider says that this payment belongs to another order. ' + checkReference,
  provider_money_mismatch: 'The provider has another amount or currency for this payment. ' + checkReference,
  provider_capture_review: 'The provider did not take the whole amount. ' + askMaintainer,
  provider_result_unknown: 'The provider gave no usable result, for example because it has no such payment. Check the reference, wait and repeat the command.',
  provider_payment_unfinished: 'The provider did not finish this payment, and the store recorded a refusal. The renewal job cancels it before it sends another one.',
  refusal_not_supported_yet: 'The provider refused this payment. The renewal job records that when it finds the payment at the provider or gets its event, and writes to the customer. Do not charge by hand.',
  payment_not_recordable: 'The provider has this money, but this command cannot record the payment, and it changed nothing. The next renewal run books it, or sends it back when the renewal ended without it. Do not charge by hand.',
  other_store_renewal: 'Another demo in this database sold this subscription. Select the configuration of that demo.',
  payment_rail_unavailable: 'Select the configuration whose payment provider took this payment.',
  payment_scope_mismatch: 'Use the payment account and mode that the subscription started with.',
  provider_processing: 'Wait. The provider sends the result, or a later renewal run reads it.',
  provider_unfinished: 'The payment waits for the customer. The next renewal run records that and writes to the customer.',
  provider_time_missing: 'The provider gave no time for this payment, so the store records no result yet. The renewal job asks again.',
};

export const retryNextStep = {
  provider_pending: 'wait_for_provider_result',
  provider_evidence_unavailable: 'none_the_store_asks_the_provider_again',
  provider_attempt_missing: 'none_the_store_asks_the_provider_again',
  provider_capture_manual_review: 'review_capture',
  provider_money_mismatch: 'check_payment_identity_and_amount',
  prepared_receipt_missing: 'review_preparation_receipt',
  prepared_attempt_mismatch: 'review_attempt_identity',
  prepared_timeout_escalated: 'reconcile_payment_at_provider',
  recovery_requires_review: 'review_recovery',
  retry_row_failed: 'inspect_renewal_job_error',
} satisfies Record<NativeRetryDiagnosticReason, string>;

async function scheduledEmail(receipts: ReturnType<typeof createPostgresTransactionalDeliveryStore>, config: StoreConfig, email?: StoreEmailOptions) {
  const env = email?.env ?? {};
  const createTransport = email?.createTransport ?? (env.OPENLUP_EMAIL_MODE === 'test'
    ? await testEmailTransport(await loadOwnedEmailModule().catch(() => undefined), env) : undefined);
  return createStoreEmailDelivery({ env, receipts, signs: storeMailSigns(config), ...(createTransport ? { createTransport } : {}) });
}

async function assertRuntimeRole(pool: pg.Pool) {
  if (!await assertRestrictedRuntimeRole(pool)) throw new Error('starter_runtime_connection_required');
}

const loadSlot = async () => (await (await import('./store-operations.ts')).loadStoreMount()).providerBindings;

/** The store's own tax connection: from its mount, its owned module, or the explicit US local test table. */
async function ownedTaxLifecycle(config: StoreConfig, slot: Awaited<ReturnType<typeof loadSlot>>) {
  if (config.purchase.taxBasis !== 'tax_exclusive' || !config.purchase.taxExclusive) return undefined;
  const adapter = (slot?.taxAdapter as Awaited<ReturnType<typeof loadOwnedTaxQuoteAdapter>>) ?? await loadOwnedTaxQuoteAdapter();
  if (adapter) return createUsTaxLifecycleBridge({ config, adapter });
  return usesExplicitLocalTestTaxTable(config) ? createUsTaxLifecycleBridge({ config }) : undefined;
}

// Read caller overrides once before admission. Selection and retry authority
// must refer to the same inputs even if the caller changes options mid-pass.
function renewalProviders({ paymentAdapter, paymentRailMode, stripeRail, composeProviderRail,
  taxLifecycle, dynamicTax }: ScheduledRenewalOptions) {
  return { paymentAdapter, paymentRailMode, stripeRail, composeProviderRail, taxLifecycle, dynamicTax };
}

/** Zero-I/O refusal when a brief-configured external payment or tax provider has no bound adapter. */
async function scheduledProviderRefusal(
  config: StoreConfig,
  options: ReturnType<typeof renewalProviders>,
  scope: 'tax' | 'renewal',
) {
  const briefProviders = await resolveEffectiveBriefProviders(config);
  if (!briefProviders) return undefined;
  const slot = await loadSlot();
  const { configuredPaymentAdapter } = resolveOwnedPaymentComposition(await loadOwnedPaymentRailModule(), {
    ...(options.paymentAdapter
      ? { paymentAdapter: options.paymentAdapter }
      : slot?.paymentAdapter ? { paymentAdapter: slot.paymentAdapter as NonNullable<typeof options.paymentAdapter> } : {}),
  });
  const ownedTax = options.taxLifecycle || options.dynamicTax ? undefined
    : (slot?.taxAdapter as Awaited<ReturnType<typeof loadOwnedTaxQuoteAdapter>>) ?? await loadOwnedTaxQuoteAdapter();
  const paymentKind = configuredPaymentAdapter?.capabilities.providerKind
    ?? (options.stripeRail || options.composeProviderRail ? briefProviders.payments : null);
  const taxAdapterKind = ownedTax?.capabilities().scope.adapter
    ?? (options.taxLifecycle || options.dynamicTax ? briefProviders.tax : null);
  const status = resolveProviderBindingStatus({ ...config, briefProviders }, { paymentKind, taxAdapterKind });
  if (!status.tax.bound) {
    const { code, fix } = unboundProviderRefusal('tax', status.tax.requested);
    return { kind: 'refused' as const, code, fix };
  }
  if (scope === 'renewal' && !status.payments.bound) {
    const { code, fix } = unboundProviderRefusal('payments', status.payments.requested);
    return { kind: 'refused' as const, code, fix };
  }
  return undefined;
}

/** The tax step of a renewal pass on its own. A tax provider that never answers takes 30 seconds for each order, so the
 * worker repeats it beside the renewal pass, where it holds back no order mail and no renewal. Each posting holds the
 * lock of its order and reads it again, so this pass, the command and the webhook never post one sale twice. */
export async function runScheduledTaxPosting(connectionString: string, config: StoreConfig) {
  const unbound = await scheduledProviderRefusal(config, renewalProviders({}), 'tax');
  if (unbound) return unbound;
  const pool = new pg.Pool({ connectionString, max: 4 });
  try {
    await assertStoreDatabase(pool, config);
    await assertNoMountedPayment(config, loadSlot);
    await assertRuntimeRole(pool);
    const admission = await admitStoreJobs(pool, 'recurring');
    if (!admission.admitted) return refusedJob(admission);
    return await postPendingSales(pool, async () => ownedTaxLifecycle(config, await loadSlot()), otherStores(config));
  } finally { await pool.end(); }
}

/** One invocation from the existing lifecycle command; construction starts no scheduler. */
export async function runScheduledRenewal(
  connectionString: string,
  config: StoreConfig,
  options: ScheduledRenewalOptions = {},
) {
  return runRenewalHost(connectionString, config, options);
}

/**
 * Records a renewal payment that an operator found at the provider. It uses the payment composition of a renewal run,
 * also while renewals are off. It sends no mail, posts no tax and starts no charge.
 */
export async function recordRenewalPayment(connectionString: string, config: StoreConfig, payment: RecordInput, options: ScheduledRenewalOptions = {}) {
  let answer!: RecordAnswer;
  const result = await runRenewalHost(connectionString, config, options, async (record, blocked) => {
    const reason = await blocked(payment.operationId) ?? (record ? undefined : 'payment_rail_unavailable');
    answer = reason ? { kind: 'refused', reason } : await record!(payment);
  });
  if (!answer && result && 'kind' in result && result.kind === 'refused') {
    return { kind: 'refused' as const, code: result.code, fix: 'fix' in result ? result.fix : undefined };
  }
  if (!('reason' in answer)) return answer;
  const { reason, ...rest } = answer;
  return { ...rest, code: reason, fix: recordFix[reason] };
}

async function runRenewalHost(connectionString: string, config: StoreConfig, options: ScheduledRenewalOptions,
  recordPayment?: (record: ScheduledRenewalProviderRail['recordProviderPayment'], blocked: (operationId: string) => Promise<'other_store_renewal' | 'payment_scope_mismatch' | undefined>) => Promise<void>) {
  assertRenewalConfig(config.renewal, config.market.locales);
  const providers = renewalProviders(options);
  const unbound = await scheduledProviderRefusal(config, providers, 'renewal');
  if (unbound) {
    return { ...unbound, paidMail: refusedMail(unbound.code), taxPosting: undefined,
      ...(options.diagnostics ? { diagnostics: { state: 'refused' as const } } : {}) };
  }
  const pool = new pg.Pool({ connectionString, max: 4 });
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString });
  let postTaxAfterFailure: (() => Promise<unknown>) | undefined;
  /** What a held or switched-off store answers while its payment connection is composed. */
  let idle: { kind: 'refused'; code: string; paidMail: ReturnType<typeof refusedMail>;
    taxPosting: Awaited<ReturnType<typeof postPendingSales>> | undefined; diagnostics?: { state: 'refused' | 'disabled' } } | undefined;
  try {
    await assertStoreDatabase(pool, config);
    // An adapter that the caller passes replaces every adapter that this function would load.
    // A simulator admission must stay on the simulator even if the mount changes while jobs run.
    const allowStorePayment = !providers.paymentAdapter && await assertNoMountedPayment(config, loadSlot) === 'legacy';
    await assertRuntimeRole(pool);
    // An operator starts the record of a payment, so a hold of the recurring jobs does not stop it.
    const admission = recordPayment ? { admitted: true as const } : await admitStoreJobs(pool, 'recurring');
    const now = options.now ?? (() => new Date().toISOString());
    const held = admission.admitted ? undefined : { ...refusedJob(admission), paidMail: refusedMail(admission.code), taxPosting: undefined,
      ...(options.diagnostics ? { diagnostics: { state: 'refused' as const } } : {}) };
    const hold = held && await readJobsHold(pool), heldAt = hold && hold !== 'unreadable' ? hold.heldAt : undefined;
    // A held or switched-off store charges nobody. It still asks the provider about the payments that it already sent.
    const paymentsToAsk = async () => (await pool.query('SELECT 1 FROM public.subscription_renewal_payments_due($1::timestamptz,NULL,1,$2::timestamptz)',
      [now(), heldAt ?? null])).rows.length > 0;
    if (held && !(heldAt && await paymentsToAsk())) return held;
    const publicOrigin = options.publicOrigin ?? config.publicOrigin;
    const composeTax = async () => {
      const slot = await loadSlot();
      return { slot, effectiveTaxLifecycle: providers.taxLifecycle ?? (providers.dynamicTax ? undefined : await ownedTaxLifecycle(config, slot)) };
    };
    let tax: ReturnType<typeof composeTax> | undefined;
    // Paid sales that are not posted yet need no renewal switch. Without such a sale the store's mount stays unloaded.
    const postTax = async () => options.taxPosting !== false && config.purchase.taxBasis === 'tax_exclusive'
      ? postPendingSales(pool, async () => (await (tax ??= composeTax())).effectiveTaxLifecycle, otherStores(config)) : undefined;
    if (!recordPayment && !held) postTaxAfterFailure = postTax;
    const sendPaidMail = async () => {
      const delivery = await scheduledEmail(receipts, config, options.email);
      const dispatch = await createPaidMailHost({ delivery, executor: pool, pool, config,
        ...(options.capture ? { capture: options.capture } : {}), ...(publicOrigin ? { publicOrigin } : {}) }).run();
      return options.diagnostics ? { ...dispatch, emailMode: delivery.mode,
        ...(delivery.issue ? { emailIssue: delivery.issue } : {}) } : dispatch;
    };
    let paidMail!: Awaited<ReturnType<typeof sendPaidMail>>;
    if (!recordPayment && !held) paidMail = await sendPaidMail();
    const off = !config.renewal.enabled && !recordPayment && !held;
    if (off) postTaxAfterFailure = undefined;
    const disabled = off ? {
      kind: 'refused' as const, code: 'disabled', paidMail, taxPosting: await postTax(),
      ...(options.diagnostics ? { diagnostics: { state: 'disabled' as const } } : {}),
    } : undefined;
    if (disabled && !await paymentsToAsk()) return disabled;
    idle = held ?? disabled;
    const { slot, effectiveTaxLifecycle } = await (tax ??= composeTax());
    const other = await otherStoreSubscriptions(pool, config);
    const withSession = async <T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> => {
      const db = await pool.connect(); try { return await work(db); } finally { db.release(); }
    };
    const withTransaction = async <T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> => withSession(async db => {
      await db.query('BEGIN');
      try { const value = await work(db); await db.query('COMMIT'); return value; }
      catch (error) { await db.query('ROLLBACK'); throw error; }
    });
    async function installedHistory() {
      const rows = (await pool.query('SELECT catalog_path,sha256,position FROM public.platform_schema_migrations ORDER BY position')).rows;
      if (!rows.length) throw new Error('starter_renewal_schema_unavailable');
      return { version: createHash('sha256').update(JSON.stringify(rows)).digest('hex'), migration: String(rows.at(-1)!.catalog_path) };
    }
    const catalogue = await installedHistory(), codec = createNativeRenewalCodec();
    const sandbox = composeRenewalSandbox({ executor: pool, withTransaction, codec, config: config.renewal,
      now, failureTemplate: config.purchase.sandbox.dunningTemplateSlug,
      recoveredTemplate: config.purchase.sandbox.recoveryTemplateSlug, recoveryPath: config.purchase.sandbox.recoveryUrlPath });
    const providerMethods = new Map<string, { methodRef: string; customerRef: string | null; authorizationRef: string }>();
    async function refreshProviderMethods() {
      providerMethods.clear();
      for (const [id, method] of await loadDueProviderMethods(pool, now())) {
        providerMethods.set(id, method);
      }
    }
    /** What the first charge and every retry of a renewal have in common. */
    function providerCharge(snapshot: RenewalFrozenSnapshot,
      order: { settlementIntentId: string; orderId: string; identityKey: string; requestFingerprint: string },
      saved: { methodRef: string; customerRef: string | null }): Omit<RenewalExecutionRequest, 'executionIdempotencyKey' | 'externalIdempotencyKey'> {
      if (snapshot.cycle.status !== 'correlated') throw new Error('subscription_renewal_cycle_correlation_required');
      return {
        cycleIdempotencyKey: order.identityKey,
        requestFingerprint: order.requestFingerprint,
        paymentIntentId: order.settlementIntentId,
        orderRef: order.orderId,
        orderId: order.orderId,
        amountMinor: snapshot.pricingSnapshot.totalAmountMinor,
        currency: snapshot.pricingSnapshot.currency,
        mode: 'subscription',
        flow: 'off_session',
        clientId: snapshot.clientId,
        customerRef: saved.customerRef ?? snapshot.payerAccountRef,
        paymentMethodRef: saved.methodRef,
        recurringModel: 'unscheduled',
        payer: null,
      };
    }
    let configuredPaymentAdapter: PaymentAdapter | undefined = providers.paymentAdapter;
    if (allowStorePayment) {
      const owned = await loadOwnedPaymentRailModule();
      const paymentAdapter = slot?.paymentAdapter as PaymentAdapter | undefined;
      configuredPaymentAdapter = resolveOwnedPaymentComposition(owned, paymentAdapter ? { paymentAdapter } : {}).configuredPaymentAdapter;
    }
    let providerRail: ScheduledRenewalProviderRail | undefined = providers.stripeRail
      ?? providers.composeProviderRail?.call(options, { executor: pool, withTransaction, codec, now });
    let offlineMixedCard = false;
    let stripeAdapter: PaymentAdapter | undefined;
    let providerRetry: ReturnType<typeof createProviderRetry> | undefined;
    if (!providerRail && configuredPaymentAdapter) {
      const mode = providers.paymentRailMode ?? slot?.paymentRailMode ?? config.purchase.taxExclusive?.mode ?? 'test';
      let sale: Awaited<ReturnType<typeof createSaleRetry>>;
      // A caller replacing any part of the store's rail must supply its own authority.
      const eligible = !held && config.renewal.usSaleRetry === true && effectiveTaxLifecycle
        && mode === 'test' && configuredPaymentAdapter.capabilities.providerKind === referenceCardProvider;
      const usesStoreBindings = allowStorePayment && !recordPayment && !idle && config.renewal.enabled
        && providers.paymentAdapter === undefined && providers.paymentRailMode === undefined
        && providers.taxLifecycle === undefined && providers.dynamicTax === undefined && !providers.composeProviderRail;
      const saleOwner = eligible && (options.saleOwner ?? (usesStoreBindings ? slot?.saleOwner : undefined));
      const composed = composePortablePaymentRail({
        enabled: true,
        executor: pool,
        withTransaction,
        adapter: configuredPaymentAdapter,
        mode,
        ...(configuredPaymentAdapter.capabilities.providerKind === referenceCardProvider ? {
          ...(saleOwner ? { saleRetryLease: async (intent: string, generation: string) => sale?.lease(intent, generation) ?? null } : {}),
          async renewalCardScope(intent: string, attempt: string) {
            const original = await mixedOperation(intent);
            if (!original) return undefined;
            if (original.reason || !original.scope) throw new Error('starter_subscription_settlement_mismatch');
            if (sale && !attempt.startsWith('sale-retry:')) await sale.enroll(intent);
            return original.scope;
          },
        } : {}),
        searchPaymentIntentsByMetadata: async query => options.searchPaymentIntentsByMetadata
          ? options.searchPaymentIntentsByMetadata(query)
          : { ids: [] },
        ensureCustomer: async () => { throw new Error('starter_renewal_customer_setup_unsupported'); },
        resolveMethodOwner: async () => null,
        resolveSavedMethodOwner: async () => null,
        // Replaced below by the retries that can read this provider's payments.
        retry: sandbox.retry,
        failureTemplate: config.purchase.sandbox.dunningTemplateSlug,
        recoveredTemplate: config.purchase.sandbox.recoveryTemplateSlug,
        recoveryPath: config.purchase.sandbox.recoveryUrlPath,
        now,
      });
      // A matching provider key alone cannot authorize an offline checkout on a remounted rail.
      offlineMixedCard = providers.paymentAdapter?.offlineMixedCard === true && providers.paymentRailMode === 'test'
        && composed.paymentRail.adapter === providers.paymentAdapter && composed.paymentRail.provider === 'card_gateway'
        && configuredPaymentAdapter.capabilities.unattended === 'supported' && configuredPaymentAdapter.capabilities.readback === 'supported';
      if (mode === 'test' && composed.paymentRail.provider === referenceCardProvider) stripeAdapter = composed.paymentRail.adapter;
      if (saleOwner) {
        const policy = renewalSalePolicy(pool, config, effectiveTaxLifecycle!, saleOwner);
        if (policy) sale = await createSaleRetry(pool, composed.paymentRail, policy, other);
      }
      providerRetry = createProviderRetry({ sale, executor: pool, rail: composed.paymentRail, payments: composed.subscriptionPorts.retry.payments,
        failures: composed.subscriptionPorts.providerLifecycle.failureHandoff, simulator: sandbox.retry, charge: providerCharge, skipSubscription: other, maxAgeHours: retryMaxAgeHours(config.renewal), limit: config.renewal.batchLimit,
        leaseSeconds: config.renewal.leaseSeconds, now });
      providerRail = {
        recordProviderPayment: composed.recordProviderPayment,
        settlePayments: composed.settlePayments,
        subscriptionPorts: {
          paymentRails: composed.subscriptionPorts.paymentRails,
          providerLifecycle: composed.subscriptionPorts.providerLifecycle,
          retry: {
            ...composed.subscriptionPorts.retry,
            ...providerRetry.retry,
            retryCadence: { backoffHours: config.renewal.retryBackoffHours },
          },
        },
      };
    }
    const policy = {
      ...sandbox.policy,
      validateInput(input: Parameters<typeof sandbox.policy.validateInput>[0]) {
        if (input.recurringModel === 'sandbox') {
          sandbox.policy.validateInput(input);
          return;
        }
        if (!input.paymentMethodRef || input.mode !== 'subscription' || input.flow !== 'off_session' || input.amountMinor <= 0) {
          throw new Error('starter_renewal_provider_input_invalid');
        }
      },
      executionInput(
        due: Parameters<typeof sandbox.policy.executionInput>[0],
        operation: Parameters<typeof sandbox.policy.executionInput>[1],
        prepared: Parameters<typeof sandbox.policy.executionInput>[2],
      ) {
        const snapshot = operation.cycleSnapshot;
        if (snapshot.settlementChannelKey === 'sandbox') {
          return sandbox.policy.executionInput(due, operation, prepared);
        }
        const saved = providerMethods.get(snapshot.subscriptionId);
        if (!saved) throw new Error('starter_renewal_method_unavailable');
        return { ...providerCharge(snapshot, { ...prepared, identityKey: operation.identityKey, requestFingerprint: operation.operationFingerprint }, saved),
          executionIdempotencyKey: `${operation.identityKey}:initial`,
          externalIdempotencyKey: `${operation.identityKey}:${snapshot.settlementChannelKey}` };
      },
    };
    let dynamicTax: RenewalDynamicTaxPort | undefined = providers.dynamicTax;
    let offlineTax = false;
    if (!dynamicTax && effectiveTaxLifecycle && config.purchase.taxBasis === 'tax_exclusive' && config.purchase.taxExclusive) {
      offlineTax = effectiveTaxLifecycle.offline === true && config.purchase.taxExclusive.mode === 'test';
      dynamicTax = createUsRenewalDynamicTaxPort({
        pool,
        lane: { run: withTransaction },
        privacyRegistry: createStarterPersonalDataRegistry(),
        config,
        taxLifecycle: effectiveTaxLifecycle,
      });
    }
    const offlineReady = offlineMixedCard && offlineTax;
    const acceptsStripe = (context: Record<string, unknown>) => matchesMixedPaymentScope(context, config, stripeAdapter);
    // Prepared attempts bypass fresh purchase admission. Check the original order
    // before searching or reading a provider on a later invocation.
    async function mixedOperation(intent: string) {
      const row = (await pool.query<{ id: string; operation_fingerprint: string; channel: string }>(
        `SELECT op.id, op.operation_fingerprint, o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}' AS channel
        FROM public.commerce_settlement_intents i
        JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
        LEFT JOIN public.subscription_activations a ON a.subscription_id=op.subscription_id
        JOIN public.commerce_orders o ON o.id=coalesce(a.order_id,
          (public.subscription_renewal_purchase_terms(op.subscription_id)#>>'{purchaseGroup,orderId}')::uuid)
        WHERE i.id=$1::uuid AND (o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card'
          OR o.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NOT NULL)`, [intent])).rows[0];
      if (!row) return null;
      if (row.channel === 'offline_card') {
        return { ...row, scope: undefined, reason: offlineReady ? null : 'starter_offline_renewal_rail_required' };
      }
      // Only a scoped receipt requires the new SQL owner. Unmarked legacy
      // provider renewals continue to work against the previous catalogue.
      const { rows: [accepted] } = await pool.query('SELECT public.commerce_checkout_payment_scope_v1($1::uuid) AS scope', [intent]);
      const scope = acceptsStripe({ paymentChannel: row.channel, paymentScope: accepted?.scope }) ? mixedPaymentScope(config) : undefined;
      return { ...row, scope, reason: scope ? null : 'starter_subscription_settlement_mismatch' };
    }
    if (recordPayment) {
      await recordPayment(providerRail?.recordProviderPayment, async operationId => {
        const { rows: [found] } = await pool.query<{ subscription_id: string; intent: string | null }>(
          `SELECT op.subscription_id, i.id AS intent FROM public.subscription_renewal_operations op
           LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id WHERE op.id=$1::uuid`, [operationId]);
        if (found && await other?.(found.subscription_id)) return 'other_store_renewal';
        return found?.intent && (await mixedOperation(found.intent))?.reason ? 'payment_scope_mismatch' : undefined;
      });
      return undefined as never; // The caller took the answer in its callback.
    }
    /** Before anything is charged, every payment that has no final result yet gets the provider's own answer. */
    const settle = async () => {
      const settled = await providerRail?.settlePayments?.({ ...(heldAt ? { heldAt } : {}), limit: config.renewal.batchLimit, budgetMs: config.renewal.leaseSeconds * 1000 / 3,
        skip: async ({ subscriptionId, intentId }) => await other?.(subscriptionId) === true || Boolean((await mixedOperation(intentId))?.reason) });
      // One unreadable payment must not hold back the others. No text of the provider goes into the log.
      for (const { operationId, error } of settled?.failures ?? [])
        console.error(JSON.stringify({ renewalPayment: { operationId, code: starterDiagnosticCode(error) ?? 'starter_renewal_payment_not_settled' } }));
    };
    if (held || disabled) {
      idle = undefined;
      await settle();
      return (held ?? disabled)!;
    }
    const paymentRails = {
      resolve(channelKey: string): RenewalPaymentRail | null {
        const rail = providerRail?.subscriptionPorts.paymentRails.resolve(channelKey);
        if (!rail) return sandbox.paymentRails.resolve(channelKey);
        if (channelKey !== referenceCardProvider && (offlineReady || channelKey !== 'card_gateway')) return rail;
        return {
          execute: request => rail.execute(request),
          async findExternalAttempt(request) {
            return (await mixedOperation(request.settlementIntentId))?.reason ? null : rail.findExternalAttempt(request);
          },
          async readOutcome(request) {
            const blocked = await mixedOperation(request.settlementIntentId);
            if (!blocked?.reason) return rail.readOutcome(request);
            const checkedAt = now();
            return { status: 'unknown', disposition: 'ambiguous', operationId: blocked.id,
              requestFingerprint: blocked.operation_fingerprint, eventKey: '', verifiedEvidenceRef: '',
              externalAttemptRef: request.externalAttemptRef, occurredAt: null, observedAt: checkedAt,
              firstRecordedAt: checkedAt, amountMinor: null, currency: null, reason: blocked.reason };
          },
        };
      },
    };
    const baseRetry = providerRail ? providerRail.subscriptionPorts.retry : sandbox.retry;
    const retry = config.policyAuthority === 'database'
      ? providerRail
        ? (() => {
            const { retryCadence: _ignored, ...rest } = baseRetry;
            return rest;
          })()
        : {
            ...baseRetry,
            retryCadence: { backoffHours: await retryHours(pool, config) },
          }
      : baseRetry;
    const binding = createRenewalJob({
      config: config.renewal,
      withSession,
      beforeRun: async () => {
        await settle();
        await sandbox.refresh();
        await refreshProviderMethods();
        await providerRetry?.refresh();
      },
      // Loaded here, so that a module that cannot load holds no paid sale back.
      afterRun: (await import('../owned/renewal-policy.ts')).renewalPolicy,
      native: {
        executor: pool,
        ...(other ? { skipSubscription: other } : {}),
        initialPurchaseIssue: subscriptionId => ensureStarterRenewalEvidence(pool, subscriptionId, offlineReady, acceptsStripe),
        withTransaction,
        codec,
        settlement: db => createPostgresRenewalSettlementPort(db, codec, withTransaction),
        inventory: createPostgresRenewalReservationPort(pool),
        paymentRails,
        ...(providerRail ? { providerLifecycle: providerRail.subscriptionPorts.providerLifecycle } : {}),
        policy,
        ...(dynamicTax ? { dynamicTax } : {}),
        retry,
        ...(options.diagnostics === undefined ? {} : { retryDiagnostics: options.diagnostics }),
        failureTemplate: config.purchase.sandbox.dunningTemplateSlug,
        recoveryPath: config.purchase.sandbox.recoveryUrlPath,
        workerId: `starter:${config.id}`,
        now,
        catalogue,
        async readiness(schema) {
          const history = await installedHistory();
          const present = await Promise.all(schema.objects.map(async object => {
            const query = buildSchemaObjectProbe(object);
            return (await pool.query(query.text, [...query.values])).rows[0]?.present === true;
          }));
          const ready = history.version === schema.version && present.every(Boolean) && await renewalLedgerReady(pool);
          return { state: ready ? 'ready' : 'unsatisfied',
            candidate: { artifact: 'local-candidate', configuration: config.id, environment: 'local-demonstration',
              database: String((await pool.query('SELECT current_database() AS name')).rows[0].name), schema: history.version },
            loadedPackages: [], issues: ready ? [] : [{ code: 'OPENLUP_E_SCHEMA_BEHIND', package: '@openlup/platform',
              subject: 'subscriptions', fix: 'Complete the selected installation with its installation command.' }] };
        },
      },
    });
    // This run can settle renewals by readback, so sales post after it.
    const result = await binding.services.run();
    postTaxAfterFailure = undefined;
    const taxPosting = await postTax();
    if (!options.diagnostics) return { ...result, paidMail, taxPosting };
    if (result === null) return { paidMail, taxPosting, diagnostics: { state: 'busy' as const } };
    if ('kind' in result) return { ...result, paidMail, taxPosting, diagnostics: { state: 'refused' as const } };
    const waiting = providerRetry?.held() ?? [];
    const retries = [...result.retries.filter(retry => !waiting.some(row => row.operationId === retry.operationId))
      .map(retry => retry.reason ? { ...retry, nextStep: retryNextStep[retry.reason] } : retry), ...waiting];
    const counts = summarizeRenewalRun({ ...result, retries });
    const state = counts.errors > 0 ? 'row_failure' : counts.checked === 0 ? 'idle' : 'completed';
    return { ...result, retries, paidMail, taxPosting, diagnostics: { state, ...counts } };
  } catch (error) {
    // A connection that cannot be composed must not hide that the store is held or switched off. The next run asks again.
    if (idle) {
      console.error(JSON.stringify({ renewalPayments: { code: starterDiagnosticCode(error) ?? 'starter_renewal_payments_not_asked' } }));
      return idle;
    }
    // No failure of mail or renewals holds a paid sale back. It discards this run's result, so report the sales on their own.
    const taxPosting = await postTaxAfterFailure?.().catch(() => undefined);
    if (taxPosting) console.error(JSON.stringify({ taxPosting }));
    throw error;
  } finally {
    await Promise.all([receipts.close(), pool.end()]);
  }
}

/** Load saved non-sandbox payment methods only for due subscriptions or active retry/stock-wait obligations. */
export async function loadDueProviderMethods(pool: Pick<pg.Pool, 'query'>, asOf: string) {
  const methods = new Map<string, { methodRef: string; customerRef: string | null; authorizationRef: string }>();
  const rows = (await pool.query(`SELECT s.id, t.authorization_ref, t.payer_account_ref,
    CASE WHEN public.subscription_method_has_recorded_ref(s.id)
      THEN public.subscription_method_health_read(s.id)->>'provider_method_ref'
      ELSE m.method_ref END AS method_ref,
    CASE WHEN public.subscription_method_has_recorded_ref(s.id)
      THEN public.subscription_method_health_read(s.id)->>'provider_customer_ref'
      ELSE t.payer_account_ref END AS customer_ref
    FROM public.subscriptions s
    JOIN public.subscription_renewal_terms t ON t.subscription_id = s.id
    LEFT JOIN public.subscription_method_states m ON m.subscription_id = s.id
    WHERE t.settlement_channel_key <> 'sandbox' AND s.status = 'active'
      AND (
        s.next_cycle_at <= $1::timestamptz
        OR EXISTS (SELECT 1 FROM public.subscription_retry_obligations o WHERE o.subscription_id = s.id AND o.state IN ('waiting', 'prepared'))
        OR EXISTS (SELECT 1 FROM public.subscription_stock_wait_cases c WHERE c.subscription_id = s.id AND c.state IN ('waiting', 'stock_secured'))
      )`, [asOf])).rows;
  for (const row of rows) {
    if (typeof row.method_ref === 'string' && row.method_ref.length > 0) {
      methods.set(String(row.id), {
        methodRef: row.method_ref,
        customerRef: row.customer_ref == null ? null : String(row.customer_ref),
        authorizationRef: String(row.authorization_ref),
      });
    }
  }
  return methods;
}

/** One bounded local scheduled invocation. No timer, HTTP mutation or settings seed. */
export async function runScheduledCare(connectionString: string, config: StoreConfig, options: {
  publicOrigin?: string; now?: () => string; capture?: PrivateCapture; email?: StoreEmailOptions;
  /** False writes no private summary of this pass. The worker repeats it every five minutes. Message evidence stays. */
  summary?: boolean;
} = {}) {
  assertSubscriptionCare(config.renewal.subscriptionCare);
  const pool = new pg.Pool({ connectionString, max: 4 });
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString });
  const capture = options.capture ?? createPrivateCapture();
  const withSession = async <T>(work: (db: pg.PoolClient) => Promise<T>) => {
    const db = await pool.connect(); try { return await work(db); } finally { db.release(); }
  };
  const withTransaction = async <T>(work: (db: pg.PoolClient) => Promise<T>) => withSession(async db => {
    try { await db.query('BEGIN'); const value = await work(db); await db.query('COMMIT'); return value; }
    catch (error) { await db.query('ROLLBACK'); throw error; }
  });
  try {
    await assertStoreDatabase(pool, config);
    await assertRuntimeRole(pool);
    const admission = await admitStoreJobs(pool, 'recurring');
    if (!admission.admitted) return refusedJob(admission);
    // A broken handoff roster must not stop scheduled buyer notices.
    const supportIssue = await reconcileSupportAssignments(pool, config.id, options.now?.())
      .then(() => null, () => 'support_assignment_unavailable');
    const email = await scheduledEmail(receipts, config, options.email);
    const emailState = { emailMode: email.mode, ...(email.issue ? { emailIssue: email.issue } : {}) };
    // A run that does not start still names what is wrong with the mail settings.
    const refused = (code: 'busy' | 'disabled') => ({ kind: 'refused' as const, code, ...(email.issue ? emailState : {}) });
    if (!config.renewal.subscriptionCare.enabled) {
      if (supportIssue) throw new Error(supportIssue);
      return refused('disabled');
    }
    if (!await renewalLedgerReady(pool)) throw new Error('starter_care_installation_required');
    const metadata = findPackageJSON('@openlup/platform/subscriptions', import.meta.url);
    if (!metadata) throw new Error('starter_care_artifact_required');
    const version: unknown = JSON.parse(readFileSync(metadata, 'utf8')).version;
    if (typeof version !== 'string') throw new Error('starter_care_artifact_required');
    const publicOrigin = config.publicOrigin ?? options.publicOrigin ?? 'http://127.0.0.1:4319';
    const local = createLifecycleNoticeHost({ config, publicOrigin, withTransaction, capture, receipts, email });
    const extra = createCareCapture({ config, publicOrigin, capture, receipts, email });
    // The subscriptions of another demo in this database wait for its own worker.
    const other = await otherStoreSubscriptions(pool, config), skip = other ? { skipSubscription: other } : {};
    const notices = createPostgresLifecycleMessages({ ...local, ...skip, requireUpcomingCharge: true, requireEnrollmentTerms: true, spreadRetries: true, bindOperator: extra.bindOperator,
      delivery: {
        send: command => command.recipientReference.startsWith('operator:') ? extra.delivery.send(command) : local.delivery.send(command),
        async readReceipt(key) {
          const record = await capture.read(key);
          return record && typeof record === 'object' && !Array.isArray(record) && record.kind === 'operator_escalation'
            ? extra.delivery.readReceipt(key) : local.delivery.readReceipt(key);
        },
      }, withSession, reconcileChanges: true, reconcileDeliverySchedule: true, reportDeclinedRenewals: true, dispatch: config.renewal.subscriptionCare.dispatch, recovered: config.renewal.subscriptionCare.recovered, notices: config.renewal.subscriptionCare.notices });
    const winback = createPostgresSubscriptionWinback({ ...skip, withSession, bind: extra.bindWinback, delivery: extra.delivery });
    const outcome = await withSession(async db => {
      const name = `subscription-care:${config.id}`;
      if ((await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [name])).rows[0]?.acquired !== true) return refused('busy');
      try {
        const ledger = createPostgresPlatformJobRunLedger(db, { releaseCorrelation: () => ({ artifact: version }), defaultFailureReason: 'care_run_failed' });
        const invocation = { triggerKind: 'scheduler' as const, invocationSource: 'starter-lifecycle' };
        const claim = await ledger.claimJobRun(name, invocation, config.renewal.subscriptionCare.leaseSeconds);
        if (!claim.acquired || !claim.runId) return refused('busy');
        try {
          const autoResume = await createPostgresSubscriptionAutoResume(pool, { ...skip, withSession }).run(config.renewal.subscriptionCare.batchLimit, options.now?.());
          const deferred = email.mode === 'disabled' || email.mode === 'unavailable';
          const messages = deferred ? { sent: 0, failed: 0, deferred: true } : await notices.run(config.renewal.subscriptionCare.batchLimit);
          const retention = await winback.run(config.renewal.subscriptionCare.batchLimit);
          const result = { autoResume, messages, retention, ...emailState };
          if (options.summary !== false) await capture.writeOnce(`subscription-care-run:${claim.runId}`, JSON.parse(JSON.stringify(result)));
          if (!await ledger.finishJobRun(name, claim.runId, invocation, email.issue || autoResume.failed || messages.failed || retention.failed ? 'failed' : 'success', {
            checked: autoResume.scanned + retention.scanned, updated: autoResume.resumed + messages.sent + retention.sent,
            failures: autoResume.failed + messages.failed + retention.failed, skipped: false,
          }, { countsAvailable: true })) throw new Error('starter_care_lease_lost');
          return result;
        } catch (error) {
          await ledger.finishJobRun(name, claim.runId, invocation, 'failed', { checked: 0, updated: 0, failures: 1, skipped: false, reason: 'care_run_failed' }, { countsAvailable: false });
          throw error;
        }
      } finally { await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [name]); }
    });
    if (supportIssue) throw new Error(supportIssue);
    return outcome;
  } finally { await receipts.close(); await pool.end(); }
}
