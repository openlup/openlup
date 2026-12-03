import {
  brandTransientSecret,
  createCheckoutRecoveryPaymentResolver as createPlatformCheckoutRecoveryPaymentResolver,
} from "@openlup/platform/payments";
import type {
  PaymentRecoveryAction,
  PaymentVerifyReadPort,
} from "@openlup/platform/payments/contracts";
import type {
  ClaimedPaymentAttempt,
  PaymentProviderReconciliationPort,
  PaymentProviderReconciliationProvider,
  ProviderReadPurpose,
  ProviderReconciliationStatus,
} from "./paymentProviderReconciliationContracts.js";

export type CheckoutRecoveryPaymentResolution =
  | { kind: "paid" }
  | { kind: "retry_new" }
  | { kind: "resume_existing"; clientAction: ProviderRecoveryAction }
  | { kind: "awaiting_provider" }
  | { kind: "manual_review" };

export interface ProviderPaymentReferenceInput {
  providerAttemptId: string | null;
  providerSessionId: string | null;
  intentProviderPaymentId: string | null;
}

export type ProviderRecoveryAction =
  | { kind: "redirect"; url: string }
  | { kind: "provider_embedded"; provider: "stripe"; clientSecret: string };

type EmbeddedProviderKind = Extract<ProviderRecoveryAction, { kind: "provider_embedded" }>["provider"];

export interface ProviderRecoveryRead {
  status: ProviderReconciliationStatus;
  identityMatches: boolean;
  configuredMoneyMatches: boolean;
  manualReviewRequired: boolean;
  clientAction: ProviderRecoveryAction | null;
}

/**
 * Recovery is an explicit capability, not an optional method on generic
 * reconciliation providers. One read returns both PSP truth and any transient
 * buyer action, so a redeem never calls the provider twice.
 */
export interface PaymentProviderRecoveryProvider extends PaymentProviderReconciliationProvider {
  resolvePaymentReference(input: ProviderPaymentReferenceInput): string | null;
  readRecoveryPayment(input: {
    providerPaymentId: string;
    attempt: ClaimedPaymentAttempt;
    purpose?: ProviderReadPurpose;
  }): Promise<ProviderRecoveryRead>;
}

export interface CheckoutRecoveryPaymentResolver {
  resolve(input: {
    orderId: string;
    paymentIntentId: string | null;
    intentStatus?: string | null;
  }): Promise<CheckoutRecoveryPaymentResolution>;
}

type PlatformRecoveryProvider = NonNullable<
  Parameters<typeof createPlatformCheckoutRecoveryPaymentResolver>[0]["providers"][string]
>;

export function toPlatformRecoveryAction(
  provider: string,
  action: ProviderRecoveryAction,
): PaymentRecoveryAction {
  return action.kind === "provider_embedded"
    ? { kind: "client-confirmed", provider: action.provider, payload: brandTransientSecret(action.clientSecret) }
    : { kind: "redirect", provider, url: action.url };
}

export function fromPlatformRecoveryAction(action: PaymentRecoveryAction): ProviderRecoveryAction {
  return action.kind === "client-confirmed"
    ? { kind: "provider_embedded", provider: action.provider as EmbeddedProviderKind, clientSecret: action.payload }
    : { kind: "redirect", url: action.url };
}

export function createCheckoutRecoveryPaymentResolver(deps: {
  readPort: PaymentVerifyReadPort;
  applyPort: Pick<PaymentProviderReconciliationPort, "applyTerminalResult">
    & Partial<Pick<PaymentProviderReconciliationPort, "readCaptureReview">>;
  providers: Partial<Record<string, PaymentProviderRecoveryProvider>>;
  now?: () => Date;
}): CheckoutRecoveryPaymentResolver {
  const providers: Partial<Record<string, PlatformRecoveryProvider>> = Object.fromEntries(
    Object.entries(deps.providers).flatMap(([rail, provider]) =>
      provider
        ? [[rail, {
            ...provider,
            readPayment: (input) => provider.readPayment(input),
            resolvePaymentReference: (input) => provider.resolvePaymentReference(input),
            readRecoveryPayment: async (input) => {
              const read = await provider.readRecoveryPayment(input);
              return {
                ...read,
                clientAction: read.clientAction ? toPlatformRecoveryAction(rail, read.clientAction) : null,
              };
            },
          } satisfies PlatformRecoveryProvider]]
        : [],
    ),
  );
  const platformResolver = createPlatformCheckoutRecoveryPaymentResolver({
    readPort: deps.readPort,
    applyPort: {
      applyTerminalResult: (input) => deps.applyPort.applyTerminalResult(input),
      readCaptureReview: (input) =>
        deps.applyPort.readCaptureReview ? deps.applyPort.readCaptureReview(input) : Promise.resolve(false),
    },
    providers,
    now: deps.now,
  });
  return {
    async resolve(input) {
      const resolution = await platformResolver.resolve(input);
      return resolution.kind === "resume_existing"
        ? { kind: "resume_existing", clientAction: fromPlatformRecoveryAction(resolution.clientAction) }
        : resolution;
    },
  };
}
