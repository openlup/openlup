import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { env } from 'node:process';
import { parseArgs } from 'node:util';
import { refusal } from './installation/refusals.ts';
import { starterRefusals } from './lifecycle-refusals.mjs';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const repository = 'https://github.com/openlup/openlup';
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
  const asset = `${repository}/releases/download/${tag}/starter-snapshot.json`;
  const atTag = `${raw}/${tag}/${path}`, atMain = `${raw}/main/${path}`;
  const pin = pins?.[version];
  if (!pin) refuse('starter_upgrade_carrier_missing', path,
    `No platform digest for ${version}. Expected ${asset} or ${atTag}${backfill ? `, with a backfill at ${atMain}` : ''}.`, recheck);
  const guide = `${raw}/${tag}/examples/neutral-store/AGENTS.template.md`;
  let bytes, rules;
  try {
    bytes = await download(asset, fetcher) ?? await download(atTag, fetcher)
      ?? (backfill ? await download(atMain, fetcher) : undefined);
    rules = (await download(guide, fetcher))?.toString('utf8').match(agentRules)?.[0];
  } catch {
    refuse('starter_upgrade_carrier_missing', path, `Could not read the carrier or agent rules for ${version} at ${asset}, ${atTag} or ${guide}.`, recheck);
  }
  if (!bytes || !rules) refuse('starter_upgrade_carrier_missing', path,
    `Expected ${asset} or ${atTag}${backfill ? `, or the backfill at ${atMain}` : ''}, and the guide at ${guide}.`, recheck);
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
    return { snapshot: { version, files: Object.fromEntries(files), regions: { 'AGENTS.md': rules } }, lock };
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

async function evidence(root, parse, stamp, previousFiles = new Set()) {
  const directory = join(root, verdictDirectory);
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const verdicts = new Map(), files = new Set(), stamped = new Map();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    files.add(entry.name);
    if (previousFiles.has(entry.name)) continue;
    const parsed = parse(await readFile(join(directory, entry.name), 'utf8'));
    if (!parsed.ok) continue;
    const verdict = parsed.verdict;
    if (stamp && (verdict.upgrade?.from !== stamp.from || verdict.upgrade?.to !== stamp.to)) continue;
    stamped.set(entry.name, verdict);
    const key = JSON.stringify([verdict.scenario, verdict.tier, verdict.profile, verdict.channel, verdict.width ?? null]);
    const previous = verdicts.get(key);
    if (!previous || verdict.completedAt > previous.completedAt
      || (verdict.completedAt === previous.completedAt && verdict.runId > previous.runId)) verdicts.set(key, verdict);
  }
  const sheet = await readFile(join(root, sheetName), 'utf8').then(JSON.parse).catch(() => undefined);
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

async function admitProofPaths(root, recheck) {
  for (const [path, directory] of [['.context', true], [verdictDirectory, true], [sheetName, false]]) {
    const stat = await lstat(join(root, path)).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      refuse('starter_upgrade_proof_path', path, 'The upgrade could not inspect the proof output path.', recheck);
    });
    if (!stat) continue;
    if (directory ? !stat.isDirectory() : !stat.isFile())
      refuse('starter_upgrade_proof_path', path, 'The proof output path has an unexpected file type.', recheck);
  }
}

async function judgedFiles(root, tag, tier, evidence) {
  const path = join(root, verdictDirectory, `judged-${tag}.json`);
  const names = await readFile(path, 'utf8').then(JSON.parse).catch(() => undefined);
  return Array.isArray(names) && names.length > 0 && new Set(names).size === names.length
    && names.every(name => {
      const verdict = evidence.stamped.get(name);
      return verdict?.tier === tier && verdict.channel === 'browser_ui';
    });
}

async function proof(root, tier, upgrade, baseline, lifecycle, recheck, candidate) {
  const { from, to } = upgrade;
  const processEnvironment = { ...env, OPENLUP_STOREFRONT_UPGRADE: JSON.stringify({ from, to }) };
  delete processEnvironment.PLAYWRIGHT_JSON_OUTPUT_FILE;
  const node = (argv, capture) => subprocess(root, process.execPath, argv, processEnvironment, capture);
  await admitProofPaths(root, recheck);
  const before = baseline ?? await evidence(root, lifecycle.parseStorefrontVerdict);
  const runs = new Map();
  const prove = (command, proofTier) => {
    const tag = randomUUID();
    runs.set(proofTier, tag);
    return subprocess(root, process.execPath, ['lifecycle.mjs', 'proof', command],
      { ...processEnvironment, OPENLUP_STOREFRONT_UPGRADE_RUN: tag });
  };
  console.log(`Upgrade proof ${from} → ${to} (${upgrade.source}); local evidence only.`);
  if (tier !== 'postgres') console.log('compositions not exercised');
  const phases = [
    ['package install', () => subprocess(root, 'npm', [candidate ? 'ci' : 'install', '--no-audit', '--no-fund'], processEnvironment)],
    ['owned client install', () => node(['client-unit.mjs', 'install'])],
    ['fixture proof', () => prove('fixture', 'fixture_preview')],
    ...(tier === 'postgres' ? [['PostgreSQL proof', () => prove('postgres', 'postgres_sandbox')]] : []),
  ];
  let status = 0;
  try {
    if (candidate) await writeFile(join(root, 'package-lock.json'), candidate.lock);
    for (const [phase, run] of phases) {
      status = run().status ?? 1;
      if (phase === 'package install' && status === 0) {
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
    await admitProofPaths(root, recheck);
    const after = await evidence(root, lifecycle.parseStorefrontVerdict, upgrade, before.files);
    if (!status) for (const [proofTier, tag] of runs) {
      if (await judgedFiles(root, tag, proofTier, after)) continue;
      console.error(`Upgrade proof is missing complete freshly judged verdicts for ${proofTier}. ${recheck}`);
      status = 1;
    }
    if (runs.size && after.verdicts.size) {
      const preview = node(['lifecycle.mjs', 'preview', '--states', '--json'], true);
      if (preview.status === 0) {
        after.sheet = stateWarnings(JSON.parse(preview.stdout), after.verdicts);
        await admitProofPaths(root, recheck);
        await replaceJson(join(root, sheetName), after.sheet, 0o600, 0);
      }
    }
    const compared = { ...before, verdicts: new Map([...before.verdicts].filter(([, verdict]) => runs.has(verdict.tier))) };
    console.log(JSON.stringify(evidenceDiff(compared, after), null, 2));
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
  const record = json(await readFile(originPath));
  const upgrade = record.upgrade;
  const from = upgrade?.to ?? starterVersion;
  const base = flags.root ? `node ${quote(join(launcherRoot, 'lifecycle.mjs'))} upgrade --root ${quote(root)}` : './lifecycle upgrade';
  if (upgrade !== undefined && (!validVersion(upgrade?.from) || !validVersion(upgrade?.to) || upgrade.source !== 'released carrier'))
    refuse('starter_upgrade_survival_missing', originName, 'The recorded starter transition is invalid.');
  if (!validVersion(from)) refuse('starter_upgrade_carrier_missing', originName, 'The store origin does not name a versioned extraction.');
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
  const before = await releasedSnapshot(from, pins, fetcher, true, recheck);
  if (!flags.candidate && from !== to && from.localeCompare(to, 'en', { numeric: true }) > 0)
    refuse('starter_upgrade_arguments_invalid', '--to', `The target ${to} precedes the current starter ${from}.`, recheck);
  const candidate = flags.candidate ? await localCandidate(resolve(flags.candidate), to, recheck) : undefined;
  const after = candidate?.snapshot ?? (from === to ? before : await releasedSnapshot(to, pins, fetcher, false, recheck));
  if (!Object.hasOwn(after.files, 'starter-upgrade.mjs') && (from !== to || flags.rehearse))
    refuse('starter_upgrade_carrier_invalid', 'starter-upgrade.mjs', `The target ${to} does not carry the starter upgrade command.`, recheck);
  const input = platformInput(root, before, after);
  const restore = flags.restore !== undefined ? { path: flags.restore } : flags['restore-line-endings'] ? { lineEndings: true } : undefined;
  const plan = conflictPlan(await lifecycle.planAppUpgrade(restore ? { ...input, restore } : input), input, command);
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
    let result;
    try { result = await lifecycle.applyAppUpgrade(input); }
    catch (error) {
      if (error instanceof lifecycle.AppUpgradeConflictError) throw error;
      refuse('starter_upgrade_apply_failed', root, 'The upgrade could not finish applying the managed files.', retry);
    }
    try {
      const stat = await lstat(originPath);
      if (!stat.isFile()) throw new Error('Origin is no longer a regular file');
      await replaceJson(originPath, { ...record, upgrade: transition }, stat.mode & 0o777);
    } catch {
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
    const retry = `Run \`${command} --rehearse${flags.tier ? ` --tier ${flags.tier}` : ''}\` again.`;
    await admitProofPaths(root, retry);
    return await proof(copy, flags.tier, transition, await evidence(root, lifecycle.parseStorefrontVerdict), lifecycle, retry, candidate);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
