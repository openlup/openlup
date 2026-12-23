import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { env } from 'node:process';
import { pathToFileURL } from 'node:url';
import type { ReadinessInput, StorefrontReadinessObservation } from '@openlup/core/readiness';
import { parseStorefrontVerdict, type CheckoutGoal, type StorefrontVerdict } from '@openlup/platform/lifecycle';
import { storefrontScenarios } from '@openlup/platform/storefront/testing';
import { applicationRoot } from './client-unit.mjs';
import { pendingBindings, type ApplicationBindings } from './host/bindings.ts';
import { composeStoreOperations, loadStoreMount, storeMountPath } from './host/store-operations.ts';
import { configurations, defaultConfigurationId } from './owned/store.config.ts';
import { installationFinding } from './shared/refusals.ts';
import { checkoutSubscriptionOfferVersion, validateCart, validateCheckoutCart } from './shared/offer.ts';
import { starterSellingConditions } from './shared/selling-conditions.ts';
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
  checkRequiredStoreOperations, expectedStorefrontResult, fixtureOutcomes, fixtureRecheck,
  judgeStorefrontVerdict, observeStorefrontBuild, positiveStorefrontVerdict, proofPath, readStorefrontProof, readStorefrontRunContexts,
  postgresProofOutcomes, proofOwnsCheckout, storefrontProofWidths, summaryClientDigest, verdictDirectory,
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
  contextRefusal: string | undefined;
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
    if (filename.startsWith('run-') || filename.startsWith('judged-')) continue;
    const text = await readFile(join(directory, filename), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const parsed = parseStorefrontVerdict(text);
    if (!parsed.ok) continue;
    const { verdict } = parsed;
    const context = contexts.get(filename);
    const contextRefusal = context ? context.cause : 'No readable manifest record names this verdict.';
    const slots = context?.runs.length ? context.runs.map(run => ({
      scenario: run.scenario, tier: run.tier, profile: run.configuration, channel: 'browser_ui' as const, width: run.width, runId: run.runId,
    })) : [verdict];
    for (const slot of slots) {
      const key = JSON.stringify([slot.scenario, slot.tier, slot.profile, slot.channel, slot.width ?? null]);
      const previous = newest.get(key);
      if (!previous || verdict.completedAt > previous.verdict.completedAt ||
        (verdict.completedAt === previous.verdict.completedAt && slot.runId > previous.slot.runId)) {
        newest.set(key, { filename, verdict, slot, contextRefusal });
      }
    }
  }
  return newest;
}

function verdictRefusal(retained: RetainedVerdict, proof: Awaited<ReturnType<typeof readStorefrontProof>>,
  identity: Awaited<ReturnType<typeof observeStorefrontBuild>>) {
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
  const expected = expectedStorefrontResult(target, fixture ? fixtureOutcomes : postgresProofOutcomes(
    !!verdict.purchaseEvidence || verdict.harness.declaredOutcomes.includes('activation_pending')));
  const judged = judgeStorefrontVerdict(expected, verdict, {
    runId, scenario, width, proof: { ...proof, configuration: profile }, identity,
    tier: proofTier,
  });
  if (judged.ok) return undefined;
  return {
    observed: `${place}: ${judged.detail}`,
    cause: `The starter proof judge rejected the verdict (${judged.reason}).${judged.refusal ? ` ${judged.refusal.cause}` : ''}`,
    fix: judged.reason === 'clients_mismatch'
      ? `Correct the route’s serving build and rerun the proof on the current client.${judged.refusal ? ` ${judged.refusal.fix}` : ''}`
      : judged.refusal?.fix ?? 'Run the starter proof for this slot on the current build and check its verdict diagnostics.',
    recheck,
  };
}

/** Reports the local database-less composition by default. A host can supply its already composed bindings. */
export async function createVerificationInput(root = appRoot, bindings: ApplicationBindings = pendingBindings(),
  goal?: CheckoutGoal): Promise<ReadinessInput> {
  const declaration: {
    proof?: Awaited<ReturnType<typeof readStorefrontProof>>;
    proofFileRefusal?: StorefrontReadinessObservation['proofFileRefusal'];
  } = await readStorefrontProof(root, undefined, undefined, '').then(proof => ({ proof }), (error: unknown) => {
    const refusal = installationFinding(error);
    if (!refusal || refusal.code === 'starter_storefront_proof_file_unreadable') throw error;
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
  const [identity, retained] = await Promise.all([
    observeStorefrontBuild(root, proof?.digest ?? null, undefined, undefined, proof?.client), readVerdicts(root),
  ]);
  const { build } = identity;
  const checked = [...retained].map(([slot, row]) => {
    const refusal = proof && verdictRefusal(row, proof, identity);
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
  const profile = goal && Object.hasOwn(configurations, goal.configuration) ? configurations[goal.configuration] : undefined;
  const candidate = { artifact: build.clients.length ? summaryClientDigest(identity) : 'client-unbuilt', configuration: profile?.id ?? proof?.configuration ?? defaultConfigurationId,
    environment: 'local', database: 'unobserved', schema: 'unobserved' };
  return {
    candidate, inventoryComplete: false, loadedPackages, contributions: [], vocabulary: [], exemptions: [],
    bindings: { ports: {}, triggers: {}, routes: {}, env: {} },
    schemaProbe: { async observe() { return { database: candidate.database, version: null, objects: [] }; } },
    storefront: {
      configurations: proof?.proofFile.configurations ?? Object.keys(configurations), declaredOperations, bindingFile,
      purchaseModes: Object.fromEntries(Object.entries(configurations).map(([id, config]) => [id, soldModes(config)])),
      boundOperations: Object.keys(declaredOperations).filter(operation => typeof bindings.actions[operation as keyof typeof declaredOperations] === 'function'),
      ...(goal && proof ? { checkoutClient: proofOwnsCheckout(proof) ? 'owned' : 'managed' } : {}),
      ...(profile && goal ? { checkoutSelection: observeSelection(profile, goal) } : {}),
      conditions: starterSellingConditions(goal ? (profile ? [profile] : []) : Object.values(configurations)), judgedVerdicts, verdictRefusals,
      ...(proofFileRefusal ? { proofFileRefusal } : { build }),
      recheckByTier: { fixture_preview: 'npm run proof:fixture -- --scenario {scenario} --width {width}',
        ...(goal?.lines.some(line => line.mode === 'subscription') ? { postgres_sandbox: 'npm run proof:postgres -- --checkout' } : {}) },
      recheck: 'npm run proof:postgres -- --scenario {scenario}',
    } satisfies StorefrontReadinessObservation,
  };
}

/** A goal selects one local profile. No host, schema or payment is started. */
export function createCheckoutVerificationInput(goal: CheckoutGoal): Promise<ReadinessInput> {
  return createVerificationInput(appRoot, pendingBindings(), goal);
}

function observeSelection(profile: typeof configurations[string], goal: CheckoutGoal) {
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
