import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { env } from 'node:process';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { refusal } from './installation/refusals.ts';
import { starterRefusals } from './lifecycle-refusals.mjs';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const raw = 'https://raw.githubusercontent.com/openlup/openlup';
const registry = 'https://registry.npmjs.org';
const originName = '.starter-origin.json';
const verdictDirectory = '.context/storefront-verdicts';
const sheetName = '.context/storefront-state-sheet.json';
const agentRules = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu;
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const json = bytes => JSON.parse(bytes.toString());
const validVersion = value => typeof value === 'string' && versionPattern.test(value);
const ref = version => `openlup-core-v${version}`;
const carrierPath = version => `examples/neutral-store/release-inputs/${ref(version)}/snapshot.json`;

function refuse(code, path, observed, recheck, fix) {
  const guidance = starterRefusals[code];
  throw refusal(code, path, observed, guidance.cause, fix ?? guidance.fix, recheck ?? guidance.recheck);
}

async function download(url, fetcher) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
  return response.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
}

async function platformPins(version, fetcher) {
  // Read the exact version's published manifest from its integrity-checked npm tarball.
  const metadata = json(await download(`${registry}/@openlup%2fplatform/${version}`, fetcher));
  const tarball = `${registry}/@openlup/platform/-/platform-${version}.tgz`;
  if (metadata.name !== '@openlup/platform' || metadata.version !== version || metadata.dist?.tarball !== tarball)
    throw new Error('Platform package identity differs');
  const bytes = await download(tarball, fetcher);
  if (!bytes || 'sha512-' + createHash('sha512').update(bytes).digest('base64') !== metadata.dist.integrity)
    throw new Error('Platform package integrity differs');
  const result = spawnSync('tar', ['-xzOf', '-', 'package/package.json'], { input: bytes, maxBuffer: 1024 * 1024 });
  const manifest = json(result.stdout);
  if (result.status !== 0 || manifest.name !== metadata.name || manifest.version !== version)
    throw new Error('Platform package manifest differs');
  return manifest.openlupStarterSnapshots;
}

export async function releasedSnapshot(version, pins, fetcher, backfill, recheck) {
  const path = carrierPath(version), tag = ref(version);
  const atTag = `${raw}/${tag}/${path}`, atMain = `${raw}/main/${path}`;
  const locations = backfill ? `${atTag} or its backfill at ${atMain}` : atTag;
  const pin = pins?.[version];
  if (!pin) refuse('starter_upgrade_carrier_missing', path,
    `No platform digest for ${version}. Expected ${locations}.`, recheck);
  const guide = `${raw}/${tag}/examples/neutral-store/AGENTS.template.md`;
  let bytes, rules;
  try {
    bytes = await download(atTag, fetcher) ?? (backfill ? await download(atMain, fetcher) : undefined);
    rules = (await download(guide, fetcher))?.toString('utf8').match(agentRules)?.[0];
  } catch {
    refuse('starter_upgrade_carrier_missing', path, `Could not read the carrier at ${locations} or the agent rules at ${guide}.`, recheck);
  }
  if (!bytes || !rules) refuse('starter_upgrade_carrier_missing', path,
    `Expected the carrier at ${locations} and the guide at ${guide}.`, recheck);
  if (sha256(bytes) !== pin.snapshot || sha256(rules) !== pin.rules)
    refuse('starter_upgrade_carrier_invalid', path, `The snapshot or agent rules for ${version} differ from the platform digest.`, recheck);
  const snapshot = json(bytes);
  if (snapshot.version !== version) refuse('starter_upgrade_carrier_invalid', path, `The snapshot names another version than ${version}.`, recheck);
  return { ...snapshot, regions: { 'AGENTS.md': rules } };
}

async function localCandidate(directory, version, recheck) {
  try {
    directory = await realpath(directory);
    const record = json(await readFile(join(directory, originName)));
    const lock = await readFile(join(directory, 'package-lock.json'));
    if (record.mode !== 'candidate' || record.setVersion !== version || record.lockfileSha256 !== sha256(lock))
      throw new Error('Candidate identity differs');
    const inventory = json(await readFile(join(directory, 'ownership.json')));
    const files = await Promise.all(inventory.managed.filter(path => !inventory.generated.includes(path)).map(async path => {
      const file = resolve(directory, path);
      if (!file.startsWith(directory + sep) || await realpath(file) !== file || !(await lstat(file)).isFile())
        throw new Error('Candidate path is outside the extraction or is not a regular file');
      return [path, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file))];
    }));
    const rules = (await readFile(join(directory, 'AGENTS.md'), 'utf8')).match(agentRules)?.[0];
    if (!rules) throw new Error('Candidate agent rules are missing');
    const manifest = json(await readFile(join(directory, 'package.json')));
    return { snapshot: { version, files: Object.fromEntries(files), regions: { 'AGENTS.md': rules } }, lock, manifest };
  } catch {
    refuse('starter_upgrade_candidate_invalid', directory, `The candidate extraction does not identify a complete local set at ${version}.`, recheck);
  }
}

function readOptions(argv) {
  let selected;
  try {
    const { values, tokens } = parseArgs({ args: argv, options: {
      to: { type: 'string' }, root: { type: 'string' }, tier: { type: 'string' }, candidate: { type: 'string' },
      plan: { type: 'boolean' }, rehearse: { type: 'boolean' }, survival: { type: 'boolean' },
      restore: { type: 'string' }, 'restore-line-endings': { type: 'boolean' },
    }, tokens: true });
    if (new Set(tokens.map(token => token.name)).size === tokens.length) selected = values;
  } catch { /* Report documented usage below. */ }
  if (!selected || (selected.survival ? selected.to !== undefined : !validVersion(selected.to))
    || [selected.plan, selected.rehearse, selected.survival, selected.restore !== undefined, selected['restore-line-endings']].filter(Boolean).length > 1
    || (selected.tier !== undefined && (!['fixture', 'postgres'].includes(selected.tier) || (!selected.rehearse && !selected.survival)))
    || (selected.candidate !== undefined && !selected.rehearse && !selected.plan && selected.restore === undefined && !selected['restore-line-endings']))
    refuse('starter_upgrade_arguments_invalid', 'argv', 'The upgrade options do not identify one supported operation.');
  return selected;
}

function platformInput(root, from, to) {
  // The starter command reconciles files only. The public primitive can also admit an observed SQL ordinal.
  const schema = { min: 0, max: 0 };
  return { root, from: { ...from, schema }, to: { ...to, schema }, schemaVersion: 0 };
}

async function copyStore(root, destination) {
  const generated = new Set(['.git', '.context', 'dist', 'node_modules', 'test-results', 'playwright-report', 'blob-report']);
  const excluded = path => path.split(sep).some(part => generated.has(part) || /^\.env(?:\.|$)/u.test(part))
    || /^artifacts\/(?:identity\.json|openlup-[^/]+\.tgz)$/u.test(path);
  await cp(root, destination, { recursive: true, verbatimSymlinks: true, filter: async source => {
    const path = relative(root, source);
    if (excluded(path)) return false;
    if ((await lstat(source)).isSymbolicLink()) {
      const link = await readlink(source), target = resolve(source, '..', link);
      const resolved = await realpath(source);
      if (link.startsWith(sep) || !target.startsWith(root + sep) || !resolved.startsWith(root + sep)
        || excluded(relative(root, target)) || excluded(relative(root, resolved)))
        refuse('starter_upgrade_copy_failed', path, 'A symlink depends on an absolute, external or excluded path.');
    }
    return true;
  } });
}

const verdictCase = ({ scenario, profile, width }) => JSON.stringify([scenario, profile, width]);

async function evidence(root, parse, recheck, stamp, previousFiles = new Set()) {
  await admitProofPaths(root, recheck);
  const directory = join(root, verdictDirectory);
  const entries = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const verdicts = new Map(), files = new Set(), stamped = new Map();
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const path = join(verdictDirectory, name);
    if (!await admitProofPath(root, path, false, recheck)) continue;
    files.add(name);
    if (previousFiles.has(name)) continue;
    const parsed = parse(await readFile(join(root, path), 'utf8'));
    if (!parsed.ok) continue;
    const verdict = parsed.verdict;
    if (stamp && (verdict.upgrade?.from !== stamp.from || verdict.upgrade?.to !== stamp.to)) continue;
    stamped.set(name, verdict);
    const key = JSON.stringify([verdict.scenario, verdict.tier, verdict.profile, verdict.channel, verdict.width ?? null]);
    const previous = verdicts.get(key);
    if (!previous || verdict.completedAt > previous.completedAt
      || (verdict.completedAt === previous.completedAt && verdict.runId > previous.runId)) verdicts.set(key, verdict);
  }
  const sheet = stamp ? undefined : await readFile(join(root, sheetName), 'utf8').then(JSON.parse).catch(() => undefined);
  return { verdicts, sheet, files, stamped };
}

export function evidenceDiff(before, after) {
  const scenarios = [], findings = [], states = [];
  const findingKey = finding => JSON.stringify([finding.code, finding.run, finding.step, finding.field]);
  const keys = new Set([...before.verdicts.keys(), ...after.verdicts.keys()]);
  for (const key of [...keys].sort((a, b) => a.localeCompare(b))) {
    const verdict = after.verdicts.get(key);
    const prior = before.verdicts.get(key), [scenario, tier, profile, channel, width] = JSON.parse(key);
    const subject = { scenario, tier, profile, channel, width };
    if (prior?.result !== verdict?.result) scenarios.push({ ...subject, from: prior?.result ?? null, to: verdict?.result ?? null });
    const previousFindings = new Set(prior?.findings.map(findingKey));
    for (const finding of verdict?.findings ?? []) if (!previousFindings.has(findingKey(finding)))
      findings.push({ ...subject, ...finding });
  }
  if (Array.isArray(before.sheet) && Array.isArray(after.sheet)) {
    const previous = new Map(before.sheet.map(state => [state.id, new Set(state.warnings)]));
    for (const state of after.sheet) for (const warning of state.warnings ?? []) {
      if (!previous.get(state.id)?.has(warning)) states.push({ id: state.id, warning });
    }
  }
  return { scenarios, findings, states };
}

function subprocess(root, executable, args, environment, capture = false) {
  const result = spawnSync(executable, args, { cwd: root, env: environment, encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (result.error) throw result.error;
  return result;
}

function sellStatus(root, lifecycle) {
  try {
    const { stdout } = subprocess(root, process.execPath, ['lifecycle.mjs', 'verify', '--json'], env, true);
    const line = JSON.parse(stdout)?.storefront?.sellStatus?.summary;
    if (typeof line === 'string') return line;
  } catch { /* The unbuilt target may be unable to supply observations. */ }
  return lifecycle.storefrontSellStatus().summary;
}

function stateWarnings(rows, verdicts) {
  return rows.map(({ id, anchor }) => {
    const warnings = new Set();
    if (anchor) for (const verdict of verdicts.values()) for (const finding of verdict.findings) {
      const step = verdict.steps.find(step => step.index === finding.step && step.run === finding.run);
      if (step?.expectedAnchor === `state:${anchor}` || step?.observedAnchors.includes(`state:${anchor}`)) warnings.add(finding.code);
    }
    return { id, warnings: [...warnings].sort() };
  });
}

async function admitProofPath(root, path, directory, recheck) {
  const stat = await lstat(join(root, path)).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    refuse('starter_upgrade_proof_path', path, 'The upgrade could not inspect the proof output path.', recheck);
  });
  if (stat && (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
    refuse('starter_upgrade_proof_path', path, 'The proof output path has an unexpected file type or is linked.', recheck);
  return stat;
}

async function admitProofPaths(root, recheck) {
  await admitProofPath(root, '.context', true, recheck);
  await admitProofPath(root, verdictDirectory, true, recheck);
  await admitProofPath(root, sheetName, false, recheck);
}

async function judgedVerdicts(root, tag, tier, evidence, expected) {
  const name = `judged-${tag}.json`;
  if (!evidence.files.has(name)) return;
  const names = await readFile(join(root, verdictDirectory, name), 'utf8').then(JSON.parse).catch(() => undefined);
  if (!Array.isArray(names) || !expected.length || names.length !== expected.length) return;
  const remaining = new Set(expected.map(verdictCase));
  const verdicts = new Map();
  for (const name of names) {
    const verdict = evidence.stamped.get(name);
    if (verdict?.tier !== tier || verdict.channel !== 'browser_ui' || !remaining.delete(verdictCase(verdict))) return;
    verdicts.set(name, verdict);
  }
  if (!remaining.size) return verdicts;
}

async function readJsonIfFile(path) {
  const info = await lstat(path).catch(error => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  return info?.isFile() ? json(await readFile(path)) : undefined;
}

function dependencyPinMap(manifest) {
  const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  return Object.fromEntries(sections.map(section => [section, manifest?.[section] ?? {}]));
}

const STARTER_MANAGED_PACKAGES = new Set(['@openlup/core', '@openlup/outbox', '@openlup/platform']);
const MANIFEST_PIN_SECTIONS = ['dependencies', 'devDependencies'];

export async function syncOwnedManifestPackages(root, toVersion) {
  const manifestPath = join(root, 'package.json');
  const current = await readJsonIfFile(manifestPath);
  if (!current || typeof current !== 'object' || Array.isArray(current)) return false;
  let updated = false;
  for (const section of MANIFEST_PIN_SECTIONS) {
    const entries = current[section];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const name of Object.keys(entries)) {
      if (STARTER_MANAGED_PACKAGES.has(name) && entries[name] !== toVersion) {
        entries[name] = toVersion;
        updated = true;
      }
    }
  }
  if (!updated) return false;
  const mode = (await lstat(manifestPath)).mode & 0o777;
  await replaceJson(manifestPath, current, mode, 2);
  return true;
}

export function preservedManagedPaths(plan, ownershipInventory) {
  if (!plan?.files || !ownershipInventory || !Array.isArray(ownershipInventory.managed)) return [];
  const managed = new Set(ownershipInventory.managed);
  const owned = new Set([
    ...(Array.isArray(ownershipInventory.owned) ? ownershipInventory.owned : []),
    'AGENTS.md',
  ]);
  return plan.files
    .filter(entry => entry.action === 'preserved' && managed.has(entry.path) && !owned.has(entry.path))
    .map(entry => entry.path);
}

async function warnPreservedManagedPaths(root, plan) {
  const inventory = await readJsonIfFile(join(root, 'ownership.json')).catch(() => undefined);
  const paths = preservedManagedPaths(plan, inventory);
  if (paths.length) {
    console.error(`Warning: locally edited managed file(s) preserved (upstream unchanged): ${paths.join(', ')}. Move customizations to owned/ before a future upstream change conflicts.`);
  }
}

async function prepareCandidateLock(root, candidate, environment, recheck) {
  const path = join(root, 'package-lock.json');
  const current = await readJsonIfFile(join(root, 'package.json'));
  const selected = json(candidate.lock).packages;
  const invalid = (observed, fix) => refuse('starter_upgrade_candidate_invalid', path, observed, recheck, fix);
  const check = packages => {
    // npm can install an alias at any depth. Some lock records only identify it in the registry URL.
    for (const [entry, record] of Object.entries(packages ?? {})) {
      if (!entry) continue;
      const identity = typeof record?.name === 'string' ? record.name.toLowerCase() : undefined;
      const registryPath = /^https?:\/\//iu.test(record?.resolved)
        ? record.resolved.toLowerCase().replaceAll('%40', '@').replaceAll('%2f', '/') : '';
      for (const name of STARTER_MANAGED_PACKAGES) {
        const key = 'node_modules/' + name;
        if (entry !== key && (entry.endsWith('/' + key) || identity === name || registryPath.includes('/' + name + '/-/')))
          invalid(`Found another copy of ${name} at ${entry}.`,
            'Remove the alias or adjust the store dependency pins to use one copy of each candidate package.');
      }
    }
    for (const name of STARTER_MANAGED_PACKAGES) {
      const key = 'node_modules/' + name;
      const pin = selected?.[key], actual = packages?.[key];
      if (!pin?.resolved?.startsWith('file:/') || pin.version !== candidate.snapshot.version
        || !actual?.resolved?.startsWith('file:') || actual.link || actual.version !== pin.version
        || actual.integrity !== pin.integrity || resolve(root, actual.resolved.slice(5)) !== pin.resolved.slice(5)
        || (actual.name !== undefined && actual.name !== name))
        invalid(`Expected a single local candidate archive for ${name}. Check the store dependency pins.`);
    }
  };
  check(selected);
  for (const name of STARTER_MANAGED_PACKAGES) {
    const pin = selected['node_modules/' + name];
    const bytes = await readFile(pin.resolved.slice(5)).catch(() => undefined);
    if (!bytes || 'sha512-' + createHash('sha512').update(bytes).digest('base64') !== pin.integrity)
      invalid(`The selected ${name} archive is unavailable or differs from its candidate lock.`);
  }
  if (isDeepStrictEqual(dependencyPinMap(current), dependencyPinMap(candidate.manifest))) {
    await writeFile(path, candidate.lock);
  } else {
    // Resolve the store's graph in the rehearsal copy. npm may relativize local tarball paths.
    const lock = await readJsonIfFile(path).catch(() => undefined);
    const store = lock?.packages?.[''];
    if (lock?.lockfileVersion !== 3 || !store || typeof store !== 'object' || Array.isArray(store))
      invalid('Custom dependencies require a readable store lock with a root package.',
        "Restore the store's npm v3 package-lock.json matching its package.json before rehearsing.");
    for (const name of STARTER_MANAGED_PACKAGES) {
      const key = 'node_modules/' + name;
      lock.packages[key] = selected[key];
    }
    await writeFile(path, JSON.stringify(lock));
    if (subprocess(root, 'npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], environment).status !== 0)
      invalid('Could not resolve the store dependencies with these archives. Check the store pins and npm diagnostics.');
    check((await readJsonIfFile(path))?.packages);
  }
  return async () => check((await readJsonIfFile(join(root, 'node_modules/.package-lock.json')))?.packages);
}

async function proof(root, tier, upgrade, baseline, lifecycle, recheck, candidate) {
  const { from, to } = upgrade;
  const processEnvironment = { ...env, OPENLUP_STOREFRONT_UPGRADE: JSON.stringify({ from, to }) };
  delete processEnvironment.PLAYWRIGHT_JSON_OUTPUT_FILE;
  const node = (argv, capture) => subprocess(root, process.execPath, argv, processEnvironment, capture);
  const before = baseline ?? await evidence(root, lifecycle.parseStorefrontVerdict, recheck);
  const runs = new Map();
  const prove = (command, proofTier) => {
    // Load the target's configuration and catalogue from its own working directory.
    const matrix = node(['--input-type=module', '--eval', `
      import { existsSync } from 'node:fs';
      import { argv, cwd } from 'node:process';
      const kit = await import(existsSync('./_managed/browser/storefront-proof-kit.ts')
        ? './_managed/browser/storefront-proof-kit.ts'
        : './browser/storefront-proof-kit.ts');
      console.log(JSON.stringify(await kit.storefrontProofMatrix(cwd(), argv[1])));
    `, proofTier], true);
    if (matrix.status !== 0) {
      console.error(`Upgrade proof could not read the expected verdict matrix for ${proofTier}. ${recheck}`);
      if (matrix.stderr) console.error(matrix.stderr.trimEnd());
      return matrix;
    }
    const tag = randomUUID();
    const expected = JSON.parse(matrix.stdout.trimEnd().split('\n').at(-1));
    runs.set(proofTier, { tag, expected });
    return subprocess(root, process.execPath, ['lifecycle.mjs', 'proof', command],
      { ...processEnvironment, OPENLUP_STOREFRONT_UPGRADE_RUN: tag });
  };
  console.log(`Upgrade proof ${from} → ${to} (${upgrade.source}); local evidence only.`);
  if (tier !== 'postgres') console.log('compositions not exercised');
  const phases = [
    ['package install', () => subprocess(root, 'npm', [candidate ? 'ci' : 'install', '--no-audit', '--no-fund'], processEnvironment)],
    ['owned client install', () => node([existsSync(join(root, '_managed/client-unit.mjs')) ? '_managed/client-unit.mjs' : 'client-unit.mjs', 'install'])],
    ['fixture proof', () => prove('fixture', 'fixture_preview')],
    ...(tier === 'postgres' ? [['PostgreSQL proof', () => prove('postgres', 'postgres_sandbox')]] : []),
  ];
  let status = 0;
  try {
    const checkInstalled = candidate && await prepareCandidateLock(root, candidate, processEnvironment, recheck);
    for (const [phase, run] of phases) {
      status = run().status ?? 1;
      if (phase === 'package install' && status === 0) {
        await checkInstalled?.();
        for (const name of ['core', 'outbox', 'platform']) {
          const manifest = json(await readFile(join(root, `node_modules/@openlup/${name}/package.json`)));
          if (manifest.version !== to) {
            status = 1;
            console.error(`@openlup/${name} installed at ${manifest.version}; the upgrade expects ${to}.`);
          }
        }
      }
      if (status) { console.error(`Upgrade proof stopped during ${phase} (exit ${status}).`); break; }
    }
    const after = await evidence(root, lifecycle.parseStorefrontVerdict, recheck, upgrade, before.files);
    const judged = new Map();
    if (!status) {
      for (const [proofTier, { tag, expected }] of runs) {
        const verdicts = await judgedVerdicts(root, tag, proofTier, after, expected);
        if (verdicts) {
          for (const [name, verdict] of verdicts) judged.set(name, verdict);
          continue;
        }
        console.error(`Upgrade proof is missing complete freshly judged verdicts for ${proofTier}. ${recheck}`);
        status = 1;
      }
    }
    if (!status) {
      const preview = node(['lifecycle.mjs', 'preview', '--states', '--json'], true);
      status = preview.status ?? 1;
      if (status) console.error(`Upgrade proof stopped during state preview (exit ${status}). ${recheck}`);
      else after.sheet = stateWarnings(JSON.parse(preview.stdout), judged);
    }
    const compared = { ...before, verdicts: new Map([...before.verdicts].filter(([, verdict]) => runs.has(verdict.tier))) };
    const diff = evidenceDiff(compared, after);
    if (!status) {
      await admitProofPaths(root, recheck);
      await replaceJson(join(root, sheetName), after.sheet, 0o600, 0);
    }
    console.log(JSON.stringify(diff, null, 2));
    return status;
  } finally { console.log(sellStatus(root, lifecycle)); }
}

function conflictPlan(plan, input, command) {
  return { ...plan, conflicts: plan.conflicts.map(conflict => {
    const { code, path } = conflict;
    const recheck = `Run \`${command} --plan\`.`;
    let restore;
    if (code === 'upgrade_line_endings') restore = '--restore-line-endings';
    if (code === 'upgrade_managed_region_edited' || code === 'upgrade_managed_file_edited' && Object.hasOwn(input.from.files, path))
      restore = `--restore ${quote(path)}`;
    const fix = restore ? `${conflict.fix} Run \`${command} ${restore}\`.` : conflict.fix;
    return fix ? { ...conflict, fix, recheck } : {
      ...conflict, code: 'upgrade_managed_path_obstructed', observed: `${path}: ${conflict.reason}`,
      cause: 'A managed path needs regular files and directories with the exact spelling.',
      fix: 'Move the obstruction without following it and restore the expected predecessor path.', recheck,
    };
  }) };
}

async function replaceJson(path, data, mode, indentation = 2) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', mode);
  try {
    try { await file.writeFile(JSON.stringify(data, null, indentation) + '\n'); }
    finally { await file.close(); }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function starterUpgrade(launcherRoot, argv, loadOrigin, lifecycle, fetcher = fetch) {
  const flags = readOptions(argv), root = await realpath(resolve(flags.root ?? launcherRoot));
  const { starterVersion, record: recordPath } = await loadOrigin(root);
  const originPath = join(root, recordPath);
  if (!(await lstat(originPath)).isFile())
    refuse('starter_origin_unreadable', originPath, 'The upgrade origin must be a regular file in the store.');
  const { pendingUpgrade, ...record } = json(await readFile(originPath));
  const upgrade = record.upgrade;
  const from = upgrade?.to ?? starterVersion;
  const base = flags.root ? `node ${quote(join(launcherRoot, 'lifecycle.mjs'))} upgrade --root ${quote(root)}` : './lifecycle upgrade';
  if (upgrade !== undefined && (!validVersion(upgrade?.from) || !validVersion(upgrade?.to) || upgrade.source !== 'released carrier'))
    refuse('starter_upgrade_survival_missing', originName, 'The recorded starter transition is invalid.');
  if (!validVersion(from)) refuse('starter_upgrade_carrier_missing', originName, 'The store origin does not name a versioned extraction.');
  if (pendingUpgrade !== undefined) {
    if (pendingUpgrade?.from !== from || !validVersion(pendingUpgrade.to)
      || pendingUpgrade.to === from || pendingUpgrade.source !== 'released carrier')
      refuse('starter_origin_invalid', recordPath, 'The pending starter transition is invalid.');
    if (flags.to !== pendingUpgrade.to || flags.candidate)
      refuse('starter_upgrade_pending', recordPath, `The store has a pending upgrade from ${from} to ${pendingUpgrade.to}.`,
        `Run \`${base} --to ${pendingUpgrade.to}\` again.`);
  }
  if (flags.survival) {
    if (!upgrade)
      refuse('starter_upgrade_survival_missing', originName, 'No completed released starter upgrade is recorded.');
    return proof(root, flags.tier, upgrade, undefined, lifecycle,
      `Run \`${base} --survival${flags.tier ? ` --tier ${flags.tier}` : ''}\` again.`);
  }
  const to = flags.to, source = flags.candidate ? 'local candidate' : 'released carrier';
  const command = `${base} --to ${to}${flags.candidate ? ` --candidate ${quote(resolve(flags.candidate))}` : ''}`;
  const recheck = `Run \`${command} --plan\`.`;
  const installed = json(await readFile(join(launcherRoot, 'node_modules/@openlup/platform/package.json')));
  let pins = installed.openlupStarterSnapshots;
  if (!flags.candidate && !pins?.[to]) {
    try { pins = { ...pins, ...await platformPins(to, fetcher) }; } catch { /* The carrier refusal names the expected locations. */ }
  }
  const rawBefore = await releasedSnapshot(from, pins, fetcher, true, recheck);
  if (!flags.candidate && from !== to && from.localeCompare(to, 'en', { numeric: true }) > 0)
    refuse('starter_upgrade_arguments_invalid', '--to', `The target ${to} precedes the current starter ${from}.`, recheck);
  const candidate = flags.candidate ? await localCandidate(resolve(flags.candidate), to, recheck) : undefined;
  const rawAfter = candidate?.snapshot ?? (from === to ? rawBefore : await releasedSnapshot(to, pins, fetcher, false, recheck));
  const isSkeleton = record.profile === 'skeleton';
  const { projectToSkeletonSnapshot } = isSkeleton ? await import('./skeleton-extract.mjs') : { projectToSkeletonSnapshot: s => s };
  const before = isSkeleton ? projectToSkeletonSnapshot(rawBefore) : rawBefore;
  const after = isSkeleton ? projectToSkeletonSnapshot(rawAfter) : rawAfter;
  const upgradeEntry = isSkeleton ? '_managed/starter-upgrade.mjs' : 'starter-upgrade.mjs';
  if (!Object.hasOwn(after.files, upgradeEntry) && (from !== to || flags.rehearse))
    refuse('starter_upgrade_carrier_invalid', upgradeEntry, `The target ${to} does not carry the starter upgrade command.`, recheck);
  const input = platformInput(root, before, after);
  const restore = flags.restore !== undefined ? { path: flags.restore } : flags['restore-line-endings'] ? { lineEndings: true } : undefined;
  const rawPlan = await lifecycle.planAppUpgrade(restore ? { ...input, restore } : input);
  const plan = conflictPlan(rawPlan, input, command);
  await warnPreservedManagedPaths(root, rawPlan);
  if (flags.plan || plan.conflicts.length) {
    console.log(JSON.stringify({ ...plan, source }, null, 2));
    if (flags.rehearse) console.log(sellStatus(root, lifecycle));
    return plan.conflicts.length ? 1 : 0;
  }
  if (restore) {
    console.log(JSON.stringify((await lifecycle.applyAppUpgrade({ ...input, restore })).applied));
    return 0;
  }
  const transition = { from, to, source };
  if (!flags.rehearse) {
    if (from === to) {
      console.log(JSON.stringify({ ...transition, applied: [] }, null, 2));
      return 0;
    }
    const retry = `Run \`${command}\` again.`;
    const updateOrigin = async data => {
      const stat = await lstat(originPath);
      if (!stat.isFile()) throw new Error('Origin is no longer a regular file');
      await replaceJson(originPath, data, stat.mode & 0o777);
    };
    let result;
    try {
      if (!pendingUpgrade) await updateOrigin({ ...record, pendingUpgrade: transition });
      result = await lifecycle.applyAppUpgrade(input);
      if (await syncOwnedManifestPackages(root, to)) result.applied.push('package.json');
    }
    catch (error) {
      if (error instanceof lifecycle.AppUpgradeConflictError) throw error;
      refuse('starter_upgrade_apply_failed', root, 'The upgrade could not finish applying the managed files.', retry);
    }
    try { await updateOrigin({ ...record, upgrade: transition }); }
    catch {
      refuse('starter_upgrade_apply_failed', recordPath, 'The managed files were applied, but the origin update did not finish.', retry);
    }
    console.log(JSON.stringify({ ...transition, applied: result.applied }, null, 2));
    return 0;
  }
  const temporaryParent = await realpath(tmpdir());
  if (temporaryParent === root || temporaryParent.startsWith(root + sep))
    refuse('starter_upgrade_copy_failed', tmpdir(), 'The temporary directory is inside the store.');
  const temporary = await mkdtemp(join(temporaryParent, 'openlup-upgrade-'));
  try {
    const copy = join(temporary, 'store');
    await copyStore(root, copy);
    await lifecycle.applyAppUpgrade({ ...input, root: copy });
    await syncOwnedManifestPackages(copy, to);
    const retry = `Run \`${command} --rehearse${flags.tier ? ` --tier ${flags.tier}` : ''}\` again.`;
    return await proof(copy, flags.tier, transition, await evidence(root, lifecycle.parseStorefrontVerdict, retry), lifecycle, retry, candidate);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
