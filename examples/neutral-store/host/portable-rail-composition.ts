import { createPostgresPaymentProviderReconciliationPort, createPostgresProviderPaymentRail, createPostgresPaymentMethodSetup, type NormalizedProviderPaymentWebhook, type PaymentWebhookControlPort } from '@openlup/platform/payments';
import type { PaymentAdapter, PaymentAttemptPort } from '@openlup/platform/payments/contracts';
import { createNativeRenewalCodec, createPostgresProviderRenewalBinding, createPostgresProviderRenewalPaymentRecorder, createPostgresRenewalSettlementPort } from '@openlup/platform/subscriptions';
import type { createNativeSubscriptionBinding } from '@openlup/platform/subscriptions';

type Native = Parameters<typeof createNativeSubscriptionBinding>[0];
type Payment = Parameters<typeof createPostgresProviderPaymentRail>[0];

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
  renewalCardScope?(intent: string): Promise<Parameters<PaymentAttemptPort['execute']>[0]['paymentScope']>;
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
        const paymentScope = await input.renewalCardScope?.(request.intentRef);
        return paymentRail.execute(paymentScope ? { ...request, paymentScope, methodSelection: { family: 'card' } } : request);
      },
      adapter: { ...(adapter.accountScope ? { accountScope: adapter.accountScope } : {}), readbackPort: {
        async readPayment(request) {
          const observed = await paymentRail.adapter.readbackPort.readPayment(request);
          if (!('observedMoney' in observed)) return observed;
          const readback: Omit<typeof observed, 'capturedAmountBasis'> & {
            capturedAmountBasis?: NonNullable<typeof observed.capturedAmountBasis>;
          } = {
            kind: observed.kind,
            identity: observed.identity,
            expectedMoney: observed.expectedMoney,
            purpose: observed.purpose,
            observedMoney: observed.observedMoney,
            providerOccurredAt: observed.providerOccurredAt,
          };
          if ('refusal' in observed) readback.refusal = observed.refusal;
          if ('handoff' in observed) readback.handoff = observed.handoff;
          // The proof that a payment belongs to its renewal. Without it, nobody can record a payment by hand.
          if (observed.intentRef !== undefined) readback.intentRef = observed.intentRef;
          if (observed.providerAccountRef !== undefined) readback.providerAccountRef = observed.providerAccountRef;
          if (observed.unfinished !== undefined) readback.unfinished = observed.unfinished;
          const capturedAmountBasis = observed.capturedAmountBasis;
          if (capturedAmountBasis !== undefined) readback.capturedAmountBasis = capturedAmountBasis;
          return readback;
        },
      } },
    },
    search: async ({ localIntentId, limit }) => (await input.searchPaymentIntentsByMetadata({ key: 'paymentIntentId', value: localIntentId, limit })).ids };
  const renewal = createPostgresProviderRenewalBinding(selected);
  return {
    paymentRail,
    /** For an operator who found a renewal payment at the provider. It never charges. */
    recordProviderPayment: createPostgresProviderRenewalPaymentRecorder({ ...selected,
      reconciliationFor: db => createPostgresPaymentProviderReconciliationPort(db, truth) }).recordProviderPayment,
    paymentMethodSetup: createPostgresPaymentMethodSetup(input.executor, { enabled: () => input.enabled,
      methodPort: adapter.methodPort!, ensureCustomer: input.ensureCustomer }),
    // Spread these into createNativeSubscriptionBinding with the host's single
    // population lease, inventory, execution-input policy and readiness probe.
    subscriptionPorts: { codec, settlement, paymentRails: renewal.paymentRails, providerLifecycle: renewal.lifecycle,
      retry: { ...input.retry, payments: renewal.retryPayments, recoveredTemplate: input.recoveredTemplate } },
  };
}
