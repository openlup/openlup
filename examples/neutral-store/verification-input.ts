import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReadinessInput, StorefrontReadinessObservation } from '@openlup/core/readiness';
import { digestStorefrontFiles, parseStorefrontVerdict, type StorefrontVerdict } from '@openlup/platform/lifecycle';
import { readClientUnit } from './client-unit.mjs';
import { failedStorefrontVerdict, observeStorefrontBuild, positiveStorefrontVerdict, proofPath, readStorefrontProof, storefrontOwnershipFinding, summaryClientDigest, verdictDirectory } from './browser/storefront-proof-kit.ts';
import { pendingBindings, type ApplicationBindings } from './host/bindings.ts';
import { configurations, defaultConfigurationId } from './owned/store.config.ts';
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

async function readVerdicts(root: string): Promise<StorefrontVerdict[]> {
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
  return [...newest.values()];
}

/** Reports the local database-less composition by default. A host can supply its already composed bindings. */
export async function createVerificationInput(root = appRoot, bindings: ApplicationBindings = pendingBindings()): Promise<ReadinessInput> {
  const proofBytes = await readFile(join(root, proofPath)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const proofFile = proofBytes === null ? null : await digestStorefrontFiles([{ path: proofPath, bytes: proofBytes }]);
  const client = readClientUnit(root);
  const proof = client ? await readStorefrontProof(root) : undefined;
  const [identity, verdicts] = await Promise.all([observeStorefrontBuild(root, proofFile, undefined, undefined, client), readVerdicts(root)]);
  const { build } = identity;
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
      conditions: starterSellingConditions(), build,
      verdicts: proof ? verdicts.map(verdict => {
        const finding = positiveStorefrontVerdict(verdict) && storefrontOwnershipFinding(verdict, proof);
        return finding ? failedStorefrontVerdict(verdict, finding) : verdict;
      }) : verdicts,
      recheck: 'npm run proof:postgres -- --scenario {scenario}',
    } satisfies StorefrontReadinessObservation,
  };
}
