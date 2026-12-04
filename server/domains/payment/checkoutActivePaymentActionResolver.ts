import {
  createCheckoutActivePaymentActionResolver as createPlatformCheckoutActivePaymentActionResolver,
} from "@openlup/platform/payments";
import type { PaymentVerifyReadPort } from "@openlup/platform/payments/contracts";
import {
  PSP_PROVIDER_KINDS,
  type PspProviderKind,
} from "../../../src/domains/payment/pspIntegrationPlan.js";
import {
  fromPlatformRecoveryAction,
  toPlatformRecoveryAction,
  type PaymentProviderRecoveryProvider,
  type ProviderRecoveryAction,
} from "./checkoutRecoveryPaymentResolver.js";

export interface ActivePaymentActionAuthority {
  orderId: string;
  clientId: string;
  paymentIntentId: string;
  paymentAttemptId: string;
  executionRail: PspProviderKind;
}

export interface CheckoutActivePaymentActionResolver {
  readActiveAction(authority: ActivePaymentActionAuthority): Promise<ProviderRecoveryAction | null>;
}

export type CheckoutActionReadProvider = Pick<
  PaymentProviderRecoveryProvider,
  "resolvePaymentReference" | "readRecoveryPayment"
>;

type PlatformCheckoutActionReadProvider = NonNullable<
  Parameters<typeof createPlatformCheckoutActivePaymentActionResolver>[0]["providers"][string]
>;

export function createCheckoutActivePaymentActionResolver(deps: {
  readPort: PaymentVerifyReadPort;
  providers: Partial<Record<string, CheckoutActionReadProvider>>;
}): CheckoutActivePaymentActionResolver {
  const providers: Partial<Record<string, PlatformCheckoutActionReadProvider>> = Object.fromEntries(
    Object.entries(deps.providers).flatMap(([rail, provider]) =>
      provider
        ? [[rail, {
            resolvePaymentReference: (input) => provider.resolvePaymentReference(input),
            readRecoveryPayment: async (input) => {
              const read = await provider.readRecoveryPayment(input);
              return {
                ...read,
                clientAction: read.clientAction ? toPlatformRecoveryAction(rail, read.clientAction) : null,
              };
            },
          } satisfies PlatformCheckoutActionReadProvider]]
        : [],
    ),
  );
  const platformResolver = createPlatformCheckoutActivePaymentActionResolver({
    readPort: deps.readPort,
    providers,
    railHandoffKinds: (rail) => (rail === PSP_PROVIDER_KINDS[0] ? ["client-confirmed"] : ["redirect"]),
  });
  return {
    async readActiveAction(authority) {
      const action = await platformResolver.readActiveAction(authority);
      return action ? fromPlatformRecoveryAction(action) : null;
    },
  };
}

export function projectCheckoutActionReadProviders(
  registry: Partial<Record<string, PaymentProviderRecoveryProvider>>,
): Partial<Record<string, CheckoutActionReadProvider>> {
  return Object.fromEntries(PSP_PROVIDER_KINDS.flatMap((rail) => {
    const adapter = registry[rail];
    return adapter
      ? [[rail, {
          resolvePaymentReference: adapter.resolvePaymentReference.bind(adapter),
          readRecoveryPayment: adapter.readRecoveryPayment.bind(adapter),
        }]]
      : [];
  }));
}
