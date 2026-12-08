import {
  createPaymentProviderRegistry,
  createPostgresProviderPaymentRail,
  type PaymentProviderExecutor,
  type PostgresProviderPaymentRail,
} from '@openlup/platform/payments';
import type {
  PaymentAdapter,
  PaymentProviderRegistry,
  PostgresPaymentTruthOptions,
} from '@openlup/platform/payments/contracts';
import { validateRecipeCspManifest } from '@openlup/platform/recipe-guardrails';
import type { OwnedPaymentElement, PaymentElementCspDirectives } from '../shared/payment-element.ts';

export type RecipeCspEnvironment = 'test' | 'live';

interface RecipeCspDirectiveSet {
  readonly 'script-src'?: readonly string[];
  readonly 'style-src'?: readonly string[];
  readonly 'frame-src'?: readonly string[];
  readonly 'child-src'?: readonly string[];
  readonly 'connect-src'?: readonly string[];
  readonly 'img-src'?: readonly string[];
}

export interface RecipeCspManifestLike {
  readonly schemaVersion: 1;
  readonly providerKind: string;
  readonly notes?: string;
  readonly environments: Readonly<Record<RecipeCspEnvironment, RecipeCspDirectiveSet>>;
}

/**
 * Validates a provider recipe's `browser/csp.json` manifest against `@openlup/platform/recipe-guardrails`
 * and projects the selected environment (`"test"` or `"live"`) into `PaymentElementCspDirectives`
 * for `ownedPaymentElement.csp`.
 *
 * Keeps `owned/host-policy.json` closed to `script-src` and `frame-src`: payment-element origins
 * flow exclusively through this typed channel into `buildContentSecurityPolicy()`.
 */
export function recipeCspToPaymentElementCsp(
  cspManifest: unknown,
  env: RecipeCspEnvironment,
): PaymentElementCspDirectives {
  if (env !== 'test' && env !== 'live') {
    throw new TypeError('owned_payment_rail_csp_env_invalid: expected "test" or "live"');
  }
  const validation = validateRecipeCspManifest(cspManifest);
  if (!validation.ok) {
    throw new TypeError(`owned_payment_rail_csp_manifest_invalid: ${validation.errors.join('; ')}`);
  }
  const manifest = cspManifest as RecipeCspManifestLike;
  const directives = manifest.environments[env];
  const result: {
    scriptSrc?: readonly string[];
    styleSrc?: readonly string[];
    frameSrc?: readonly string[];
    childSrc?: readonly string[];
    connectSrc?: readonly string[];
    imgSrc?: readonly string[];
  } = {};
  if (directives['script-src']?.length) result.scriptSrc = [...directives['script-src']];
  if (directives['style-src']?.length) result.styleSrc = [...directives['style-src']];
  if (directives['frame-src']?.length) result.frameSrc = [...directives['frame-src']];
  if (directives['child-src']?.length) result.childSrc = [...directives['child-src']];
  if (directives['connect-src']?.length) result.connectSrc = [...directives['connect-src']];
  if (directives['img-src']?.length) result.imgSrc = [...directives['img-src']];
  return result;
}

/**
 * Application-owned payment provider adapters to mount in native composition
 * (for example `[createAdyenAdapter(...)]`). Empty keeps zero-credential sandbox mode.
 */
export const ownedPaymentAdapters: readonly PaymentAdapter[] = [];

/**
 * Declare the store's browser module and its provider origins together.
 * Serve the module as a public asset exporting a typed `paymentElement` binding.
 * Omit this declaration for a store that uses only sandbox payments.
 */
export const ownedPaymentElement: OwnedPaymentElement | undefined = undefined;

type RailInput = Parameters<typeof createPostgresProviderPaymentRail>[0];

export interface OwnedPaymentRailComposition {
  readonly mode: 'sandbox' | 'provider';
  readonly registry: PaymentProviderRegistry | null;
  readonly rails: ReadonlyMap<string, PostgresProviderPaymentRail>;
}

export interface OwnedPaymentRailOptions {
  /** Optional provider adapters mounted by the adopter (e.g. a recipe adapter). Empty uses sandbox mode. */
  readonly adapters?: readonly PaymentAdapter[];
  /** Required when `adapters` is non-empty: PostgreSQL query executor backing the provider rails. */
  readonly executor?: PaymentProviderExecutor;
  /** Default provider rail mode when adapters are mounted. Defaults to `"test"`. */
  readonly railMode?: 'test' | 'live';
  /** Payment truth options required when `adapters` is non-empty. */
  readonly truth?: PostgresPaymentTruthOptions;
  /** Resolves the customer owner for webhook payment-method events when `adapters` is non-empty. */
  readonly resolveMethodOwner?: RailInput['resolveMethodOwner'];
  /** Resolves the customer owner for saved payment-method events when `adapters` is non-empty. */
  readonly resolveSavedMethodOwner?: RailInput['resolveSavedMethodOwner'];
  /** Optional host webhook control-plane composer (e.g. renewal + tax lifecycle). */
  readonly composeWebhook?: RailInput['composeWebhook'];
  /** Optional post-webhook settlement hook (e.g. initial subscription activation). */
  readonly afterProcessed?: RailInput['afterProcessed'];
}

/**
 * Application-owned payment rail composition seam.
 *
 * By default (no adapters supplied), the starter remains in zero-credential sandbox mode.
 * To mount an external payment provider recipe (for example `recipes/payments/adyen`),
 * register the adapter here with the host executor and method-owner resolvers.
 */
export function createOwnedPaymentRail(options: OwnedPaymentRailOptions = {}): OwnedPaymentRailComposition {
  const adapters = options.adapters ?? [];
  if (adapters.length === 0) {
    return { mode: 'sandbox', registry: null, rails: new Map() };
  }
  if (!options.executor || !options.truth || !options.resolveMethodOwner || !options.resolveSavedMethodOwner) {
    throw new TypeError('owned_payment_rail_host_ports_required');
  }
  const registry = createPaymentProviderRegistry(adapters);
  const rails = new Map<string, PostgresProviderPaymentRail>();
  for (const adapter of adapters) {
    rails.set(
      adapter.capabilities.providerKind,
      createPostgresProviderPaymentRail({
        executor: options.executor,
        adapter,
        mode: options.railMode ?? 'test',
        truth: options.truth,
        resolveMethodOwner: options.resolveMethodOwner,
        resolveSavedMethodOwner: options.resolveSavedMethodOwner,
        ...(options.composeWebhook ? { composeWebhook: options.composeWebhook } : {}),
        ...(options.afterProcessed ? { afterProcessed: options.afterProcessed } : {}),
      }),
    );
  }
  return { mode: 'provider', registry, rails };
}
