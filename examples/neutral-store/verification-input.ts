import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { env } from 'node:process';
import { pathToFileURL } from 'node:url';
import type { ReadinessInput, StorefrontReadinessObservation } from '@openlup/core/readiness';
import { parseStorefrontVerdict, type CheckoutGoal, type StoreBrief, type StorefrontVerdict } from '@openlup/platform/lifecycle';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import type { TaxCalculationPortV1 } from '@openlup/platform/tax';
import { storefrontScenarios } from '@openlup/platform/storefront/testing';
import { z } from 'zod';
import { applicationRoot, managedRoot } from './client-unit.mjs';
import { pendingBindings, type ApplicationBindings } from './host/bindings.ts';
import { createStoreEmailDelivery, testEmailTransport, type OwnedTestEmail } from './host/email-delivery.ts';
import { resolveProviderBindingStatus } from './host/native-composition.ts';
import { composeStoreOperations, loadStoreMount, storeMountPath } from './host/store-operations.ts';
import { configurations as ownedConfigurations, defaultConfigurationId } from './owned/store.config.ts';
import { actionPath } from './shared/action-path.ts';
import { storeMode, type StoreConfig } from './shared/config.ts';
import { installationFinding, storeGuidance, unboundProviderRefusal, unusedSeamGuidance } from './shared/refusals.ts';
import { checkoutSubscriptionOfferVersion, validateCart, validateCheckoutCart } from './shared/offer.ts';
import { requestedProviders, starterSellingConditions } from './shared/selling-conditions.ts';
import { soldModes } from './shared/subscription-offer.ts';

// Direct `openlup verify --app ./verification-input.ts` also loads this module.
// The kit chooses its import guard and shipped proof at module evaluation.
async function localProofKit() {
  const target = env.OPENLUP_STOREFRONT_TARGET_URL;
  if (!target) return import('./browser/storefront-proof-kit.ts');
  delete env.OPENLUP_STOREFRONT_TARGET_URL;
  try {
    return await import('./browser/storefront-proof-kit.ts');
  } finally {
    env.OPENLUP_STOREFRONT_TARGET_URL = target;
  }
}

const {
  checkRequiredStoreOperations, declaredProofConfigs, expectedStorefrontResult, fixtureOutcomes, fixtureRecheck,
  judgeStorefrontVerdict, observeStorefrontBuild, positiveStorefrontVerdict, proofPath, readStorefrontProof, readStorefrontRunContexts,
  postgresProofOutcomes, proofOwnsCheckout, storefrontConfigDigest, storefrontProofWidths, storeScenario, summaryClientDigest, verdictDirectory,
} = await localProofKit();

const appRoot = applicationRoot;
const bindingFile = 'host/native-composition.ts';
const declaredOperations = {
  'offer.validate': 'host/purchase-composition.ts',
  'checkout.create': 'host/purchase-composition.ts',
  'checkout.read': 'host/purchase-composition.ts',
  'checkout.continuation': 'host/purchase-composition.ts',
  'checkout.payment': 'host/checkout-recovery.ts',
  'checkout.recovery': 'host/checkout-recovery.ts',
};

type RetainedVerdict = {
  filename: string;
  verdict: StorefrontVerdict;
  slot: Pick<StorefrontVerdict, 'scenario' | 'tier' | 'profile' | 'channel' | 'width' | 'runId'>;
  origin: string | undefined;
  configDigest: string | undefined;
  contextRefusal: string | undefined;
  runFailure: string | undefined;
};

async function readVerdicts(root: string) {
  const directory = join(root, verdictDirectory);
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const filenames = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort();
  const contexts = await readStorefrontRunContexts(root, filenames);
  const newest = new Map<string, RetainedVerdict>();
  for (const filename of filenames) {
    if (filename.startsWith('run-') || filename.startsWith('judged-') || filename.startsWith('failed-')) continue;
    const text = await readFile(join(directory, filename), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const parsed = parseStorefrontVerdict(text);
    if (!parsed.ok) continue;
    const { verdict } = parsed;
    const context = contexts.get(filename);
    const contextRefusal = context ? context.cause : 'No readable manifest record names this verdict.';
    const runFailure = context?.runFailure;
    const slots = context?.runs.length ? context.runs.map(run => ({
      slot: { scenario: run.scenario, tier: run.tier, profile: run.configuration, channel: 'browser_ui' as const, width: run.width, runId: run.runId },
      origin: typeof run.origin === 'string' ? run.origin : undefined,
      configDigest: typeof run.configDigest === 'string' ? run.configDigest : undefined,
    })) : [{ slot: verdict, origin: undefined, configDigest: undefined }];
    for (const { slot, origin, configDigest } of slots) {
      const key = JSON.stringify([slot.scenario, slot.tier, slot.profile, slot.channel, slot.width ?? null]);
      const previous = newest.get(key);
      if (!previous || verdict.completedAt > previous.verdict.completedAt ||
        (verdict.completedAt === previous.verdict.completedAt && slot.runId > previous.slot.runId)) {
        newest.set(key, { filename, verdict, slot, origin, configDigest, contextRefusal, runFailure });
      }
    }
  }
  return newest;
}

function verdictRefusal(retained: RetainedVerdict, proof: Awaited<ReturnType<typeof readStorefrontProof>>,
  identity: Awaited<ReturnType<typeof observeStorefrontBuild>>,
  expectedBinding: { configDigest: string; origin: string | null; requireOrigin: boolean }) {
  const { verdict, slot, contextRefusal, filename } = retained;
  const { runId, scenario, tier, width, profile } = slot;
  const fixture = tier === 'fixture_preview';
  const proofTier = fixture ? 'fixture_preview' : 'postgres_sandbox';
  const widths = storefrontProofWidths(proofTier, proof.proofFile.widths);
  const target = storefrontScenarios.find(item => item.id === scenario);
  const command = fixture && target && width !== undefined && widths.includes(width)
    ? fixtureRecheck(scenario, width)
    : `npm run proof:${fixture ? 'fixture' : 'postgres'}${target ? ` -- --scenario ${scenario}` : ''}`;
  const recheck = `Run ${command}, then run ./lifecycle verify.`;
  const place = `${scenario} at ${tier} for ${profile}${width === undefined ? ' without a width' : ` at ${width}px`}`;
  if (!target || !proof.proofFile.configurations.includes(profile) || width === undefined || !widths.includes(width)) {
    return {
      file: proofPath, observed: `${place} is outside the declared starter proof.`,
      cause: `The starter admits catalogue scenarios for the declared profiles at these widths: ${widths.join(', ')}px.`,
      fix: 'Use a catalogue scenario, a declared profile and a declared width, or update the proof file to include the intended profile and width.',
      recheck,
    };
  }
  if (contextRefusal) {
    return {
      observed: `${filename} has no unique complete run context.`,
      cause: contextRefusal,
      fix: 'Run the matching starter proof on the current build to record fresh run context.',
      recheck,
    };
  }
  if (retained.configDigest !== undefined && retained.configDigest !== expectedBinding.configDigest)
    return { observed: `${place} was recorded for a different store configuration (${retained.configDigest}).`, cause: 'Each retained verdict must match the current store configuration digest.', fix: 'Rerun the starter proof for this slot against the current configuration.', recheck };
  if (retained.origin !== undefined ? retained.origin !== expectedBinding.origin : expectedBinding.requireOrigin)
    return { observed: `${place} was recorded ${retained.origin ? `for origin ${retained.origin}` : 'without an origin'}${expectedBinding.origin ? `, not ${expectedBinding.origin}` : ''}.`, cause: 'Each retained verdict must match the current store origin.', fix: 'Rerun the starter proof for this slot against the current store origin.', recheck };
  const expected = expectedStorefrontResult(target, fixture ? fixtureOutcomes : postgresProofOutcomes(
    !!verdict.purchaseEvidence || verdict.harness.declaredOutcomes.includes('activation_pending')));
  const judged = judgeStorefrontVerdict(expected, verdict, {
    runId, scenario, width, proof: { ...proof, configuration: profile }, identity,
    tier: proofTier,
  });
  if (judged.ok) {
    if (retained.runFailure) {
      return {
        observed: `${place} passed during a failed starter proof run.`,
        cause: retained.runFailure,
        fix: 'Inspect the Playwright failure and rerun the starter proof until it exits 0.',
        recheck,
      };
    }
    return undefined;
  }
  return {
    observed: `${place}: ${judged.detail}`,
    cause: `The starter proof judge rejected the verdict (${judged.reason}).${judged.refusal ? ` ${judged.refusal.cause}` : ''}`,
    fix: judged.reason === 'clients_mismatch'
      ? `Correct the route’s serving build and rerun the proof on the current client.${judged.refusal ? ` ${judged.refusal.fix}` : ''}`
      : judged.refusal?.fix ?? 'Run the starter proof for this slot on the current build and check its verdict diagnostics.',
    recheck,
  };
}

const paymentRailPath = 'owned/payment-rail.ts', verifyRecheck = './lifecycle verify --json', briefRecheck = 'Run ./lifecycle up --brief <file>, then ./lifecycle readiness --json.';
type ProviderRow = NonNullable<StorefrontReadinessObservation['providers']>[number];
export interface VerificationInputOptions { readonly configurations?: Readonly<Record<string, StoreConfig>>; readonly configuration?: string; readonly target?: string; readonly origin?: string; readonly env?: Readonly<Record<string, string | undefined>>; readonly backgroundStatus?: unknown; readonly statusOrigin?: string; readonly stockAvailability?: Readonly<Record<string, number>>; readonly proofObserved?: NonNullable<StorefrontReadinessObservation['readinessMeta']>['proofObserved'] }
interface OwnedProviderFile extends OwnedTestEmail { ownedPaymentAdapters?: readonly PaymentAdapter[]; createOwnedEmailTransport?(): { mode: string }; createOwnedFulfillmentRegistry?(): { mode: string }; taxQuoteAdapter?: TaxCalculationPortV1; createOwnedTaxQuoteAdapter?(): { adapter: TaxCalculationPortV1 | null } }

const inertReceipts = {
  async readReceipt() { return null; },
  async recordAccepted(): Promise<never> { throw new Error('read_only'); },
  async recordFailed(): Promise<never> { throw new Error('read_only'); },
};

async function readOwnedProviders(root: string) {
  let file = storeMountPath;
  const owned = async <M = OwnedProviderFile>(p: string) => { file = p; const url = pathToFileURL(join(root, p)); return existsSync(url) ? await import(url.href) as M : undefined; };
  try {
    const mount = await owned<object>(storeMountPath), slot = mount && (await loadStoreMount(async () => mount)).providerBindings;
    const pay = (slot?.paymentAdapter ?? (await owned(paymentRailPath))?.ownedPaymentAdapters?.[0]) as PaymentAdapter | undefined;
    const payments = pay ? { kind: pay.capabilities.providerKind, what: `connects ${pay.capabilities.providerKind}`, file: slot?.paymentAdapter ? storeMountPath : paymentRailPath }
      : slot?.paymentRailMode === 'live' ? { kind: null, what: 'selects live payments', file: storeMountPath } : undefined;
    const emailMod = await owned('owned/email-transport.ts');
    const emailUnused = (slot?.emailTransport !== undefined || emailMod?.createOwnedEmailTransport?.().mode === 'provider') ? (slot?.emailTransport !== undefined ? storeMountPath : 'owned/email-transport.ts') : undefined;
    const shippingUnused = (Boolean(slot?.fulfillmentAdapters?.length) || (await owned('owned/fulfillment-adapter.ts'))?.createOwnedFulfillmentRegistry?.().mode === 'provider') ? (slot?.fulfillmentAdapters?.length ? storeMountPath : file) : undefined;
    const taxMod = slot?.taxAdapter ? undefined : await owned('owned/tax-adapter.ts');
    const tax = (slot?.taxAdapter ?? (taxMod?.createOwnedTaxQuoteAdapter ? taxMod.createOwnedTaxQuoteAdapter().adapter : taxMod?.taxQuoteAdapter)) as TaxCalculationPortV1 | null | undefined;
    return { payments, taxAdapterKind: tax && typeof tax.capabilities === 'function' ? tax.capabilities().scope.adapter : null, emailMod, emailUnused, shippingUnused };
  } catch { return { unreadable: file }; }
}

async function observeProviders(root: string, config: StoreConfig, requested: Partial<StoreBrief['providers']> | undefined, runtimeEnv: Readonly<Record<string, string | undefined>>): Promise<ProviderRow[]> {
  const briefProviders = config.briefProviders ?? (requested
    ? { payments: requested.payments ?? 'simulator', email: requested.email ?? 'capture', tax: requested.tax ?? 'none', shipping: requested.shipping ?? 'manual' } : undefined);
  if (!briefProviders) return [];
  const owned = await readOwnedProviders(root);
  const createTransport = runtimeEnv.OPENLUP_EMAIL_MODE === 'test' && !owned.unreadable ? await testEmailTransport(owned.emailMod, runtimeEnv) : undefined;
  const emailDelivery = createStoreEmailDelivery({ env: runtimeEnv, receipts: inertReceipts, ...(createTransport ? { createTransport } : {}) });
  const resolved = resolveProviderBindingStatus({ ...config, briefProviders }, {
    paymentKind: owned.unreadable ? null : (owned.payments?.kind ?? null), taxAdapterKind: owned.unreadable ? null : (owned.taxAdapterKind ?? null),
    emailMode: emailDelivery.mode, fulfillmentKind: null,
  });
  return (['payments', 'tax', 'email', 'shipping'] as const).map((kind): ProviderRow => {
    const s = resolved[kind], make = (effective: string, file: string, bound: boolean, passed: boolean | null, observed: string, cause: string, fix: string, code?: string, recheck = verifyRecheck): ProviderRow =>
      ({ kind, requested: s.requested, effective, file, bound, passed, ...(code ? { code } : {}), observed, cause, fix, recheck });
    if (owned.unreadable !== undefined) return s.localDefault && kind !== 'payments' ? make(s.requested, 'brief.json', true, true, `${kind} uses ${s.requested}.`, '', '')
      : make('unknown', owned.unreadable, false, null, `The store asks for ${s.requested} for ${kind}, but ${owned.unreadable} could not be read.`, `${owned.unreadable} does not load, or the starter refuses what it exports.`, `Correct the exports of ${owned.unreadable} and run npm run typecheck.`);
    if (kind === 'payments' && owned.payments && !storeMode(config).legacy)
      return make('none', owned.payments.file, false, false, `The store asks for ${s.requested} payments and ${owned.payments.what}. It does not start like this.`, storeGuidance.payment_test_key_required.cause, storeGuidance.payment_test_key_required.fix, 'payment_test_key_required');
    if ((kind === 'email' && owned.emailUnused) || (kind === 'shipping' && owned.shippingUnused)) {
      const code = kind === 'email' ? 'starter_email_provider_unused' : 'starter_fulfillment_provider_unused';
      return make('none', (kind === 'email' ? owned.emailUnused : owned.shippingUnused)!, false, false, `The store asks for ${s.requested} for ${kind} and connects an unused provider seam.`, unusedSeamGuidance[code].cause, unusedSeamGuidance[code].fix, code);
    }
    if (s.bound) return make(s.boundKind ?? s.requested, 'brief.json', true, true, `${kind} uses ${s.boundKind ?? s.requested}.`, '', '');
    if (kind === 'payments' || kind === 'tax') { const r = unboundProviderRefusal(kind, s.requested); return make('unbound', 'brief.json', false, false, r.observed, r.cause, r.fix, r.code, briefRecheck); }
    const fallback = kind === 'email' ? emailDelivery.mode : 'manual';
    const fix = kind === 'email' && emailDelivery.issue ? `${emailDelivery.issue.fix} Or set providers.email to "capture" for local use.` : `Set providers.${kind} to ${JSON.stringify(kind === 'email' ? 'capture' : 'manual')} for local use, or wire a ${s.requested} adapter.`;
    return make(fallback, 'brief.json', false, false, `The store asks for ${s.requested} for ${kind}, but no matching adapter is bound (uses ${fallback}).`, `A provider name in the store brief does not bind a ${kind} adapter.`, fix, undefined, briefRecheck);
  });
}

const bgStatusSchema = z.object({
  configuration: z.string(), project: z.string(), worker: z.boolean().optional(),
  hold: z.object({ observed: z.string(), fix: z.string() }).optional(),
  stockAvailability: z.record(z.string(), z.number().int().min(0)).optional(),
  boundOperations: z.array(z.string()).optional(),
});
type BackgroundStatus = z.infer<typeof bgStatusSchema>;

async function fetchStatusOrigin(origin: string, expectedProject: string | undefined): Promise<BackgroundStatus | undefined> {
  try {
    const target = origin.replace(/\/+$/u, '');
    const res = await fetch(target + actionPath('application.status'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
      headers: { origin: target, 'content-type': 'application/json', 'x-starter-request': '1', 'Idempotency-Key': randomUUID() }, body: '{}',
    });
    if (!res.ok) return undefined;
    const body = await res.json() as { ok?: boolean; replayed?: boolean; value?: { dataMode?: unknown; configuration?: string; worker?: boolean; background?: unknown; bindings?: Array<{ operation?: unknown; bound?: unknown }> } };
    if (body?.ok !== true || body?.replayed === true || !body.value) return undefined;
    const dataMode = body.value.dataMode;
    if (dataMode === 'fixture' || (dataMode !== undefined && dataMode !== 'database' && dataMode !== 'preview')) return undefined;
    const realHost = dataMode === 'database' || dataMode === 'preview';
    const boundOperations = realHost && Array.isArray(body.value.bindings)
      ? [...new Set(body.value.bindings.filter(b => b?.bound === true && typeof b.operation === 'string').map(b => b.operation as string))]
      : undefined;
    const raw = body.value.background ?? (typeof body.value.configuration === 'string'
      ? { configuration: body.value.configuration, project: expectedProject ?? 'running', ...(typeof body.value.worker === 'boolean' ? { worker: body.value.worker } : {}) }
      : null);
    const parsed = bgStatusSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    return { ...parsed.data, ...(parsed.data.boundOperations === undefined && boundOperations !== undefined ? { boundOperations } : {}) };
  } catch { return undefined; }
}

async function readWorkerStatus(root: string, activeConfigs: readonly StoreConfig[], options: VerificationInputOptions | undefined, runtimeEnv: Readonly<Record<string, string | undefined>>): Promise<BackgroundStatus | undefined> {
  const recorded = await readFile(join(root, '.context/compose-project'), 'utf8').then(t => (/^[a-z0-9][a-z0-9_-]*\n$/u.test(t) ? t.trim() : undefined), () => undefined);
  const expectedProject = recorded ?? (runtimeEnv.COMPOSE_PROJECT_NAME?.trim() || undefined);
  const matchesStore = (data: BackgroundStatus) => (!expectedProject || data.project === expectedProject) && (!activeConfigs.length || activeConfigs.some(c => c.id === data.configuration));
  const origin = options?.statusOrigin ?? runtimeEnv.OPENLUP_STARTER_STATUS_URL;
  let raw: unknown = options?.backgroundStatus;
  if (raw === undefined) { try { raw = JSON.parse(runtimeEnv.OPENLUP_STARTER_BACKGROUND_STATUS ?? 'null'); } catch { raw = null; } }
  const direct = bgStatusSchema.safeParse(raw);
  if (direct.success) {
    if (!matchesStore(direct.data)) return undefined;
    if (direct.data.boundOperations !== undefined || !origin) return direct.data;
    const live = await fetchStatusOrigin(origin, expectedProject ?? direct.data.project);
    return live && matchesStore(live) && live.project === direct.data.project && live.configuration === direct.data.configuration && live.boundOperations !== undefined
      ? { ...direct.data, boundOperations: live.boundOperations } : direct.data;
  }
  if (!origin) return undefined;
  const live = await fetchStatusOrigin(origin, expectedProject);
  return live && matchesStore(live) ? live : undefined;
}

function observeRecurringWork(root: string, activeConfigs: readonly StoreConfig[], status: BackgroundStatus | undefined): ProviderRow[] {
  const file = ['owned/renewal.config.ts', 'owned/store.config.ts'].find(n => existsSync(join(root, n))) ?? 'owned/store.config.ts';
  const subConfigs = activeConfigs.filter(c => soldModes(c).includes('subscription')), off = subConfigs.filter(c => !c.renewal.enabled).map(({ id }) => id);
  const w = { kind: 'worker', schedule: true, requested: 'running', file: 'compose.yaml', recheck: verifyRecheck };
  return [
    ...(subConfigs.length ? [off.length
      ? { kind: 'renewals', schedule: true, requested: 'on', effective: 'off', file, bound: false, passed: false, recheck: verifyRecheck, observed: `Renewals are off for ${off.join(', ')}, which ${off.length === 1 ? 'sells' : 'sell'} subscriptions. No subscription is charged again.`, cause: 'Renewals stay off until the owner turns them on, because a renewal charges a customer who is not present.', fix: `Set enabled to true in ${file} and run ./lifecycle up.` }
      : { kind: 'renewals', schedule: true, requested: 'on', effective: 'on', file, bound: true, passed: true, observed: 'Renewals are enabled.', cause: '', fix: '', recheck: verifyRecheck }] : []),
    !status || typeof status.worker !== 'boolean' ? { ...w, effective: 'unknown', bound: false, passed: null, observed: 'It is not known whether a worker runs. The running store was not asked, or it did not answer.', cause: 'Only a reachable running store can confirm its background worker without starting one.', fix: 'Run ./lifecycle up and recheck with ./lifecycle verify --json.' }
      : status.hold ? { ...w, effective: 'held', bound: false, passed: false, observed: status.hold.observed, cause: 'Recurring jobs stay held until a person releases them.', fix: status.hold.fix }
        : status.worker ? { ...w, effective: 'running', bound: true, passed: true, observed: `Background worker is running for ${status.configuration}.`, cause: '', fix: '' }
          : { ...w, effective: 'stopped', bound: false, passed: false, observed: `No background worker is connected for the configuration ${status.configuration}.`, cause: 'The worker ended, or it could not start.', fix: `Run docker compose --project-name ${status.project} logs application, correct what it names and start the store again with ./lifecycle up.` },
  ];
}

async function observeInventory(activeConfigs: readonly StoreConfig[], bindings: ApplicationBindings, liveStock: Readonly<Record<string, number>> | undefined, hasBriefFile: boolean, isLiveStore: boolean) {
  const occupied = isLiveStore || Boolean(bindings.readAvailability) || liveStock !== undefined;
  const products = await Promise.all(activeConfigs.flatMap(c => c.offer.products.map(async p => ({
    sku: p.sku,
    qty: bindings.readAvailability
      ? (await bindings.readAvailability(c, p.sku)) ?? 0
      : occupied
        ? (liveStock && Object.hasOwn(liveStock, p.sku) ? (liveStock[p.sku] ?? 0) : 0)
        : (c.purchase.stock.quantities[p.sku] ?? 0),
  }))));
  return { sellableCount: products.filter(p => p.qty > 0).length, totalCount: products.length, emptySkus: products.filter(p => !(p.qty > 0)).map(p => p.sku), file: occupied ? 'operator panel (/admin)' : hasBriefFile ? 'owned/brief.ts' : 'owned/store.config.ts', field: occupied ? 'operator.stockCount' : hasBriefFile ? 'products[].stock' : 'purchase.stock.quantities', recheck: occupied ? './lifecycle readiness --json' : verifyRecheck };
}

/** Reports the local database-less composition by default. A host can supply its already composed bindings. */
export async function createVerificationInput(root = appRoot, bindings: ApplicationBindings = pendingBindings(),
  goal?: CheckoutGoal, options?: VerificationInputOptions): Promise<ReadinessInput> {
  const configurations = options?.configurations ?? ownedConfigurations;
  const runtimeEnv = options?.env ?? env;
  const selectedId = goal?.configuration ?? options?.configuration ?? runtimeEnv.OPENLUP_VERIFY_CONFIGURATION?.trim() ?? undefined;
  const selectedConfig = selectedId && Object.hasOwn(configurations, selectedId) ? configurations[selectedId] : undefined;
  const profile = goal ? selectedConfig : undefined;
  const candidateConfigs = selectedId ? (selectedConfig ? [selectedConfig] : []) : Object.values(configurations);
  const workerStatus = goal ? undefined : await readWorkerStatus(root, candidateConfigs, options, runtimeEnv);
  const runningConfig = !selectedId && workerStatus?.configuration && Object.hasOwn(configurations, workerStatus.configuration)
    ? configurations[workerStatus.configuration] : undefined;
  const activeConfigs = runningConfig ? [runningConfig] : candidateConfigs;
  const liveStock = options?.stockAvailability ?? workerStatus?.stockAvailability;
  const declaration: {
    proof?: Awaited<ReturnType<typeof readStorefrontProof>>;
    proofFileRefusal?: StorefrontReadinessObservation['proofFileRefusal'];
  } = await readStorefrontProof(root, undefined, undefined, '', liveStock ?? {}).then(proof => ({ proof }), (error: unknown) => {
    const refusal = installationFinding(error);
    if (!refusal || refusal.code === 'starter_storefront_proof_file_unreadable') throw error;
    if (refusal.code === 'starter_storefront_selection_unsellable') return {};
    return { proofFileRefusal: {
      file: refusal.path, observed: `${refusal.path}: ${refusal.observed}`, cause: refusal.cause, fix: refusal.fix,
      recheck: 'Correct the proof file and run ./lifecycle verify.',
    } };
  });
  const { proof } = declaration;
  const proofFileRefusal = declaration.proofFileRefusal ?? await checkRequiredStoreOperations(
    proof?.proofFile.host?.requiredOperations, async () => {
      // Use the checked application even when the verifier was imported from another store.
      const mount = await loadStoreMount(() => import(pathToFileURL(join(root, storeMountPath)).href));
      return composeStoreOperations(mount.storeOperations, bindings.actions).names;
    },
  );
  const fallbackStaticRoot = !proof?.client && !existsSync(join(root, 'dist/index.html'))
    && managedRoot !== root && existsSync(join(managedRoot, 'dist/index.html')) ? join(managedRoot, 'dist') : undefined;
  const [identity, retained, requested] = await Promise.all([
    observeStorefrontBuild(root, proof?.digest ?? null, fallbackStaticRoot, undefined, proof?.client), readVerdicts(root),
    requestedProviders(pathToFileURL(join(root, 'owned/brief.ts'))),
  ]);
  const { build } = identity;
  const primaryConfig = selectedConfig ?? runningConfig ?? configurations[proof?.configuration ?? defaultConfigurationId] ?? activeConfigs[0];
  const target = (options?.target ?? runtimeEnv.OPENLUP_VERIFY_TARGET ?? '').trim() || 'local', mode = target === 'local' ? 'local' as const : 'external' as const;
  const declaredConfigs = proof ? declaredProofConfigs(proof, configurations) : [];
  const proofConfigs = declaredConfigs.length ? declaredConfigs : activeConfigs;
  const configDigest = storefrontConfigDigest(proofConfigs, proof?.digest ?? null);
  const expectedOrigin = options?.origin ?? runtimeEnv.OPENLUP_STOREFRONT_TARGET_URL ?? primaryConfig?.publicOrigin ?? null;
  const applicableRetained = [...retained.values()].filter(r => {
    const { profile: p, scenario: s, tier: t, width: w } = r.slot;
    if (!(proof ? proof.proofFile.configurations.includes(p) : activeConfigs.some(c => c.id === p))) return false;
    const sc = storefrontScenarios.find(item => item.id === s);
    if (!sc || !storeScenario(sc, configurations[p])) return false;
    return !proof || (w !== undefined && storefrontProofWidths(t === 'fixture_preview' ? 'fixture_preview' : 'postgres_sandbox', proof.proofFile.widths).includes(w));
  }).sort((a, b) => a.verdict.completedAt.localeCompare(b.verdict.completedAt));
  const hasRecordedConfig = applicableRetained.some(r => r.configDigest !== undefined);
  const hasRecordedOrigin = applicableRetained.some(r => r.origin !== undefined);
  const compareFullConfig = options?.proofObserved !== undefined || hasRecordedConfig;
  const compareOrigin = options?.proofObserved !== undefined || options?.origin !== undefined || Boolean(runtimeEnv.OPENLUP_STOREFRONT_TARGET_URL) || hasRecordedOrigin;
  const requireOrigin = compareOrigin && expectedOrigin !== null;
  const checked = [...retained].map(([slot, row]) => {
    const refusal = proof && verdictRefusal(row, proof, identity, { configDigest, origin: expectedOrigin, requireOrigin });
    const { scenario, tier, profile, channel, width, runId } = row.slot;
    const result = (refusal || proofFileRefusal) && positiveStorefrontVerdict(row.verdict) ? 'failed' : row.verdict.result;
    return {
      slot, verdict: { ...row.verdict, scenario, tier, profile, channel, width, runId, result },
      refusal: refusal && { ...refusal, observed: `${result} — ${refusal.observed}` },
    };
  });
  const judgedVerdicts = checked.map(row => row.verdict);
  const verdictRefusals = Object.fromEntries(checked.flatMap(({ slot, refusal }) => refusal ? [[slot, refusal]] : []));
  const loadedPackages: ReadinessInput['loadedPackages'] = build.packages.map(({ name, version }) => ({
    name, version, kind: name === '@openlup/core' ? 'kernel' : 'rail', modules: [],
  }));
  const hasBriefFile = existsSync(join(root, 'owned/brief.ts')) && Boolean(primaryConfig?.briefProviders || requested);
  const isLiveStore = existsSync(join(root, '.context/compose-project'));
  const inventory = activeConfigs.length ? await observeInventory(activeConfigs, bindings, liveStock, hasBriefFile, isLiveStore) : undefined;
  const providers = [...(primaryConfig ? await observeProviders(root, primaryConfig, requested, runtimeEnv) : []), ...(goal ? [] : observeRecurringWork(root, activeConfigs, workerStatus))];
  const profileExclusions = !activeConfigs.length ? []
    : activeConfigs.every(c => !soldModes(c).includes('subscription')) ? [{ id: 'subscriptions', reason: 'Commercial profile one_time_only excludes subscriptions and scheduled renewals.' }]
    : activeConfigs.every(c => !soldModes(c).includes('one_time')) ? [{ id: 'one_time_checkout', reason: 'Commercial profile subscription_only excludes one-time checkout.' }] : [];
  const candidate = { artifact: build.clients.length ? summaryClientDigest(identity) : 'client-unbuilt', configuration: primaryConfig?.id ?? proof?.configuration ?? defaultConfigurationId, environment: mode === 'local' ? 'local' : target, database: 'unobserved', schema: 'unobserved' };
  const platformVersion = build.packages.find(pkg => pkg.name === '@openlup/platform')?.version ?? null;
  const latestRetained = applicableRetained.at(-1);
  const mismatchedConfig = applicableRetained.find(r => r.configDigest !== undefined && r.configDigest !== configDigest);
  const mismatchedOrigin = applicableRetained.find(r => r.origin !== undefined ? r.origin !== expectedOrigin : requireOrigin);
  const summaryRow = mismatchedConfig ?? mismatchedOrigin ?? latestRetained;
  const manifestProof = summaryRow && (hasRecordedConfig || hasRecordedOrigin || Boolean(mismatchedOrigin)) ? {
    buildDigest: summaryRow.verdict.build.clients.find(c => c.name === 'owned')?.digest ?? summaryRow.verdict.build.clients[0]?.digest ?? null,
    configDigest: mismatchedConfig?.configDigest ?? applicableRetained.findLast(r => r.configDigest !== undefined)?.configDigest ?? summaryRow.verdict.build.proofFile ?? null,
    origin: mismatchedOrigin ? (mismatchedOrigin.origin ?? null) : (applicableRetained.findLast(r => r.origin !== undefined)?.origin ?? null), mode,
    version: summaryRow.verdict.build.packages.find(p => p.name === '@openlup/platform')?.version ?? null,
    time: latestRetained?.verdict.completedAt ?? summaryRow.verdict.completedAt, scope: `${summaryRow.slot.tier}:${summaryRow.slot.profile}`,
  } : undefined;
  const proofObserved = options?.proofObserved !== undefined ? options.proofObserved : manifestProof;
  const expectedOriginForProof = compareOrigin ? (expectedOrigin ?? (mismatchedOrigin ? 'local' : null)) : null;
  const inventoryComplete = !goal && ['@openlup/core', '@openlup/outbox', '@openlup/platform'].every(name => loadedPackages.some(pkg => pkg.name === name));
  const directBound = Object.keys(declaredOperations).filter(operation => typeof bindings.actions[operation as keyof typeof declaredOperations] === 'function');
  const liveBound = workerStatus?.boundOperations
    ? Object.keys(declaredOperations).filter(operation => workerStatus.boundOperations!.includes(operation))
    : [];
  const boundOperations = directBound.length > 0 ? directBound : liveBound;
  return {
    candidate, inventoryComplete, loadedPackages, contributions: [], vocabulary: [], exemptions: [],
    bindings: { ports: {}, triggers: {}, routes: {}, env: {} },
    schemaProbe: { async observe() { return { database: candidate.database, version: null, objects: [] }; } },
    storefront: {
      configurations: proof?.proofFile.configurations ?? Object.keys(configurations), declaredOperations, bindingFile,
      purchaseModes: Object.fromEntries(Object.entries(configurations).map(([id, config]) => [id, soldModes(config)])),
      boundOperations,
      ...(goal && proof ? { checkoutClient: proofOwnsCheckout(proof) ? 'owned' : 'managed' } : {}),
      ...(profile && goal ? { checkoutSelection: observeSelection(profile, goal) } : {}),
      conditions: starterSellingConditions(activeConfigs, requested?.payments ?? primaryConfig?.briefProviders?.payments), providers,
      readinessMeta: { mode, target, notForLive: true, profileExclusions,
        proofExpected: { buildDigest: build.clients.length ? summaryClientDigest(identity) : null, configDigest: compareFullConfig ? configDigest : (proof?.digest ?? null), origin: expectedOriginForProof, mode, version: platformVersion },
        ...(proofObserved !== undefined ? { proofObserved } : {}), ...(inventory ? { inventory } : {}) },
      judgedVerdicts, verdictRefusals, ...(proofFileRefusal ? { proofFileRefusal } : { build }),
      recheckByTier: { fixture_preview: 'npm run proof:fixture -- --scenario {scenario} --width {width}', ...(goal?.lines.some(line => line.mode === 'subscription') ? { postgres_sandbox: 'npm run proof:postgres -- --checkout' } : {}) },
      recheck: 'npm run proof:postgres -- --scenario {scenario}',
    } satisfies StorefrontReadinessObservation,
  };
}

/** A goal selects one local profile. No host, schema or payment is started. */
export function createCheckoutVerificationInput(goal: CheckoutGoal): Promise<ReadinessInput> {
  return createVerificationInput(appRoot, pendingBindings(), goal);
}

function observeSelection(profile: StoreConfig, goal: CheckoutGoal) {
  if (goal.schemaVersion === 2) {
    const result = validateCheckoutCart(profile, {
      schemaVersion: 2, configuration: profile.id, lines: goal.lines,
      ...(goal.cadenceDays == null && !goal.groups ? {} : { subscription: {
        offerVersion: checkoutSubscriptionOfferVersion, cadenceDays: goal.cadenceDays,
        ...(goal.groups ? { groups: goal.groups } : {}),
      } }),
    });
    if (!result.ok || !result.selection) return { schemaVersion: 2 as const, accepted: false,
      code: result.ok ? 'cart_invalid' : result.issues[0]?.code ?? 'cart_invalid' };
    const { schemaVersion, configuration, lines, subscription } = result.selection;
    return { accepted: true, schemaVersion, configuration, lines,
      ...(subscription ? { cadenceDays: subscription.cadenceDays } : {}),
      ...(subscription?.groups ? { groups: subscription.groups } : {}) };
  }
  const mode = goal.lines[0]?.mode;
  if (goal.lines.some(line => line.mode !== mode)) return { accepted: false, code: 'mixed_cart_unavailable' };
  const selection = validateCart(profile, {
    schemaVersion: 1, configuration: profile.id, mode, cadenceDays: goal.cadenceDays ?? null,
    lines: goal.lines.map(({ sku, quantity }) => ({ sku, quantity })),
  });
  if (!selection.ok) return { accepted: false, code: selection.issues[0]?.code ?? 'cart_invalid' };
  const { cart } = selection;
  return { accepted: true, configuration: cart.configuration, lines: cart.lines.map(line => ({ ...line, mode: cart.mode })),
    ...(cart.cadenceDays === null ? {} : { cadenceDays: cart.cadenceDays }) };
}
