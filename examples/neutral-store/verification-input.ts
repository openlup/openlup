import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReadinessInput, StorefrontReadinessObservation } from '@openlup/core/readiness';
import { parseStorefrontVerdict, type StorefrontVerdict } from '@openlup/platform/lifecycle';
import { storefrontScenarios } from '@openlup/platform/storefront/testing';
import {
  expectedStorefrontResult, fixtureOutcomes, fixtureRecheck, fixtureWidths,
  judgeStorefrontVerdict, observeStorefrontBuild, proofPath, readStorefrontProof,
  starterSandboxOutcomes, summaryClientDigest, verdictDirectory,
} from './browser/storefront-proof-kit.ts';
import { pendingBindings, type ApplicationBindings } from './host/bindings.ts';
import { configurations, defaultConfigurationId } from './owned/store.config.ts';
import { installationFinding } from './shared/refusals.ts';
import { starterSellingConditions } from './shared/selling-conditions.ts';

const appRoot = dirname(fileURLToPath(import.meta.url));
const bindingFile = 'host/native-composition.ts';
const declaredOperations = {
  'checkout.create': 'host/purchase-composition.ts',
  'checkout.read': 'host/purchase-composition.ts',
  'checkout.continuation': 'host/purchase-composition.ts',
  'checkout.payment': 'host/checkout-recovery.ts',
  'checkout.recovery': 'host/checkout-recovery.ts',
};

async function readVerdicts(root: string): Promise<Map<string, StorefrontVerdict>> {
  const directory = join(root, verdictDirectory);
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const newest = new Map<string, StorefrontVerdict>();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const text = await readFile(join(directory, entry.name), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const parsed = parseStorefrontVerdict(text);
    if (!parsed.ok) continue;
    const { verdict } = parsed;
    const key = JSON.stringify([verdict.scenario, verdict.tier, verdict.profile, verdict.channel, verdict.width ?? null]);
    const previous = newest.get(key);
    if (!previous || verdict.completedAt > previous.completedAt ||
      (verdict.completedAt === previous.completedAt && verdict.runId > previous.runId)) newest.set(key, verdict);
  }
  return newest;
}

function verdictRefusal(verdict: StorefrontVerdict, proof: Awaited<ReturnType<typeof readStorefrontProof>>,
  identity: Awaited<ReturnType<typeof observeStorefrontBuild>>) {
  const { runId, scenario, tier, width, profile } = verdict;
  if (tier !== 'fixture_preview' && tier !== 'postgres_sandbox') return undefined;
  const fixture = tier === 'fixture_preview';
  const widths = fixture ? fixtureWidths(proof.proofFile.widths) : proof.proofFile.widths;
  const target = storefrontScenarios.find(item => item.id === scenario);
  const command = fixture && width !== undefined
    ? fixtureRecheck(scenario, width)
    : `npm run proof:${fixture ? 'fixture' : 'postgres'} -- --scenario ${scenario}`;
  const recheck = `Run ${command}, then run ./lifecycle verify.`;
  const slot = `${scenario} at ${tier} for ${profile} at ${String(width)}px`;
  if (!target || !proof.proofFile.configurations.includes(profile) || width === undefined || !widths.includes(width)) {
    return {
      file: proofPath, observed: `${slot} is outside the declared starter proof.`,
      cause: `The starter admits catalogue scenarios for the declared profiles at these widths: ${widths.join(', ')}px.`,
      fix: 'Select a catalogue scenario and declare the intended profile and width in the proof file.',
      recheck,
    };
  }
  const expected = expectedStorefrontResult(target, fixture ? fixtureOutcomes : Object.keys(starterSandboxOutcomes));
  const judged = judgeStorefrontVerdict(expected, verdict, {
    runId, scenario, width, proof: { ...proof, configuration: profile }, identity,
    tier: fixture ? 'fixture_preview' : 'postgres_sandbox',
  });
  if (judged.ok) return undefined;
  return {
    observed: `${slot}: ${judged.detail}`,
    cause: `The starter proof judge rejected the verdict (${judged.reason}).${judged.refusal ? ` ${judged.refusal.cause}` : ''}`,
    fix: judged.reason === 'clients_mismatch'
      ? `Correct the route’s serving build and rerun the proof on the current client.${judged.refusal ? ` ${judged.refusal.fix}` : ''}`
      : judged.refusal?.fix ?? 'Run the starter proof for this slot on the current build and check its verdict diagnostics.',
    recheck,
  };
}

/** Reports the local database-less composition by default. A host can supply its already composed bindings. */
export async function createVerificationInput(root = appRoot, bindings: ApplicationBindings = pendingBindings()): Promise<ReadinessInput> {
  const declaration: {
    proof?: Awaited<ReturnType<typeof readStorefrontProof>>;
    proofFileRefusal?: StorefrontReadinessObservation['proofFileRefusal'];
  } = await readStorefrontProof(root).then(proof => ({ proof }), (error: unknown) => {
    const refusal = installationFinding(error);
    if (!refusal || refusal.code === 'starter_storefront_proof_file_unreadable') throw error;
    return { proofFileRefusal: {
      file: refusal.path, observed: `${refusal.path}: ${refusal.observed}`, cause: refusal.cause, fix: refusal.fix,
      recheck: 'Correct the proof file and run ./lifecycle verify.',
    } };
  });
  const { proof, proofFileRefusal } = declaration;
  const [identity, retained] = await Promise.all([
    observeStorefrontBuild(root, proof?.digest ?? null, undefined, undefined, proof?.client), readVerdicts(root),
  ]);
  const { build } = identity;
  const checked = [...retained].map(([slot, verdict]) => {
    const refusal = proof && verdictRefusal(verdict, proof, identity);
    return { slot, verdict: refusal ? { ...verdict, result: 'failed' } : verdict,
      refusal: refusal && { ...refusal, observed: `failed — ${refusal.observed}` } };
  });
  const verdicts = checked.map(row => row.verdict);
  const verdictRefusals = Object.fromEntries(checked.flatMap(({ slot, refusal }) => refusal ? [[slot, refusal]] : []));
  const loadedPackages: ReadinessInput['loadedPackages'] = build.packages.map(({ name, version }) => ({
    name, version, kind: name === '@openlup/core' ? 'kernel' : 'rail', modules: [],
  }));
  const candidate = { artifact: build.clients.length ? summaryClientDigest(identity) : 'client-unbuilt', configuration: proof?.configuration ?? defaultConfigurationId,
    environment: 'local', database: 'unobserved', schema: 'unobserved' };
  return {
    candidate, inventoryComplete: false, loadedPackages, contributions: [], vocabulary: [], exemptions: [],
    bindings: { ports: {}, triggers: {}, routes: {}, env: {} },
    schemaProbe: { async observe() { return { database: candidate.database, version: null, objects: [] }; } },
    storefront: {
      configurations: proof?.proofFile.configurations ?? Object.keys(configurations), declaredOperations, bindingFile,
      boundOperations: Object.keys(declaredOperations).filter(operation => typeof bindings.actions[operation as keyof typeof declaredOperations] === 'function'),
      conditions: starterSellingConditions(), verdicts, verdictRefusals,
      ...(proofFileRefusal ? { proofFileRefusal } : { build }),
      recheckByTier: { fixture_preview: 'npm run proof:fixture -- --scenario {scenario} --width {width}' },
      recheck: 'npm run proof:postgres -- --scenario {scenario}',
    } satisfies StorefrontReadinessObservation,
  };
}
