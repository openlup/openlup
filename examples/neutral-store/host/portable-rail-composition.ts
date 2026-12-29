import { createPostgresPaymentProviderReconciliationPort, createPostgresProviderPaymentRail, createPostgresPaymentMethodSetup, type NormalizedProviderPaymentWebhook, type PaymentWebhookControlPort } from '@openlup/platform/payments';
import type { PaymentAdapter, PaymentAttemptPort } from '@openlup/platform/payments/contracts';
import { createNativeRenewalCodec, createPostgresProviderRenewalBinding, createPostgresProviderRenewalPaymentRecorder, createPostgresProviderRenewalSettle, createPostgresRenewalSettlementPort } from '@openlup/platform/subscriptions';
import type { createNativeSubscriptionBinding } from '@openlup/platform/subscriptions';

type Native = Parameters<typeof createNativeSubscriptionBinding>[0];
type Payment = Parameters<typeof createPostgresProviderPaymentRail>[0];

type RenewalAdapter = Parameters<typeof createPostgresProviderRenewalBinding>[0]['paymentRail']['adapter'];
/** The part of a payment adapter that renewals use, with only the payment facts that the store keeps. */
export function renewalAdapter(adapter: PaymentAdapter, rail: Pick<ReturnType<typeof createPostgresProviderPaymentRail>, 'adapter'>): RenewalAdapter {
  // An adapter without readback still mounts.
  const findPayments = adapter.readbackPort?.findPayments;
  return { ...(adapter.accountScope ? { accountScope: adapter.accountScope } : {}),
    // With both, a second collected payment of a renewal goes back to the customer.
    ...(adapter.createRefund && adapter.findRefund ? { createRefund: adapter.createRefund.bind(adapter), findRefund: adapter.findRefund.bind(adapter) } : {}),
    readbackPort: {
      ...(findPayments ? { findPayments: findPayments.bind(adapter.readbackPort) } : {}),
      async readPayment(request) {
        const observed = await rail.adapter.readbackPort.readPayment(request);
        if (!('observedMoney' in observed)) return observed;
        const { kind, identity, expectedMoney, purpose, observedMoney, providerOccurredAt } = observed;
        const optional = ['refusal', 'handoff', 'intentRef', 'providerAccountRef', 'unfinished', 'capturedAmountBasis'] as const;
        return { kind, identity, expectedMoney, purpose, observedMoney, providerOccurredAt,
          ...Object.fromEntries(optional.flatMap(name => observed[name] === undefined ? [] : [[name, observed[name]]])) };
      },
    } };
}

/** Shared server composition for a portable provider payment + renewal rail.
 * The host owns provider construction, credentials, live-mode policy and route auth.
 * Its client confirms off-session requests and leaves interactive confirmation
 * to the browser. Empty search results never authorize another charge.
 */
export function composePortablePaymentRail(input: {
  enabled: boolean;
  executor: Native['executor']; withTransaction: Native['withTransaction'];
  adapter: PaymentAdapter; mode: "live" | "test";
  /** Where applicable, recheck and carry the accepted card scope into the durable attempt. */
  saleRetryLease?: Payment['saleRetryLease'];
  renewalCardScope?(intent: string, attempt: string): Promise<Parameters<PaymentAttemptPort['execute']>[0]['paymentScope']>;
  searchPaymentIntentsByMetadata(input: { key: string; value: string; limit: number }): Promise<{ ids: string[] }>;
  ensureCustomer(input: { clientId: string; metadata: Record<string, string>; idempotencyKey: string }): Promise<string>;
  resolveMethodOwner: Payment['resolveMethodOwner']; resolveSavedMethodOwner: Payment['resolveSavedMethodOwner'];
  retry: Pick<Native['retry'], 'readFrozenMandate' | 'retryInput'>;
  failureTemplate: string; recoveredTemplate: string; recoveryPath: string;
  now(): string;
  composeWebhook?: (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort;
  afterProcessed?: Payment['afterProcessed'];
}) {
  const codec = createNativeRenewalCodec(), adapter = input.adapter;
  const truth = { dunningTemplateSlug: input.failureTemplate, recoveryTemplateSlug: input.recoveredTemplate, recoveryUrlPath: input.recoveryPath };
  const paymentRail: ReturnType<typeof createPostgresProviderPaymentRail> = createPostgresProviderPaymentRail({ executor: input.executor, adapter, mode: input.mode, truth,
    ...(input.saleRetryLease ? { saleRetryLease: input.saleRetryLease } : {}),
    resolveMethodOwner: input.resolveMethodOwner, resolveSavedMethodOwner: input.resolveSavedMethodOwner,
    composeWebhook: (event, control) => {
      const renewalControl = renewal.composeWebhook(event, control);
      return input.composeWebhook ? input.composeWebhook(event, renewalControl) : renewalControl;
    },
    ...(input.afterProcessed ? { afterProcessed: input.afterProcessed } : {}),
  });
  const settlement = (db: Native['executor']) => createPostgresRenewalSettlementPort(db, codec, input.withTransaction);
  const selected: Parameters<typeof createPostgresProviderRenewalBinding>[0] = { enabled: input.enabled, channelKey: adapter.capabilities.providerKind, executor: input.executor,
    withTransaction: input.withTransaction, codec, settlement, truth, now: input.now,
    paymentRail: {
      ...paymentRail,
      async execute(request) {
        const paymentScope = await input.renewalCardScope?.(request.intentRef, request.attemptRef);
        return paymentRail.execute(paymentScope ? { ...request, paymentScope, methodSelection: { family: 'card' } } : request);
      },
      adapter: renewalAdapter(adapter, paymentRail),
    },
    search: async ({ localIntentId, limit }) => (await input.searchPaymentIntentsByMetadata({ key: 'paymentIntentId', value: localIntentId, limit })).ids };
  const renewal = createPostgresProviderRenewalBinding(selected);
  const recorder = { ...selected, reconciliationFor: (db: Native['executor']) => createPostgresPaymentProviderReconciliationPort(db, truth) };
  return {
    paymentRail,
    /** For an operator who found a renewal payment at the provider. It never charges. */
    recordProviderPayment: createPostgresProviderRenewalPaymentRecorder(recorder).recordProviderPayment,
    /** For the renewal job: asks the provider about every payment without a final result, and ends it. It never charges. */
    settlePayments: createPostgresProviderRenewalSettle(recorder).settlePayments,
    paymentMethodSetup: createPostgresPaymentMethodSetup(input.executor, { enabled: () => input.enabled,
      methodPort: adapter.methodPort!, ensureCustomer: input.ensureCustomer }),
    // Spread these into createNativeSubscriptionBinding with the host's single
    // population lease, inventory, execution-input policy and readiness probe.
    subscriptionPorts: { codec, settlement, paymentRails: renewal.paymentRails, providerLifecycle: renewal.lifecycle,
      retry: { ...input.retry, payments: renewal.retryPayments, recoveredTemplate: input.recoveredTemplate } },
  };
}
