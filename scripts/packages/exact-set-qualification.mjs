/** Prove published sets and digest-verified candidate starter upgrades through the shared consumer. */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { env } from 'node:process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { imageReference, pullWithRetry, readCiImage } from '../ci-image-pull.mjs';
import { readToolchainPins } from '../local-toolchain.mjs';
import { needsStarterCareUpgrade, previousPublishedSet, proveDistributionCliConsumer, proveStarterRuntimeUpgrade, proveSettingsDiscovery, proveSettingsMcp,
  StarterRuntimeProofError, ProofFailures, completeStarterRuntimeProof, site, starterCareJourney, starterCareWitness, starterSettingsHost } from './distribution-cli-proof.ts';
import { assertInstalledPackages, isolatedConsumerEnv, readCurrentPackManifest } from './pack-manifest-input.ts';
import { parsePackagesConfig } from './package-manifest-policy.ts';
import { generateExactSetReleaseBom } from './generate-release-bom.ts';
import { loadApplicationPg, runReleasedPair } from './released-pair-schema-upgrade.mjs';
import { snapshotBytesDifference, STARTER_CARRIER_ROOT } from './starter-carrier.ts';
import { encodeStarterSnapshot, readStarterCarrierSnapshot } from './starter-snapshot.ts';
import { runStarterSourceTests, starterPartSourceTests } from './starter-source-tests.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const refuse = detail => { throw new Error(`exact-set-qualification: ${detail}`); };

/** A carrier refusal names its code, what was observed, the cause, the fix and the recheck. */
const refuseCarrier = (code, observed, cause, fix, recheck) => {
  throw new Error(`${code}: ${observed}\n  observed: ${observed}\n  cause: ${cause}\n  fix: ${fix}\n  recheck: ${recheck}`);
};
const carrierSnapshotPath = version => `${STARTER_CARRIER_ROOT}/openlup-core-v${version}/snapshot.json`;
/**
 * Release preparation produces exactly the snapshot this check compares: the set packed at the committed head, then
 * this candidate check, which refuses and keeps its extraction's snapshot. DEVELOPMENT_AND_RELEASE.md documents these lines.
 */
export const STARTER_SNAPSHOT_PREPARATION = [
  'npm run packages:check -- --cold --out <packs> --release-set <version>',
  'node --experimental-strip-types scripts/packages/exact-set-qualification.mjs openlup-core-v<version> <commit> <receipt> --candidate <packs>/packages-manifest.json',
  'mkdir -p examples/neutral-store/release-inputs/openlup-core-v<version>',
  'cp <receipt>.snapshot.json examples/neutral-store/release-inputs/openlup-core-v<version>/snapshot.json',
];

/**
 * Before release approval, the target's committed snapshot must equal the managed files of its
 * candidate extraction. A late managed-file change without a refreshed snapshot refuses here.
 */
export function assertCandidateStarterSnapshot(source, application, version, generatedOutput = undefined) {
  const relative = carrierSnapshotPath(version), committed = join(source, relative);
  const generated = encodeStarterSnapshot(readStarterCarrierSnapshot(application, version));
  const present = existsSync(committed);
  const difference = present ? snapshotBytesDifference(readFileSync(committed), generated) : undefined;
  if (present && difference === undefined) return;
  // A refused run keeps this extraction's snapshot beside its receipt for comparison.
  if (generatedOutput) writeFileSync(generatedOutput, generated);
  const fix = `in the release preparation pull request, from its committed head, run ${STARTER_SNAPSHOT_PREPARATION.join('; ')}; then commit the copied snapshot`
    + (generatedOutput ? `; this extraction's snapshot is at ${generatedOutput}` : '');
  if (!present) refuseCarrier('starter_carrier_snapshot_missing', relative,
    'every release set commits the snapshot of its starter before release approval', fix, 'dispatch the set again');
  refuseCarrier('starter_snapshot_differs', `${relative} differs at ${difference}`,
    'the committed snapshot is not the candidate extraction of this target; a managed starter file changed after it was produced', fix, 'dispatch the set again');
}

/**
 * Keeps the qualified manifest, lock and snapshot of a released extraction as one carrier directory.
 * The snapshot must equal the one committed at the tag. A tag that predates its carrier has none:
 * its comparison with the default branch's backfilled snapshot is recorded, not enforced, because
 * that snapshot came from the tag's own extractor and this extraction uses the trusted one.
 */
export function retainStarterCarrier(receipt, { application, source, input }, output, defaultBranch = root) {
  const relative = carrierSnapshotPath(receipt.setVersion);
  const snapshot = encodeStarterSnapshot(readStarterCarrierSnapshot(application, receipt.setVersion));
  const atTag = join(source, relative), backfilled = join(defaultBranch, relative);
  const committedSnapshot = existsSync(atTag) ? 'tag' : existsSync(backfilled) ? 'default-branch' : 'none';
  const difference = committedSnapshot === 'none' ? undefined
    : snapshotBytesDifference(readFileSync(committedSnapshot === 'tag' ? atTag : backfilled), snapshot);
  if (committedSnapshot === 'tag' && difference !== undefined) refuseCarrier('starter_snapshot_differs', `${receipt.tag}:${relative} differs at ${difference}`,
    'the released extraction is not the snapshot committed at the tag', 'investigate the tag and the extractor; committed carriers never change',
    'dispatch the qualification again for this tag');
  const manifest = readFileSync(join(input, 'manifest.json')), lock = readFileSync(join(input, 'package-lock.json'));
  const directory = join(output, receipt.tag);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'manifest.json'), manifest);
  writeFileSync(join(directory, 'package-lock.json'), lock);
  writeFileSync(join(directory, 'snapshot.json'), snapshot);
  receipt.starterCarrier = { directory: `${STARTER_CARRIER_ROOT}/${receipt.tag}`, committedSnapshot,
    ...(difference === undefined ? {} : { differsAt: difference }),
    snapshotSha256: sha256(snapshot), manifestSha256: sha256(manifest), lockfileSha256: sha256(lock) };
}

const runNpmVersion = () => execFileSync('npm', ['--version'], { encoding: 'utf8' });

function qualificationNpmVersion(pins, readVersion = runNpmVersion) {
  const npm = readVersion().trim();
  assert.equal('npm@' + npm, pins.npm, `Qualification requires ${pins.npm}. Found npm@${npm}. Run npm install --global ${pins.npm} under the selected Node version.`);
  return npm;
}

function assertQualificationToolchain(readVersion) {
  const pins = readToolchainPins(root);
  const requiredNode = 'v' + pins.node.replace(/^v/u, '');
  assert.equal(process.version, requiredNode, `Qualification requires Node ${requiredNode}. Found ${process.version}. Run nvm install && nvm use in the qualification checkout.`);
  qualificationNpmVersion(pins, readVersion);
}

/**
 * Required dependencies remain explicit inputs even when npm will refuse their platform.
 * @param {{ os?: string | readonly string[], cpu?: string | readonly string[], libc?: string | readonly string[] }} manifest
 * @param {boolean} optional
 * @param {{ os: string, cpu: string, libc?: string }} target
 */
export function starterDependencyMatchesPlatform(manifest, optional, target) {
  return !optional || ["os", "cpu", "libc"].every(key => {
    if (key === "libc" && target.os !== "linux") return true;
    const constraint = manifest[key];
    if (constraint === undefined) return true;
    const values = typeof constraint === "string" ? [constraint] : constraint;
    return (values.length === 1 && values[0] === "any") || (!values.includes("!" + target[key]) &&
      (values.every(value => value.startsWith("!")) || values.includes(target[key] ?? "")));
  });
}

/** The application's own test, type-check and build then run with recipes installed, as an adopter's do. */
function installFixtureRecipes(checkout, extracted, run) {
  const catalog = join(checkout, "packages/platform/test/lifecycle/fixtures/recipe-catalog");
  const recipes = ["payments/fixture-pay", "shipping/fixture-ship"];
  for (const id of recipes) run("npx", ["--no", "--", "openlup", "recipe", "add", id, "--catalog", catalog]);
  const barrel = recipes.map((id, index) => `export * as recipe${index} from './adapters/${id}/server/index.ts';\n`).join("");
  writeFileSync(join(extracted, "owned/installed-recipes.ts"), barrel);
  run(process.execPath, ["--experimental-strip-types", "owned/installed-recipes.ts"]);
}

// Diagnostic only. Counters describe the entire runner cgroup, including siblings.
export function starterResources(read = name => readFileSync('/sys/fs/cgroup/' + name, 'utf8')) {
  const sample = name => {
    try { return read(name); } catch { return ''; }
  };
  const cpu = sample('cpu.stat');
  const io = sample('io.stat');
  const sum = values => values.length ? values.reduce((a, b) => a + Number(b[1]), 0) : null;
  return {
    cpuUs: sum([...cpu.matchAll(/^usage_usec (\d+)$/gm)]),
    throttledUs: sum([...cpu.matchAll(/^throttled_usec (\d+)$/gm)]),
    peakBytes: sum([...sample('memory.peak').matchAll(/^(\d+)$/gm)]),
    readBytes: sum([...io.matchAll(/\brbytes=(\d+)/g)]),
    writtenBytes: sum([...io.matchAll(/\bwbytes=(\d+)/g)]),
  };
}

export function starterFailure(error) {
  // Do not echo test names, arbitrary paths or child diagnostics.
  const text = stripVTControlCharacters(String(error.stdout ?? ''));
  const failure = text.match(/^ *test at (?:[^\n]{1,1024}\/)?([\w.-]{1,120}\.test\.[cm]?[jt]s):(\d{1,7}):\d{1,7}\r?$/im);
  return { status: Number.isInteger(error.status) ? error.status : null,
    signal: ['SIGTERM', 'SIGKILL', 'SIGABRT'].includes(error.signal) ? error.signal : null,
    timeout: error.code === 'ETIMEDOUT', line: failure ? Number(failure[2]) : null, fileId: failure ? sha256(failure[1]) : null };
}

/**
 * One starter proof for locally packed candidates and verified, committed released locks.
 * @overload
 * @param {string} checkout
 * @param {ReadonlyMap<string, import('./pack-manifest-input.ts').VerifiedPack>} input
 * @param {(name: string) => string} [packInstalled]
 * @param {string} [part]
 * @returns {void}
 */
/**
 * @overload
 * @param {string} checkout
 * @param {{mode: 'released' | 'candidate', application: string, environment: NodeJS.ProcessEnv,
 *   run: (command: string, args: string[], cwd: string) => string, lockfileSha256: string,
 *   packages: string[], verifyInstalled: () => void, settingsDiscovery?: boolean, devLoop?: boolean}} input
 * @returns {void}
 */
export function proveNeutralStarterConsumer(checkout, input, packInstalled = undefined, part = undefined) {
  runStarterConsumer(checkout, input, packInstalled, part);
}

function runStarterConsumer(checkout, input, packInstalled, part, pendingTests, targetTest) {
  const started = performance.now();
  const released = "mode" in input ? input : undefined, starter = join(checkout, "examples/neutral-store");
  const temporary = mkdtempSync(join(tmpdir(), "openlup-neutral-starter-"));
  const extracted = released?.application ?? join(temporary, "application");
  const inheritedEnvironment = released?.environment ?? isolatedConsumerEnv();
  delete inheritedEnvironment.NODE_TEST_CONTEXT;
  const environment = released ? inheritedEnvironment : { ...inheritedEnvironment, npm_config_cache: join(temporary, "cache") };
  // Each consumer command (npm ci, the node test run) is bounded; hosted runners exceeded 120 s, so the bound is doubled.
  const execute = released?.run ?? ((name, args, cwd) => execFileSync(name, args, { cwd, env: environment, encoding: "utf8", timeout: 240_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));
  const run = (name, args, cwd = extracted) => process.stdout.write(execute(name, args, cwd));
  const lockHash = () => sha256(readFileSync(join(extracted, "package-lock.json")));
  try {
    if (released) assert(["released", "candidate"].includes(released.mode), "Unknown starter consumer input mode");
    if (!released) {
      // Copied tests run once, in the extracted application below; the source run keeps the rest.
      const ownership = JSON.parse(readFileSync(join(starter, "ownership.json"), "utf8"));
      const copied = new Set([...ownership.owned, ...ownership.managed, ...(ownership.providerQualification?.managed ?? [])]);
      const sourceTests = readdirSync(join(starter, "test"), { withFileTypes: true })
        .filter(entry => entry.isFile() && /\.test\.[cm]?[jt]s$/u.test(entry.name))
        .map(entry => "test/" + entry.name).filter(path => !copied.has(path)).sort();
      assert(sourceTests.length > 0, "Starter source-only tests are missing");
      // Source fixtures can install offline from the cache populated by the checkout's npm ci.
      runStarterSourceTests(starter, starterPartSourceTests(sourceTests, part), inheritedEnvironment);
      if (part !== undefined && part !== "application") {
        console.log("Neutral starter " + part + " proof PASS: " + ((performance.now() - started) / 1000).toFixed(3) + " seconds");
        return;
      }
      run(process.execPath, [join(starter, "extract.mjs"), extracted], temporary);
    }
    assert.equal(execute("git", ["rev-parse", "--show-toplevel"], extracted).trim(), realpathSync(extracted));
    for (let parent = dirname(extracted); ; parent = dirname(parent)) {
      assert(!lstatSync(join(parent, "node_modules"), { throwIfNoEntry: false }), "Starter ancestor can supply dependencies");
      if (parent === dirname(parent)) break;
    }
    const metadata = JSON.parse(readFileSync(join(extracted, "package.json"), "utf8"));
    assert.equal(metadata.workspaces, undefined);
    if (released) {
      run("git", ["ls-files", "--error-unmatch", "package-lock.json"]);
      assert.equal(lockHash(), released.lockfileSha256, "Starter lock changed before installation");
      run("npm", ["ci", "--ignore-scripts", "--no-audit", "--fund=false"]);
    } else {
      assert(packInstalled, "Candidate starter needs locked dependency tarballs");
      const localPacks = ["core", "outbox", "platform"].map(name => {
        const pack = input.get("@openlup/" + name);
        assert(pack, "Starter needs the complete locally packed set");
        const bytes = readFileSync(pack.path);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), pack.sha256);
        const target = join(extracted, "artifacts", "openlup-" + name + ".tgz");
        writeFileSync(target, bytes);
        return target;
      });
      // Every selected dependency comes from the root's already locked ordinary install.
      // Supplying its complete installed closure as tarballs avoids registry metadata resolution.
      const dependencies = new Set();
      const platform = { os: process.platform, cpu: process.arch, libc: process.platform === "linux"
        ? ((process.report.getReport()).header.glibcVersionRuntime ? "glibc" : "musl") : undefined };
      const collect = (name, optional = false) => {
        if (dependencies.has(name) || name.startsWith("@openlup/")) return;
        const directory = join(checkout, "node_modules", name);
        assert(lstatSync(directory, { throwIfNoEntry: false })?.isDirectory(), "Missing locked starter dependency: " + name);
        const dependency = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
        if (!starterDependencyMatchesPlatform(dependency, optional, platform)) return;
        dependencies.add(name);
        for (const child of Object.keys(dependency.dependencies ?? {})) collect(child);
        for (const child of Object.keys(dependency.optionalDependencies ?? {})) {
          if (lstatSync(join(checkout, "node_modules", child), { throwIfNoEntry: false })) collect(child, true);
        }
      };
      for (const name of [...Object.keys(metadata.dependencies), ...Object.keys(metadata.devDependencies), "zod"]) collect(name);
      localPacks.push(...[...dependencies].sort().map(packInstalled));
      run("npm", ["install", "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--fund=false", "--no-save", ...localPacks]);
    }
    assertInstalledPackages(extracted, released?.packages ?? ["@openlup/core", "@openlup/outbox", "@openlup/platform"]);
    released?.verifyInstalled();
    // Only a historical release without the settings files can skip the check.
    if (released?.mode !== "released" || released.settingsDiscovery) proveSettingsDiscovery(extracted, execute);
    if (!released) {
      proveSettingsMcp(extracted, environment);
      installFixtureRecipes(checkout, extracted, run);
    }
    const finish = ({ skipTypecheckAndDevLoop = false } = {}) => {
      if (!skipTypecheckAndDevLoop) run("npm", ["run", "typecheck"]);
      run("npm", ["run", "build"]);
      if (skipTypecheckAndDevLoop) {
        console.log("Neutral starter dev-loop proof SKIP using the identical published installation proof");
      } else if (released?.devLoop === false) {
        console.log("Neutral starter dev-loop proof SKIP: this published release can miss file edits on macOS");
      } else {
        run(process.execPath, ["--experimental-strip-types", "--test", "browser/dev-loop.proof.ts"]);
      }
      if (released) assert.equal(lockHash(), released.lockfileSha256, "starter proof changed committed lock");
      console.log((released ? "Neutral starter " + (released.mode === "candidate" ? "candidate, local digest-verified" : "released") + " consumer PASS: " : "Neutral starter required cold-consumer addition PASS: ") + ((performance.now() - started) / 1000).toFixed(3) + " seconds");
    };
    // Only installed applications live outside the temporary source fixture.
    if (pendingTests) {
      assert(released);
      pendingTests.push({ application: extracted, finish });
      return;
    }
    const test = () => {
      const before = starterResources();
      const start = performance.now();
      let failure;
      try {
        run("npm", ["test"]);
      } catch (error) {
        failure = starterFailure(error);
        throw error;
      } finally {
        console.log(JSON.stringify({ event: "starterResources", slots: availableParallelism(),
          mode: released?.mode ?? "packed", lock: released?.lockfileSha256 ?? null,
          ms: Math.round(performance.now() - start), before, after: starterResources(), failure }));
      }
    };
    if (targetTest) targetTest({ test, finish });
    else {
      test();
      finish();
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// Consume ONLY npm audit signatures' successfully verified bundles, never a raw registry attestation.
export function verifiedReleasePackages(audit, packages, version, commit) {
  if (!Array.isArray(audit.invalid) || !Array.isArray(audit.missing) || audit.invalid.length || audit.missing.length) refuse(`signature verification failed: ${JSON.stringify(audit)}`);
  return packages.map(({ name, integrity }) => {
    const fail = reason => refuse(`${name}@${version}: ${reason}`);
    const entries = audit.verified?.filter(entry => entry.name === name && entry.version === version) ?? [];
    if (entries.length !== 1) fail('missing or duplicated verified provenance');
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity ?? '')) fail('invalid locked integrity');
    const bundles = entries[0].attestationBundles?.filter(entry => entry.predicateType === 'https://slsa.dev/provenance/v1') ?? [];
    if (bundles.length !== 1) fail('missing or duplicated provenance bundle');
    const bundle = bundles[0].bundle, material = bundle?.verificationMaterial;
    if (!material || !bundle.dsseEnvelope?.payload) fail('malformed verified provenance');
    const certificate = material.certificate ?? material.x509CertificateChain?.certificates[0];
    let signer, statement;
    try {
      signer = new X509Certificate(Buffer.from(certificate.rawBytes, 'base64')).subjectAltName;
      statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString());
    } catch { fail('malformed verified provenance'); }
    assertReleaseProvenance(statement, signer, name, integrity, version, commit);
    return { name, version, integrity, verificationSource: 'npm audit signatures --json --include-attestations', provenanceSha256: sha256(JSON.stringify(bundles[0])) };
  });
}

export function assertReleaseProvenance(statement, signer, name, integrity, version, commit) {
  const fail = reason => refuse(`${name}@${version}: ${reason}`);
  const definition = statement.predicate?.buildDefinition, workflow = definition?.externalParameters?.workflow;
  const tag = `openlup-${name.slice(9)}-v${version}`;
  if (signer !== `URI:https://github.com/openlup/openlup/.github/workflows/publish-packages.yml@refs/tags/${tag}`) fail('provenance signer mismatch');
  if (statement.predicateType !== 'https://slsa.dev/provenance/v1' || statement.subject?.length !== 1
    || statement.subject[0].name !== `pkg:npm/%40openlup/${name.slice(9)}@${version}`
    || statement.subject[0].digest?.sha512 !== Buffer.from(integrity.slice(7), 'base64').toString('hex')) fail('provenance subject differs from locked tarball');
  if (workflow?.repository !== 'https://github.com/openlup/openlup' || workflow.ref !== `refs/tags/${tag}`
    || workflow.path !== '.github/workflows/publish-packages.yml'
    || !definition.resolvedDependencies?.some(input => input.uri === `git+https://github.com/openlup/openlup@refs/tags/${tag}` && input.digest?.gitCommit === commit)) fail('provenance repository/tag/commit mismatch');
}

export function qualificationReceipt(tag, commit, runnerImage = { image: env.ImageOS ?? process.platform, version: env.ImageVersion ?? 'local', node: process.version }) {
  if (!/^openlup-core-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) refuse('invalid core release tag');
  if (!/^[a-f0-9]{40}$/.test(commit)) refuse('tag commit must be a full SHA');
  return { schemaVersion: 1, setVersion: tag.slice(14), tag, tagCommit: commit, runnerImage, startedAt: new Date().toISOString(), endedAt: null, result: 'FAIL', extraction: null, packages: [], checks: [] };
}

export function prepareReleasedStarter(receipt, temporary, run, candidateManifest = undefined, qualifyProvider = true,
  { legacy = true, labels = [], paths = [] } = {}) {
  const context = { legacy, labels };
  const { tag, tagCommit: expectedCommit } = receipt;
  const revision = candidateManifest ? expectedCommit : `refs/tags/${tag}`;
  const resolvedRevision = site('candidate_revision', 'revision_lookup_failed',
    () => run('git', ['rev-parse', `${revision}^{commit}`]).trim(), { ...context, exit: true });
  site('candidate_revision', 'revision_mismatch', () => assert.equal(resolvedRevision, expectedCommit, 'source commit mismatch'), context);
  const archive = join(temporary, 'source.tar'), source = join(temporary, 'source');
  site('candidate_source_directory', 'source_directory_create_failed', () => mkdirSync(source), context);
  site('candidate_git_archive', 'git_archive_failed',
    () => run('git', ['archive', '--format=tar', `--output=${archive}`, revision, ...paths]), { ...context, exit: true });
  site('candidate_tar_extract', 'tar_extract_failed',
    () => run('tar', ['-xf', archive, '-C', source]), { ...context, exit: true });
  const starter = join(source, 'examples/neutral-store'), input = join(temporary, 'input');
  const contents = site('candidate_inventory_read', 'source_inventory_read_failed',
    () => readFileSync(join(source, 'config/openlup-packages.json'), 'utf8'), context);
  const config = candidateManifest
    ? site('candidate_inputs', 'source_input_validation_failed', () => parsePackagesConfig(contents), context)
    : site('released_inventory_decode', 'released_inventory_decode_failed', () => JSON.parse(contents), context);
  const inventory = [];
  for (const [ordinal, { name, directory }] of config.packages.filter(entry => entry.publish).entries()) {
    const entry = { legacy, labels: [...labels, ordinal] };
    const text = site('candidate_package_metadata_read', 'candidate_package_metadata_read',
      () => readFileSync(join(source, directory, 'package.json'), 'utf8'), entry);
    const metadata = site('candidate_package_metadata_decode', 'candidate_package_metadata_decode', () => JSON.parse(text), entry);
    if (candidateManifest) site('candidate_package_name', 'candidate_package_name',
      () => assert.equal(metadata.name, name, 'source package name mismatch'), entry);
    site('candidate_package_version', 'candidate_package_version',
      () => assert.equal(metadata.version, receipt.setVersion, `${name}: source version mismatch`), entry);
    inventory.push({ name, version: metadata.version });
  }
  const packs = candidateManifest && site('candidate_archived_manifest', 'archived_manifest_validation_failed',
    () => readCurrentPackManifest(source, candidateManifest, expectedCommit), context);
  site('candidate_inputs_directory', 'candidate_inputs_directory', () => mkdirSync(input), context);
  const starterText = site('candidate_starter_metadata_read', 'candidate_starter_metadata_read',
    () => readFileSync(join(starter, 'package.json'), 'utf8'), context);
  const application = site('candidate_starter_metadata_decode', 'candidate_starter_metadata_decode',
    () => JSON.parse(starterText), context);
  if (!legacy) site('candidate_starter_inputs', 'starter_input_preparation_failed',
    () => assert(application && typeof application === 'object' && !Array.isArray(application)), context);
  const profile = application.providerQualification;
  const qualification = Boolean(packs && profile && qualifyProvider);
  site('candidate_starter_dependencies', 'starter_dependency_preparation_failed', () => {
    delete application.providerQualification;
    if (qualification) Object.assign(application.dependencies, profile.dependencies);
    else if (profile) delete application.scripts['provider:qualify'];
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(application[section] ?? {})) if (name.startsWith('@openlup/')) application[section][name] = packs ? `file:${packs.get(name).path}` : receipt.setVersion;
    }
  }, context);
  const applicationText = site('candidate_starter_metadata_encode', 'candidate_starter_metadata_encode',
    () => JSON.stringify(application), context);
  site('candidate_starter_metadata_write', 'candidate_starter_metadata_write',
    () => writeFileSync(join(input, 'package.json'), applicationText), context);

  site('candidate_lockfile', 'lockfile_generation_failed',
    () => run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--fund=false'], input),
    { ...context, exit: true });
  const lockfile = join(input, 'package-lock.json');
  const lockText = site('candidate_generated_lockfile_read', 'candidate_generated_lockfile_read',
    () => readFileSync(lockfile, 'utf8'), context);
  const lock = site('candidate_generated_lockfile_decode', 'candidate_generated_lockfile_decode', () => JSON.parse(lockText), context);
  if (packs) {
    site('candidate_lockfile_validation', 'generated_lockfile_validation_failed', () => validateCandidateLockfile(lock), context);
    site('candidate_generated_lockfile_normalize', 'candidate_generated_lockfile_normalize', () => {
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const name of Object.keys(lock.packages[''][section] ?? {})) if (packs.has(name)) lock.packages[''][section][name] = receipt.setVersion;
      }
    }, context);
    for (const [ordinal, pack] of [...packs.values()].entries()) {
      const entry = lock.packages[`node_modules/${pack.name}`];
      site('candidate_generated_pack_integrity', 'candidate_generated_pack_integrity',
        () => assert.equal(entry?.integrity, pack.integrity), { legacy, labels: [...labels, ordinal] });
      entry.resolved = `file:${pack.path}`;
    }
    const normalized = site('candidate_generated_lockfile_encode', 'candidate_generated_lockfile_encode', () => JSON.stringify(lock, null, 2) + '\n', context);
    site('candidate_generated_lockfile_write', 'candidate_generated_lockfile_write', () => writeFileSync(lockfile, normalized), context);
  }
  const packages = [];
  for (const [ordinal, { name, version }] of inventory.entries()) {
    const entry = site('candidate_locked_package_version', 'candidate_locked_package_version', () => {
      const locked = lock.packages[`node_modules/${name}`];
      if (!locked || locked.version !== version) refuse(`${name}: missing or mismatched locked package`);
      return locked;
    }, { legacy, labels: [...labels, ordinal] });
    packages.push({ name, version, integrity: entry.integrity });
  }
  const manifest = join(input, 'manifest.json'), extracted = join(temporary, 'application');
  const manifestText = site('candidate_extraction_manifest_encode', 'candidate_extraction_manifest_encode',
    () => JSON.stringify({ schemaVersion: 2, commit: expectedCommit, packages }), context);
  site('candidate_extraction_manifest_write', 'candidate_extraction_manifest_write', () => writeFileSync(manifest, manifestText), context);
  const extractor = packs ? '' : site('candidate_extractor_source_read', 'candidate_extractor_source_read',
    () => readFileSync(join(starter, 'extract.mjs'), 'utf8'), context);
  const mode = packs ? 'candidate' : extractor.includes('const releasedExtractionSchemaVersion = 2;') ? 'released' : 'reconstructed';
  site('candidate_extraction', 'starter_extraction_failed',
    () => run(process.execPath, [join(root, 'examples/neutral-store/extract.mjs'), extracted, '--source', starter,
      '--mode', mode, '--set-version', receipt.setVersion, '--source-revision', expectedCommit,
      '--manifest', packs ? resolve(candidateManifest) : manifest, '--lockfile', lockfile,
      ...(qualification ? ['--provider-qualification', 'enabled'] : []),
      ...(mode === 'reconstructed' ? ['--reason', 'Release tag predates versioned starter extraction.'] : [])]),
    { ...context, exit: true });
  const originText = site('candidate_extracted_origin_read', 'candidate_extracted_origin_read',
    () => readFileSync(join(extracted, '.starter-origin.json'), 'utf8'), context);
  receipt.extraction = site('candidate_extracted_origin_decode', 'candidate_extracted_origin_decode', () => JSON.parse(originText), context);
  return { application: extracted, packages, source };
}

/** Use the published-tree pack artifacts to qualify the owned catalogue upgrade. */
export function provePublishedCatalogueUpgrade(manifest, commit, browser) {
  assert(browser, 'Published-tree catalogue upgrade requires the resolved browser image');
  const previous = '1.3.0', tag = 'openlup-core-v' + previous;
  const predecessor = 'd25a5c7389c9dda63dada7ca880f18ccbf68dbe3';
  const temporary = mkdtempSync(join(tmpdir(), 'openlup-catalogue-upgrade-'));
  const run = (command, args, cwd = root) => execFileSync(command, args, {
    cwd, env: isolatedConsumerEnv(), encoding: 'utf8', timeout: 120_000, stdio: 'pipe',
  });
  const install = app => run('npm', ['ci', '--ignore-scripts', '--no-audit', '--fund=false'], app);
  try {
    run('git', ['fetch', '--no-tags', '--depth=1', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
    const pack = readCurrentPackManifest(root, manifest, commit).get('@openlup/core');
    assert(pack, 'Catalogue upgrade requires the packed Core');
    const prepare = (name, receipt, candidate) => {
      const directory = join(temporary, name);
      mkdirSync(directory);
      const { application } = prepareReleasedStarter(receipt, directory, run, candidate, false);
      install(application);
      return application;
    };
    const from = prepare('from', qualificationReceipt(tag, predecessor));
    const to = prepare('to', qualificationReceipt('openlup-core-v' + pack.version, commit), manifest);
    const evidence = { phases: [] };
    const finish = proveDistributionCliConsumer(to, { from, to, fromVersion: previous, toVersion: pack.version + '-candidate.' + commit.slice(0, 12), evidence, browser });
    assert.deepEqual(readFileSync(join(from, 'package.json')), readFileSync(join(to, 'package.json')));
    cpSync(join(to, 'package-lock.json'), join(from, 'package-lock.json'));
    install(from);
    finish();
    assert.ok(evidence.phases.some(phase => phase.name === 'installed-catalogue-build-replay' && phase.result === 'PASS'));
    console.log('Published-tree catalogue upgrade PASS');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function auditInstalledRelease(application, run) {
  // Reset workspaces=false: npm 11 otherwise filters out the installed root's edges.
  return JSON.parse(run('npm', ['audit', 'signatures', '--json', '--include-attestations', '--workspaces=null', '--prefix', application], dirname(application)));
}

/** Published starters before 1.10.0 can miss file edits on macOS. Their bytes cannot change, so other systems prove their dev loop. */
export function provesPublishedDevLoop(version, platform = process.platform) {
  const [major, minor] = version.split('.').map(Number);
  return platform !== 'darwin' || major > 1 || (major === 1 && minor >= 10);
}

// Leave room for both npm supervisors and CLI subprocesses. Unknown launchers keep their serial proof.
export function supportsPairedTests(applications, options = {}, slots = availableParallelism()) {
  // Benchmark opt-in only until matched full preflight runs meet the rollout budget.
  if (options.parallelStarterTests !== true || slots < 16 || applications.length !== 2) return false;
  const launchers = applications.map(app => join(app, 'client-unit.mjs'));
  if (!launchers.every(existsSync) || !applications.every(app => json(join(app, 'package.json')).scripts?.test === 'node client-unit.mjs test')) return false;
  const current = readFileSync(join(root, 'examples/neutral-store/client-unit.mjs'), 'utf8');
  return current.includes("'test-concurrency'") && launchers.every(path =>
    readFileSync(path, 'utf8').replace(/^\/\/ Managed by OpenLup\.[^\n]*\n/u, '') === current);
}

const executeFile = promisify(execFile);

// The caller owns the receipt and workspace until both npm processes have closed, including on failure.
export async function testStarterPair(applications, environment, cacheRoot, checks) {
  assert.equal(applications.length, 2);
  assert.notEqual(realpathSync(applications[0]), realpathSync(applications[1]));
  const results = await Promise.allSettled(applications.map(async (cwd, index) => {
    const role = index === 0 ? 'previous' : 'fresh';
    const args = ['test', '--', '--test-concurrency=4', '--test-reporter=spec'];
    const check = { command: ['npm', ...args], result: 'FAIL' };
    checks.push(check);
    const start = performance.now();
    try {
      const execution = executeFile('npm', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
        env: { ...environment, npm_config_cache: join(cacheRoot, role + '-test-cache') } });
      execution.child.stdin?.end();
      const { stdout } = await execution;
      process.stdout.write(stdout);
      assert(/^ℹ pass [1-9]\d*$/mu.test(stripVTControlCharacters(stdout)), role + ' starter ran no passing tests');
      check.result = 'PASS';
    } finally {
      console.log('Starter timing', role, 'test 1', Math.round(performance.now() - start), 'ms');
    }
  }));
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, 'Starter pair test failed');
}

const publishedPair = Symbol('published pair');

// Compare both installations before npm test can change either. Keep environment
// values in memory only. Each installation has its own generated npm cache.
function targetIdentity(receipt, application, environment, postgresImages) {
  try {
    const { extraction, tag, tagCommit, runnerImage, packages } = receipt;
    if (receipt.mode || extraction?.mode !== 'released' || extraction.sourceRevision !== tagCommit ||
        !extraction.contentSha256 || !packages.length || 'OPENLUP_QUALIFICATION_DATABASE_URL' in environment ||
        packages.some(p => !p.integrity || !p.provenanceSha256 || !p.verificationSource)) return;
    const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: application, env: environment, encoding: 'utf8', stdio: 'pipe' }).trim();
    if (git('status', '--porcelain', '--untracked-files=all')) return;
    if (sha256(readFileSync(join(application, 'package-lock.json'))) !== extraction.lockfileSha256) return;
    const profile = Object.keys(environment).sort().filter(key => key !== 'npm_config_cache').map(key => [key, environment[key]]);
    const hash = createHash('sha256');
    hash.update(JSON.stringify([tag, tagCommit, extraction, packages, runnerImage, profile, postgresImages(), git('rev-parse', 'HEAD^{tree}')]));
    const base = realpathSync(application);
    function walk(directory) {
      for (const name of readdirSync(join(base, directory)).sort()) {
        const path = join(directory, name);
        if (path === '.git') continue;
        const file = join(base, path), stat = lstatSync(file);
        hash.update(JSON.stringify([path, stat.mode]));
        if (stat.isDirectory()) walk(path);
        else if (stat.isFile()) hash.update(sha256(readFileSync(file)));
        else {
          assert(stat.isSymbolicLink() && realpathSync(file).startsWith(base + '/'));
          hash.update(JSON.stringify(readlinkSync(file)));
        }
      }
    }
    walk('');
    return hash.digest('hex');
  } catch {
    // An unavailable or unsupported comparison always runs the independent test.
    return undefined;
  }
}

// The lifecycle suite conditionally exercises the locally available PG16 image.
function localPostgresImages() {
  return execFileSync('/usr/bin/docker', ['image', 'ls', '--digests', '--no-trunc', '--format', '{{.Digest}} {{.ID}}', 'postgres'],
    { encoding: 'utf8', stdio: 'pipe', timeout: 5000 }).split('\n').sort();
}

export function publishedTargetTests(postgresImages = localPostgresImages) {
  let passed;
  return {
    published(receipt, application, environment, actions) {
      passed = undefined;
      const identity = targetIdentity(receipt, application, environment, postgresImages);
      if (typeof actions === 'function') actions();
      else {
        actions.test();
        actions.finish();
      }
      passed = identity;
    },
    fresh(receipt, application, environment, actions) {
      const expected = passed;
      passed = undefined;
      const reused = Boolean(expected && expected === targetIdentity(receipt, application, environment, postgresImages));
      if (typeof actions === 'function') {
        if (!reused) return actions();
        receipt.npmTestSource = 'published';
        console.log('Fresh target npm test PASS using the identical published installation proof');
        return;
      }
      if (!reused) {
        actions.test();
        actions.finish();
        return;
      }
      actions.finish({ skipTypecheckAndDevLoop: true });
      receipt.npmTestSource = 'published';
      receipt.reusedPublishedChecks = ['test', 'typecheck', 'dev-loop'];
      console.log('Fresh target npm test, typecheck, and dev-loop PASS using the identical published installation proof');
    }
  };
}

function proveReleasedStarter(receipt, input, run, environment, pendingTests = undefined, proof = undefined) {
  const { application, packages } = input;
  runStarterConsumer(root, { mode: receipt.mode ?? 'released', application, environment, run,
    lockfileSha256: receipt.extraction.lockfileSha256, packages: packages.map(({ name }) => name),
    settingsDiscovery: existsSync(join(input.source, 'examples/neutral-store', starterSettingsHost)),
    devLoop: receipt.mode === 'candidate' || provesPublishedDevLoop(receipt.setVersion), verifyInstalled() {
      if (receipt.mode === 'candidate') { receipt.packages = [...readCurrentPackManifest(input.source, receipt.candidateManifest, receipt.tagCommit).values()]; return; }
      const audit = auditInstalledRelease(application, run);
      receipt.packages = verifiedReleasePackages(audit, packages, receipt.setVersion, receipt.tagCommit);
    }
  }, undefined, undefined, pendingTests, proof && (actions => proof(receipt, application, environment, actions)));
}

export function proveInstalledCareUpgrade(run, application, previous, customized) {
  run('npx', ['--no', '--', 'playwright', 'install', 'chromium'], application);
  const fixture = join(application, '.context/care-browser/upgrade.json');
  mkdirSync(dirname(fixture), { recursive: true, mode: 0o700 });
  writeFileSync(fixture, JSON.stringify({ predecessor: previous, customized }), { flag: 'wx', mode: 0o600 });
  try { run(process.execPath, ['lifecycle.mjs', 'browser', starterCareJourney, '--grep', starterCareWitness], application); }
  finally { rmSync(fixture); }
}

const APPROVED_QUALIFIED_IMAGE_BASES = [
  'FROM node:24.21.0-bookworm-slim AS application\n',
  'FROM node:24.24.0-bookworm-slim AS application\n',
];

/** Assert that a starter Dockerfile starts with an approved single-stage Node base header. */
export function assertQualifiedImageBase(dockerfile) {
  assert(
    APPROVED_QUALIFIED_IMAGE_BASES.some(header => dockerfile.startsWith(header))
    && (dockerfile.match(/^FROM /gmu)?.length ?? 0) === 1,
    'qualified_image_base_unexpected',
  );
}

/** Build only the verified extraction; the original Dockerfile remains in its content identity. */
export function buildQualifiedImage(application, commit, archive, reference = imageReference(readCiImage('starter-node'))) {
  const base = readCiImage('starter-node'), name = 'ghcr.io/openlup/neutral-store-starter';
  assert(base.sources.some(source => imageReference(base, source) === reference), 'qualified_image_base_pin_mismatch');
  const original = readFileSync(join(application, 'Dockerfile'), 'utf8');
  assertQualifiedImageBase(original);
  const epoch = execFileSync('git', ['show', '-s', '--format=%ct', commit], { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('docker', ['buildx', 'build', '--platform', 'linux/amd64', '--provenance=false', '--sbom=false',
    '--build-arg', `SOURCE_DATE_EPOCH=${epoch}`, '--output', `type=oci,dest=${archive},rewrite-timestamp=true`, '--file', '-', application],
    { input: original.replace(/^FROM \S+/u, `FROM ${reference}`), stdio: ['pipe', 'inherit', 'inherit'] });
  const raw = execFileSync('skopeo', ['inspect', '--raw', `oci-archive:${archive}`]);
  assert.equal(JSON.parse(raw).mediaType, 'application/vnd.oci.image.manifest.v1+json', 'qualified_image_requires_single_manifest');
  return { name, platform: 'linux/amd64', manifestDigest: `sha256:${sha256(raw)}`, baseImageDigest: base.digest };
}

/** Inventory the verified lock and the same single-manifest archive that the BOM binds. */
export async function qualifiedSboms(application, archive, image, packages, output) {
  const npmVersion = qualificationNpmVersion(readToolchainPins(root));
  const packageBytes = execFileSync('npm', ['sbom', '--sbom-format', 'cyclonedx', '--package-lock-only'], { cwd: application, maxBuffer: 32 * 1024 * 1024 });
  assertSbomPackages(JSON.parse(packageBytes), packages);
  writeFileSync(output + '.packages.cdx.json', packageBytes);
  assert.equal('sha256:' + sha256(execFileSync('skopeo', ['inspect', '--raw', `oci-archive:${archive}`])), image.manifestDigest, 'sbom_image_digest_mismatch');
  const scanner = readCiImage('qualification-syft'); scanner.sources = scanner.sources.slice(0, 1);
  const reference = await pullWithRetry(scanner);
  const scan = args => execFileSync('docker', ['run', '--rm', '--pull=never', '--network=none', '--mount', `type=bind,src=${resolve(archive)},dst=/image.tar,readonly`, reference, ...args], { maxBuffer: 32 * 1024 * 1024 });
  const version = JSON.parse(scan(['version', '-o', 'json'])).version;
  assert.equal('v' + version, scanner.tag, 'sbom_scanner_version_mismatch');
  const imageBytes = scan(['scan', 'oci-archive:/image.tar', '-o', 'cyclonedx-json']);
  assert.equal(JSON.parse(imageBytes).bomFormat, 'CycloneDX', 'sbom_image_format_mismatch');
  writeFileSync(output + '.image.cdx.json', imageBytes);
  return { packages: { sha256: sha256(packageBytes), tool: { name: 'npm', version: npmVersion } },
    image: { sha256: sha256(imageBytes), subjectDigest: image.manifestDigest, tool: { name: 'syft', version, imageDigest: scanner.digest } } };
}

export function assertSbomPackages(sbom, packages) {
  const seen = new Set();
  for (const { name, version, hashes } of sbom.components ?? []) {
    if (!name?.startsWith('@openlup/')) continue;
    const expected = packages.find(pkg => pkg.name === name);
    if (!expected || version !== expected.version || !hashes?.some(hash => hash.alg === 'SHA-512' && hash.content === Buffer.from(expected.integrity.slice(7), 'base64').toString('hex'))) refuse(`sbom_package_mismatch: ${name}`);
    seen.add(name);
  }
  for (const { name } of packages) if (!seen.has(name)) refuse(`sbom_package_missing: ${name}`);
}

export function qualifyReleasedSet(tag, expectedCommit, receiptPath, upgrade = false, schema = false, bom = false, canary = false, candidateManifest = undefined, options = {}) {
  const candidateResume = Boolean(candidateManifest) && !upgrade && schema && !bom && !canary;
  const receipt = (!candidateManifest || candidateResume) && (upgrade || schema || bom || canary) ? json(receiptPath) : qualificationReceipt(tag, expectedCommit);
  if (candidateManifest) {
    assert((upgrade || schema) && !bom && !canary, 'candidate supports adjacent upgrade and schema upgrade only');
    const resolvedManifest = resolve(candidateManifest);
    if (candidateResume) {
      assert.equal(receipt.mode, 'candidate', 'candidate schema upgrade requires a candidate adjacent receipt');
      assert.equal(receipt.candidateManifest, resolvedManifest, 'candidate schema upgrade manifest mismatch');
    } else {
      Object.assign(receipt, { mode: 'candidate', verificationSource: 'candidate, local digest-verified', candidateManifest: resolvedManifest });
    }
  } else {
    assert(!(upgrade && schema), 'released qualification runs --upgrade and --schema-upgrade as separate steps');
    assert.notEqual(receipt.mode, 'candidate', 'released qualification refuses a candidate receipt');
  }
  const applicationsPath = resolve(receiptPath + '.applications');
  if (candidateManifest && upgrade && schema) {
    return Promise.resolve(qualifyReleasedSet(tag, expectedCommit, receiptPath, true, false, false, false, candidateManifest, options))
      .then(() => qualifyReleasedSet(tag, expectedCommit, receiptPath, false, true, false, false, candidateManifest));
  }
  if (canary) {
    const qualified = receipt.result === 'PASS';
    receipt.result = 'FAIL'; receipt.endedAt = null;
    receipt.canary = { result: 'FAIL', startedAt: new Date().toISOString(), upgradeEvidence: ['upgrade', 'schemaUpgrade'] };
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    return (async () => { try {
      assert(qualified && receipt.tag === tag && receipt.tagCommit === expectedCommit && receipt.upgrade?.result === 'PASS' && receipt.schemaUpgrade?.result === 'PASS', 'canary: qualification_incomplete_or_mismatched');
      const bytes = readFileSync(receiptPath + '.bom.json'), bound = JSON.parse(bytes);
      assert.equal(sha256(bytes), receipt.bom.sha256, 'canary: bom_hash_mismatch');
      assert.equal(bound.image.manifestDigest, receipt.image.manifestDigest, 'canary: bom_image_mismatch');
      const { runStarterImageCanary } = await import('../starter-browser-ci.mjs');
      await runStarterImageCanary(join(applicationsPath, '1/application'), receiptPath + '.image.tar', bound.image.manifestDigest, receipt.canary);
      receipt.result = 'PASS';
    } catch (error) { receipt.error = error.message; throw error; }
    finally { receipt.endedAt = receipt.canary.endedAt = new Date().toISOString(); writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n'); } })();
  }
  if (bom) {
    const qualified = receipt.result === 'FAIL';
    receipt.result = 'FAIL'; receipt.endedAt = null; delete receipt.bom; delete receipt.image; delete receipt.sbom;
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    const run = async () => { try {
      assert(qualified && receipt.upgrade?.result === 'PASS' && receipt.schemaUpgrade?.result === 'PASS' && receipt.tag === tag && receipt.tagCommit === expectedCommit, 'release-bom: qualification_incomplete_or_mismatched');
      const application = join(applicationsPath, '1/application');
      receipt.image = { ...buildQualifiedImage(application, expectedCommit, receiptPath + '.image.tar'), publishResult: 'refused', registryReadback: null };
      receipt.sbom = await qualifiedSboms(application, receiptPath + '.image.tar', receipt.image, receipt.packages, receiptPath);
      const bytes = JSON.stringify(generateExactSetReleaseBom(root, application, receipt), null, 2) + '\n';
      writeFileSync(receiptPath + '.bom.json', bytes);
      receipt.bom = { sha256: sha256(bytes) }; receipt.result = 'PASS';
    } catch (error) { receipt.error = error.message; throw error; }
    finally { receipt.endedAt = new Date().toISOString(); writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n'); }
    return receipt; };
    return run();
  }
  if (schema) {
    const started = receipt.result === 'FAIL' && receipt.schemaUpgrade?.result === 'FAIL' && receipt.schemaUpgrade.startedAt;
    assert((receipt.result === 'PASS' || started) && receipt.upgrade?.result === 'PASS' && receipt.tag === tag && receipt.tagCommit === expectedCommit, 'adjacent-set qualification must pass first');
    receipt.result = 'FAIL'; receipt.endedAt = null;
    receipt.schemaUpgrade = { result: 'FAIL', startedAt: receipt.schemaUpgrade?.startedAt ?? new Date().toISOString(), postgresImage: imageReference(readCiImage('test-postgres')) };
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    const run = async () => {
      let admin;
      const database = 'qualification_schema_' + process.pid;
      try {
        assert(env.OPENLUP_QUALIFICATION_DATABASE_URL, 'qualification PostgreSQL connection required');
        assertQualificationToolchain();
        const toApplication = join(applicationsPath, '1/application');
        const pg = loadApplicationPg(toApplication);
        admin = new pg.Pool({ connectionString: env.OPENLUP_QUALIFICATION_DATABASE_URL });
        assert.equal(Math.floor(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) / 10000), 16);
        await admin.query(`CREATE DATABASE ${database}`);
        const url = new URL(env.OPENLUP_QUALIFICATION_DATABASE_URL); url.pathname = '/' + database;
        const proof = await runReleasedPair({ mode: 'released-pair',
          from: { application: join(applicationsPath, 'previous'), identity: receipt.upgrade.from },
          to: { application: toApplication, identity: receipt.upgrade.to },
          database: { connectionString: url.toString() } });
        Object.assign(receipt.schemaUpgrade, proof);
        assert.equal(proof.result, 'PASS', 'released-pair schema compatibility failed');
        // Candidate pre-publish qualification completes here; released qualification seals PASS only after BOM + canary.
        if (candidateManifest) receipt.result = 'PASS';
      } catch (error) { receipt.error = error.message; throw error; }
      finally {
        try { if (admin) { try { await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await admin.end(); } } }
        catch (error) { receipt.result = receipt.schemaUpgrade.result = 'FAIL'; receipt.error = error.message; throw error; }
        finally {
          receipt.endedAt = receipt.schemaUpgrade.endedAt = new Date().toISOString();
          writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
        }
      }
      return receipt;
    };
    return run();
  }
  if (upgrade) {
    assert((candidateManifest || receipt.result === 'PASS') && receipt.tag === tag && receipt.tagCommit === expectedCommit, 'exact-set qualification must pass first');
    receipt.result = 'FAIL'; receipt.endedAt = null;
    receipt.upgrade = { result: 'FAIL', startedAt: new Date().toISOString(), phases: [], checks: [] };
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  }
  const temporary = mkdtempSync(join(tmpdir(), 'openlup-exact-set-'));
  const environment = { ...env, npm_config_cache: join(temporary, 'cache'), npm_config_registry: 'https://registry.npmjs.org', npm_config_fetch_retries: '0' };
  for (const name of ['NODE_PATH', 'NODE_OPTIONS', 'npm_config_node_options', 'NPM_CONFIG_NODE_OPTIONS', 'NODE_TEST_CONTEXT']) delete environment[name];
  const shared = options[publishedPair];
  const slots = availableParallelism();
  console.log('Starter runner slots', slots);
  // Keep command timings out of qualification receipts. Never log arguments or environment values.
  const started = performance.now();
  const timings = new Map();
  let role = upgrade && candidateManifest ? 'snapshot' : 'published';
  const run = (command, args, cwd = root, commandEnv = environment) => {
    const check = { command: [command, ...args], result: 'FAIL' }; (upgrade ? receipt.upgrade.checks : receipt.checks).push(check);
    const start = performance.now();
    try {
      const childEnv = command === 'npm' && args[0] === 'test' && options.starterCompileCache === true
        ? { ...commandEnv, NODE_COMPILE_CACHE: mkdtempSync(join(temporary, 'compile-')) }
        : commandEnv;
      const output = execFileSync(command, args, { cwd, env: childEnv, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      check.result = 'PASS'; return output;
    } finally {
      const task = command === 'npm' ? (args[0] === 'run' ? args[1] : args[0]) : args.includes('browser/dev-loop.proof.ts') ? 'dev-loop' : 'other';
      const label = ['install', 'ci', 'audit', 'test', 'typecheck', 'build', 'dev-loop', 'view'].includes(task) ? task : 'other';
      const key = role + ' ' + label;
      const timing = timings.get(key) ?? { count: 0, ms: 0 };
      timing.count++;
      timing.ms += performance.now() - start;
      timings.set(key, timing);
    }
  };
  function verify() {
    if (!candidateManifest && env.OPENLUP_REGISTRY_READY !== undefined && env.OPENLUP_REGISTRY_READY !== 'true') refuse('published set not visible on npm');
    assertQualificationToolchain(() => run('npm', ['--version']));
    if (upgrade && candidateManifest) {
      // The committed snapshot is compared with a candidate extraction without provider qualification, before any upgrade proof.
      const directory = join(temporary, 'snapshot'); mkdirSync(directory);
      const target = prepareCandidateStarterSnapshot(qualificationReceipt(tag, expectedCommit), directory, run, candidateManifest);
      assertCandidateStarterSnapshot(target.source, target.application, receipt.setVersion, resolve(receiptPath + '.snapshot.json'));
      rmSync(directory, { recursive: true, force: true });
    }
    if (upgrade) {
      role = 'predecessor-selection';
      const versions = json(join(root, 'config/openlup-packages.json')).packages.filter(p => p.publish)
        .map(p => JSON.parse(run('npm', ['view', p.name, 'versions', '--json'])));
      const previous = previousPublishedSet(receipt.setVersion, run('git', ['ls-remote', '--tags', 'origin', 'refs/tags/openlup-core-v*']), versions);
      const previousTag = `openlup-core-v${previous}`;
      run('git', ['fetch', '--no-tags', '--depth=1', 'origin', `refs/tags/${previousTag}:refs/tags/${previousTag}`]);
      const pair = receipt.upgrade;
      pair.from = qualificationReceipt(previousTag, run('git', ['rev-parse', `${previousTag}^{commit}`]).trim());
      pair.to = candidateManifest ? { ...receipt, upgrade: undefined, checks: [] } : qualificationReceipt(tag, expectedCommit);
      const releases = [pair.from, pair.to];
      const trial = candidateManifest && options.parallelStarterTests === true;
      const inputs = releases.map((release, index) => {
        role = index === 0 ? 'previous' : 'fresh';
        const directory = join(temporary, String(index)); mkdirSync(directory);
        const input = prepareReleasedStarter(release, directory, run, index === 1 ? candidateManifest : undefined);
        if (!trial) proveReleasedStarter(release, input, run, environment, undefined, index === 1 && !candidateManifest ? shared?.fresh : undefined);
        return input;
      });
      const applications = inputs.map(input => input.application);
      if (trial) {
        const pending = supportsPairedTests(applications, options, slots) ? [] : undefined;
        console.log('Starter candidate scheduling', pending ? 'paired' : 'serial');
        for (const [index, release] of releases.entries()) {
          role = index === 0 ? 'previous' : 'fresh';
          proveReleasedStarter(release, inputs[index], run, environment, pending);
        }
        if (pending) {
          assert.deepEqual(pending.map(proof => proof.application), applications);
          const start = performance.now();
          return testStarterPair(applications, environment, temporary, pair.checks).finally(() => {
            timings.set('pair wall', { count: 1, ms: performance.now() - start });
          }).then(() => {
            for (const [index, proof] of pending.entries()) {
              role = index === 0 ? 'previous' : 'fresh';
              proof.finish();
            }
            applyUpgrade();
          });
        }
      }
      applyUpgrade();

      function applyUpgrade() {
        const previousApplication = join(temporary, 'previous');
        cpSync(applications[0], previousApplication, { recursive: true });
        pair.from.result = 'PASS'; pair.from.endedAt = new Date().toISOString();
        const care = needsStarterCareUpgrade(applications[0], applications[1]);
        const upgradeApplication = (application, evidence, pristine) => {
          role = pristine ? 'pristine' : 'upgraded';
          const finish = proveDistributionCliConsumer(applications[1], { from: application, to: applications[1],
            fromVersion: previous, toVersion: receipt.setVersion, evidence, pristine });
          // Keep the extracted target lock verified by the extractor and install it after moving declarations.
          assert.deepEqual(readFileSync(join(application, 'package.json')), readFileSync(join(applications[1], 'package.json')), 'file upgrade must move exact dependency declarations');
          writeFileSync(join(application, 'package-lock.json'), readFileSync(join(applications[1], 'package-lock.json')));
          proveReleasedStarter(pair.to, { ...inputs[1], application }, run, environment);
          finish();
          if (care) proveInstalledCareUpgrade(run, application, previousApplication, !pristine);
        };
        if (care) {
          const pristine = join(temporary, 'pristine');
          cpSync(previousApplication, pristine, { recursive: true });
          pair.pristine = { phases: [] };
          upgradeApplication(pristine, pair.pristine, true);
        }
        upgradeApplication(applications[0], pair, false);
        pair.to.result = 'PASS'; pair.to.endedAt = new Date().toISOString();
        pair.result = 'PASS';
      }
    } else {
      const input = prepareReleasedStarter(receipt, temporary, run);
      // Snapshot the managed files before the consumer proof runs in the application.
      if (receipt.extraction?.mode === 'released') retainStarterCarrier(receipt, { ...input, input: join(temporary, 'input') }, resolve(receiptPath + '.starter-carrier'));
      proveReleasedStarter(receipt, input, run, environment, undefined, shared?.published);
      const extracted = input.application;
      receipt.postgresImage = imageReference(readCiImage('install-proof-postgres'));
      const databaseUrl = shared?.databaseUrl ?? env.OPENLUP_QUALIFICATION_DATABASE_URL;
      if (!databaseUrl) refuse('qualification PostgreSQL connection required');
      run(process.execPath, ['--input-type=module', '-e', "import pg from 'pg'; import { env } from 'node:process'; const pool = new pg.Pool({ connectionString: env.OPENLUP_QUALIFICATION_DATABASE_URL }); try { const {rows} = await pool.query('show server_version_num'); if (Math.floor(Number(rows[0].server_version_num) / 10000) !== 17) throw new Error('qualification requires PostgreSQL 17'); } finally { await pool.end(); }"], extracted, { ...environment, OPENLUP_QUALIFICATION_DATABASE_URL: databaseUrl });
    }
  }

  function accept() {
    if (upgrade) {
      rmSync(applicationsPath, { recursive: true, force: true });
      renameSync(temporary, applicationsPath);
    }
    receipt.result = 'PASS';
    return receipt;
  }
  function fail(error) { receipt.error = error.message; throw error; }
  function close() {
    receipt.endedAt = new Date().toISOString();
    if (upgrade) receipt.upgrade.endedAt = receipt.endedAt;
    const elapsed = performance.now() - started;
    mkdirSync(dirname(resolve(receiptPath)), { recursive: true });
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    rmSync(temporary, { recursive: true, force: true });
    let measured = 0;
    for (const [label, { count, ms }] of timings) {
      measured += ms;
      console.log('Starter timing', label, count, Math.round(ms), 'ms');
    }
    console.log('Starter timing total', Math.round(elapsed), 'ms, outside timed calls', Math.round(elapsed - measured), 'ms');
  }
  // Preserve synchronous refusals and wait for both children before sealing or cleaning up.
  let pending;
  try {
    pending = verify();
    if (!pending) return accept();
  } catch (error) { return fail(error); }
  finally { if (!pending) close(); }
  return pending.then(accept).catch(fail).finally(close);
}

const runCandidate = (file, args, cwd = root) => execFileSync(file, args, {
  cwd, env: isolatedConsumerEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});

function validateCandidateLockfile(lock) {
  assert.equal(lock.lockfileVersion, 3);
  assert(lock.packages && typeof lock.packages === 'object' && !Array.isArray(lock.packages));
  const root = lock.packages[''];
  assert(root && typeof root === 'object' && !Array.isArray(root));
}

// A candidate keeps only its application, so its source needs no more than extraction reads.
const candidateSourcePaths = ['config/openlup-packages.json', 'packages/*/package.json', 'examples/neutral-store'];

/** Materialize only the files needed for candidate snapshot comparison, without npm lockfile generation. */
export function prepareCandidateStarterSnapshot(receipt, temporary, run, candidateManifest) {
  const { tagCommit: expectedCommit } = receipt;
  const resolvedRevision = run('git', ['rev-parse', `${expectedCommit}^{commit}`]).trim();
  assert.equal(resolvedRevision, expectedCommit, 'source commit mismatch');
  const archive = join(temporary, 'source.tar'), source = join(temporary, 'source');
  mkdirSync(source);
  run('git', ['archive', '--format=tar', `--output=${archive}`, expectedCommit, ...candidateSourcePaths]);
  run('tar', ['-xf', archive, '-C', source]);
  const starter = join(source, 'examples/neutral-store');
  const config = parsePackagesConfig(readFileSync(join(source, 'config/openlup-packages.json'), 'utf8'));
  for (const { name, directory } of config.packages.filter(entry => entry.publish)) {
    const metadata = JSON.parse(readFileSync(join(source, directory, 'package.json'), 'utf8'));
    assert.equal(metadata.name, name, 'source package name mismatch');
    assert.equal(metadata.version, receipt.setVersion, `${name}: source version mismatch`);
  }
  readCurrentPackManifest(source, candidateManifest, expectedCommit);
  const extracted = join(temporary, 'application');
  run(process.execPath, [join(root, 'examples/neutral-store/extract.mjs'), extracted, '--source', starter,
    '--mode', 'snapshot', '--set-version', receipt.setVersion, '--source-revision', expectedCommit,
    '--manifest', resolve(candidateManifest)]);
  receipt.extraction = JSON.parse(readFileSync(join(extracted, '.starter-origin.json'), 'utf8'));
  return { application: extracted, source };
}

export function prepareStarterCandidate(commit, manifest, scratch, run = runCandidate, role) {
  const labels = role === undefined ? [] : [role];
  const context = { labels };
  site('candidate_workspace', 'workspace_failed', () => mkdirSync(scratch, { recursive: true }), context);
  const packs = site('candidate_manifest', 'manifest_validation_failed',
    () => readCurrentPackManifest(root, manifest, commit), context);
  const receipt = site('candidate_receipt_init', 'candidate_receipt_init_failed',
    () => qualificationReceipt('openlup-core-v' + packs.get('@openlup/core').version, commit), context);
  const { application, packages } = prepareReleasedStarter(receipt, scratch, run, manifest, false,
    { legacy: false, labels, paths: candidateSourcePaths });
  receipt.packages = packages;
  const lockfile = join(application, 'package-lock.json');
  const lockText = site('candidate_extracted_lockfile_read', 'candidate_extracted_lockfile_read',
    () => readFileSync(lockfile, 'utf8'), context);
  const lock = site('candidate_extracted_lockfile_decode', 'candidate_extracted_lockfile_decode', () => JSON.parse(lockText), context);
  site('candidate_extracted_lockfile', 'extracted_lockfile_validation_failed', () => validateCandidateLockfile(lock), context);
  for (const [ordinal, [name, pack]] of [...packs].entries()) {
    site('candidate_extracted_pack_integrity', 'candidate_extracted_pack_integrity',
      () => assert.equal(lock.packages[`node_modules/${name}`]?.integrity, pack.integrity), { labels: [...labels, ordinal] });
  }
  const artifacts = join(application, 'artifacts');
  site('candidate_artifacts_directory', 'candidate_artifacts_directory', () => mkdirSync(artifacts, { recursive: true }), context);
  for (const [ordinal, [name, pack]] of [...packs].entries()) {
    const target = `artifacts/openlup-${name.slice(9)}.tgz`;
    const entry = { labels: [...labels, ordinal] };
    site('candidate_artifact_copy', 'candidate_artifact_copy', () => cpSync(pack.path, join(application, target)), entry);
    site('candidate_artifact_lock_binding', 'candidate_artifact_lock_binding',
      () => { lock.packages[`node_modules/${name}`].resolved = 'file:' + target; }, entry);
  }
  const preparedLock = site('candidate_prepared_lockfile_encode', 'candidate_prepared_lockfile_encode', () => JSON.stringify(lock) + '\n', context);
  site('candidate_prepared_lockfile_write', 'candidate_prepared_lockfile_write', () => writeFileSync(lockfile, preparedLock), context);
  receipt.buildContextLockfileSha256 = site('candidate_prepared_lockfile_hash', 'candidate_prepared_lockfile_hash', () => sha256(preparedLock), context);
  const originText = site('candidate_prepared_origin_encode', 'candidate_prepared_origin_encode', () => JSON.stringify({
    ...receipt.extraction, lockfileSha256: receipt.buildContextLockfileSha256,
  }, null, 2) + '\n', context);
  site('candidate_prepared_origin_write', 'candidate_prepared_origin_write',
    () => writeFileSync(join(application, '.starter-origin.json'), originText), context);
  site('candidate_install', 'npm_install_failed',
    () => run('npm', ['ci', '--ignore-scripts', '--no-audit', '--fund=false'], application), { ...context, exit: true });
  return { application, receipt };
}

export async function qualifyCandidateCanary(commit, manifest, output) {
  assert.equal(runCandidate('git', ['rev-parse', 'HEAD']).trim(), commit, 'candidate checkout mismatch');
  const scratch = mkdtempSync(join(tmpdir(), 'openlup-candidate-image-'));
  let receipt = { mode: 'candidate-canary', tagCommit: commit, canary: { result: 'FAIL' }, result: 'FAIL' };
  try {
    const prepared = prepareStarterCandidate(commit, manifest, scratch);
    Object.assign(receipt, prepared.receipt);
    const archive = join(scratch, 'candidate.oci.tar'), started = performance.now();
    const reference = await pullWithRetry(readCiImage('starter-node'));
    receipt.image = buildQualifiedImage(prepared.application, commit, archive, reference);
    receipt.image.baseReference = reference;
    receipt.image.buildDurationMs = Math.round(performance.now() - started);
    console.log('Candidate starter image build complete', receipt.image.buildDurationMs + ' ms');
    const { runStarterImageCanary } = await import('../starter-browser-ci.mjs');
    await runStarterImageCanary(prepared.application, archive, receipt.image.manifestDigest, receipt.canary, {
      localImage: env.OPENLUP_STARTER_LOCAL_IMAGE,
      pull: () => pullWithRetry(readCiImage('test-postgres')),
    });
    receipt.result = 'PASS';
    console.log('Candidate starter retained image PASS');
  } finally {
    receipt.endedAt = new Date().toISOString();
    try { writeFileSync(output, JSON.stringify(receipt, null, 2) + '\n'); }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  }
}

async function qualifyCandidateOccupied(predecessor, previousManifest, candidate, candidateManifest, port) {
  const failures = new ProofFailures();
  let started;
  const checkedOut = site('candidate_checkout', 'checkout_lookup_failed',
    () => runCandidate('git', ['rev-parse', 'HEAD']).trim(), { exit: true });
  site('candidate_checkout', 'wrong_checkout', () => assert.equal(checkedOut, candidate, 'candidate checkout mismatch'));
  const scratch = site('occupied_workspace', 'occupied_workspace_failed',
    () => mkdtempSync(join(tmpdir(), 'openlup-occupied-upgrade-')));
  try {
    const from = prepareStarterCandidate(predecessor, previousManifest, join(scratch, 'from'), runCandidate, 'from');
    const to = prepareStarterCandidate(candidate, candidateManifest, join(scratch, 'to'), runCandidate, 'to');
    started = await proveStarterRuntimeUpgrade(from.application, to.application, Number(port), true);
  } catch (error) { failures.keep(error); }
  finally {
    failures.attempt(() => site('candidate_cleanup', 'occupied_workspace_remove_failed',
      () => rmSync(scratch, { recursive: true, force: true })));
  }
  failures.finish();
  completeStarterRuntimeProof(started);
}

export function parseQualificationCliArgs(args) {
  const [tag, commit, receipt, mode, fifth, sixth] = args;
  if (tag === '--candidate-canary') {
    if (args.length !== 4) refuse('use --candidate-canary commit manifest receipt');
    return { kind: 'candidate-canary', commit, manifest: receipt, receipt: mode };
  }
  // The occupied arm checks its own arity so the refusal keeps its diagnostic reason.
  if (tag === '--candidate-occupied') return { kind: 'candidate-occupied', params: args.slice(1) };
  if (args.length === 3) {
    return { kind: 'qualify', tag, commit, receipt, upgrade: false, schema: false, bom: false, canary: false, candidateManifest: undefined };
  }
  if (args.length === 4 && mode === '--published-upgrade') return { kind: 'published-upgrade', tag, commit, receipt };
  if (args.length === 4 && ['--upgrade', '--schema-upgrade', '--bom', '--canary'].includes(mode)) {
    return { kind: 'qualify', tag, commit, receipt, upgrade: mode === '--upgrade', schema: mode === '--schema-upgrade', bom: mode === '--bom', canary: mode === '--canary', candidateManifest: undefined };
  }
  if (args.length === 5 && mode === '--candidate') {
    return { kind: 'qualify', tag, commit, receipt, upgrade: true, schema: false, bom: false, canary: false, candidateManifest: fifth };
  }
  if (args.length === 6 && mode === '--candidate' && sixth === '--schema-upgrade') {
    return { kind: 'qualify', tag, commit, receipt, upgrade: true, schema: true, bom: false, canary: false, candidateManifest: fifth };
  }
  if (args.length === 6 && mode === '--schema-upgrade' && fifth === '--candidate') {
    return { kind: 'qualify', tag, commit, receipt, upgrade: false, schema: true, bom: false, canary: false, candidateManifest: sixth };
  }
  refuse('use release-tag full-tag-commit receipt-path');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const parsed = parseQualificationCliArgs(process.argv.slice(2));
  if (parsed.kind === 'published-upgrade') {
    const databaseUrl = env.OPENLUP_QUALIFICATION_DATABASE_URL;
    delete env.OPENLUP_QUALIFICATION_DATABASE_URL;
    const options = { [publishedPair]: { databaseUrl, ...publishedTargetTests() } };
    for (const upgrade of [false, true]) {
      await qualifyReleasedSet(parsed.tag, parsed.commit, parsed.receipt, upgrade, false, false, false, undefined, options);
    }
  } else if (parsed.kind === 'candidate-canary') {
    await qualifyCandidateCanary(parsed.commit, parsed.manifest, parsed.receipt);
  } else if (parsed.kind === 'candidate-occupied') {
    try {
      site('candidate_occupied', 'invalid_arguments', () => assert.equal(parsed.params.length, 5));
      await site('candidate_occupied_entry', 'occupied_entry_invariant',
        () => qualifyCandidateOccupied(...parsed.params));
    } catch (error) {
      if (error instanceof StarterRuntimeProofError) process.stderr.write(error.message + '\n');
      process.exitCode = 1;
    }
  } else {
    // Finish module evaluation before recovery imports this module; incomplete work exits nonzero.
    process.exitCode = 1;
    Promise.resolve(qualifyReleasedSet(parsed.tag, parsed.commit, parsed.receipt, parsed.upgrade, parsed.schema, parsed.bom, parsed.canary, parsed.candidateManifest))
      .then(() => { process.exitCode = 0; }, error => { console.error(error); });
  }
}
