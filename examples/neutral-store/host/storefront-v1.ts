import type { Locale as PlatformLocale } from '@openlup/platform/communications/contracts';
import { z } from 'zod';
import { actionAdmission, type ApplicationBindings, type VerifiedActor } from './bindings.ts';
import type { ManagedOperation } from '../shared/api.ts';
import { storeMode, type StoreConfig } from '../shared/config.ts';
import { usesExplicitLocalTestTaxTable } from './us-exclusive-tax.ts';
import { managedOperations as registry, accountRead, resumeWire, inspectPaymentWire } from '../shared/operation-types.ts';

// Both lifecycle discovery and the versioned projection must distinguish an actual provider from its refusal.
export function actionBound(bindings: ApplicationBindings, name: ManagedOperation) {
  const action = bindings.actions[name];
  return name === 'application.status' || (typeof action === 'function' && !action.unboundProviderRefusal);
}

const names = ['application.status', 'storefront.catalogue', 'offer.validate', 'checkout.create',
  'checkout.continuation', 'checkout.payment', 'checkout.read', 'account.read'] as const satisfies readonly ManagedOperation[];
export type TrialAction = typeof names[number];
export function trialAction(name: string): name is TrialAction {
  return names.some(operation => operation === name);
}

export const trialGuide = 'https://github.com/openlup/openlup/blob/main/examples/neutral-store/docs/ownership.md#local-storefront-http-trial';
export const inputFix = {
  'application.status': 'Send an empty JSON object {}.',
  'account.read': 'Send an empty JSON object {} for the signed-in buyer.',
  'storefront.catalogue': 'Send a JSON object {} for the default catalogue.',
  'offer.validate': 'Send the v1 quote input with checkoutScope set to true.',
  'checkout.create': 'Check the v1 create input against the accepted review. Keep the original command and scope after an uncertain result.',
  'checkout.read': 'Check the order reference and buyer authorization against the v1 read input.',
  'checkout.continuation': 'Use resume with the original checkoutScope and command key, and locale en.',
  'checkout.payment': 'Use inspect with orderRef and no simulation fields.',
} satisfies Record<TrialAction, string>;

// An extracted store can narrow its configured locale to Polish alone.
const trialLocale = (locale: PlatformLocale) => locale === 'en';

// The marker is supplied only by the explicitly selected disposable native composition.
export function trialAvailable(bindings: ApplicationBindings, config: StoreConfig) {
  const providers = config.briefProviders;
  return bindings.localStorefrontTrial === config && storeMode(config).mode === 'test_store'
    && config.publicOrigin === undefined && usesExplicitLocalTestTaxTable(config)
    && config.market.country === 'US' && config.market.currency === 'USD' && trialLocale(config.market.defaultLocale)
    && config.offer.commercialProfile === 'one_time_with_subscriptions'
    && providers?.payments === 'simulator' && providers.tax === 'local-test-table'
    && providers.email === 'capture' && providers.shipping === 'manual'
    && bindings.sandboxPayments === true && bindings.offlineMixedQuotes === true;
}

const fact = z.union([z.boolean(), z.literal('unknown')]);
const facts = z.strictObject({ supported: fact, bound: fact, authorized: fact, verified: fact });
export const trialStatus = z.strictObject({
  contractVersion: z.literal('openlup.storefront/v1'), dataMode: z.literal('database'), mode: z.literal('sandbox'),
  configuration: z.string().min(1), country: z.literal('US'), currency: z.literal('USD'), locale: z.literal('en'),
  termsRevision: z.string().min(1), operations: z.record(z.enum(names), facts),
});

export function discovery(config: StoreConfig, bindings: ApplicationBindings,
  actor: VerifiedActor, catalogueActor: VerifiedActor) {
  // A resource-specific decision needs the actual purchase. Dispatch always rechecks admission.
  const authorized = (name: TrialAction) => {
    if (name === 'application.status') return true;
    if (name === 'storefront.catalogue') return !actionAdmission(registry[name].admission, catalogueActor);
    if (name === 'account.read') return !actionAdmission(registry[name].admission, actor);
    return 'unknown';
  };
  return {
    contractVersion: 'openlup.storefront/v1', mode: 'sandbox', dataMode: 'database', configuration: config.id,
    country: config.market.country, currency: config.market.currency, locale: config.market.defaultLocale,
    termsRevision: config.legal.revision,
    // No lifecycle proof identifies this protocol yet. A legacy result cannot verify it.
    operations: Object.fromEntries(names.map(name => [name, {
      supported: true, bound: actionBound(bindings, name),
      authorized: authorized(name), verified: 'unknown',
    }])),
  };
}

const resume = registry['checkout.continuation'].input.options[0]
  .required({ checkoutScope: true }).extend({ locale: trialStatus.shape.locale }).strict();
export const checkoutScope = resume.shape.checkoutScope;
const empty = z.strictObject({});
export const inputs = {
  'application.status': empty, 'account.read': empty,
  'storefront.catalogue': registry['storefront.catalogue'].input,
  'offer.validate': registry['offer.validate'].input.required({ checkoutScope: true }),
  'checkout.create': registry['checkout.create'].input,
  'checkout.read': registry['checkout.read'].input,
  'checkout.continuation': resume,
  'checkout.payment': registry['checkout.payment'].input.options[0].omit({ attemptRef: true, outcome: true }),
} satisfies Record<TrialAction, z.ZodType>;

const subscription = accountRead.shape.renewal.unwrap().shape.subscriptions.element.pick({
  subscriptionId: true, status: true, nextCycleAt: true, cadenceDays: true,
});
const [ready, estimate] = registry['offer.validate'].wire.options;
const order = registry['checkout.read'].wire.options;
const omitQuote = { quote: true, quoteView: true, purchaseSelection: true } as const;
const purchase = z.object(ready.shape).omit(omitQuote).extend({ checkoutScope });
const preview = z.object(estimate.shape).omit(omitQuote);

// Project only after the registry has checked the actual serialized response, including receipt and money checks.
export const values = {
  'application.status': trialStatus,
  'account.read': z.object({ renewal: z.object({ subscriptions: z.array(subscription) }).nullable() }),
  'offer.validate': z.union([purchase, preview]),
  'storefront.catalogue': registry['storefront.catalogue'].wire,
  'checkout.create': registry['checkout.create'].wire.options[0],
  'checkout.read': z.union([order[0], order[2]]),
  'checkout.continuation': resumeWire.options[0],
  'checkout.payment': z.union([inspectPaymentWire.options[0], inspectPaymentWire.options[1]]),
} satisfies Record<TrialAction, z.ZodType>;
