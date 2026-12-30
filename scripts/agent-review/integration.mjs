import { existsSync, readFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { demand } from '../agent-review-decide.mjs';
import { INVENTORY_PATH, MIGRATION_REGISTRIES, inventoryOnlyCurrent, migrationRegistryUnion, reslotRegistryJson } from '../agent-review-derived.mjs';
import { MATURITY_REFERENCE, generatedCarrier, ownerOutputCarrier, runDerivedOutputGenerators, runLandingGenerators, withPredictedTree } from '../agent-review-generators.mjs';
import { REGISTRY_PATHS, registryUnion } from '../agent-review-registry.mjs';
import { isUtcMigrationSlot, MIGRATION_RAILS, migrationIdentity } from '../migration-slots.mjs';
import {
  SHA,
  ancestor,
  blobOid,
  captureCommittedReviewCandidate,
  git,
  integrationParents,
  objectInput,
  pathExists,
  replaceTreeBlobs,
} from './git-candidate.mjs';
import { extractSqlObjects } from './sql-objects.mjs';
import { mergeSqlObjects, sqlObjectsOverlap } from './sql-tokenize.mjs';

const PORTABLE_FORWARD_PATH = /^db\/platform\/migrations\/(\d{14})_([a-z][a-z0-9_]*)\.sql$/u;

async function detectByteIdenticalReslot(cwd, previous, current, prediction) {
  const empty = { changes: [], addBlobs: new Map(), removePaths: new Set(), overlapPaths: new Set() };
  const prAdded = (await git(cwd, 'diff', '--name-only', '--diff-filter=A', '--no-renames', '-z', previous.base, previous.head))
    .split('\0').filter(path => PORTABLE_FORWARD_PATH.test(path)).sort();
  if (!prAdded.length) return empty;
  const missing = [];
  for (const oldPath of prAdded) {
    if (!(await pathExists(cwd, current.tree, oldPath))) missing.push(oldPath);
  }
  if (!missing.length) return empty;
  const predAdded = (await git(cwd, 'diff', '--name-only', '--diff-filter=A', '--no-renames', '-z', prediction, current.tree))
    .split('\0').filter(path => PORTABLE_FORWARD_PATH.test(path));
  demand(predAdded.length === missing.length, 'reslot count differs');
  const mainPaths = (await git(cwd, 'ls-tree', '-r', '--name-only', '-z', current.base, '--', ...MIGRATION_RAILS))
    .split('\0').filter(Boolean);
  const maxMainSlot = mainPaths.map(p => migrationIdentity(p)?.version ?? '').filter(Boolean).sort().at(-1) ?? '00000000000000';
  const movedSqlPaths = (await git(cwd, 'diff', '--name-only', '--no-renames', '-z', previous.base, current.base, '--', ...MIGRATION_RAILS))
    .split('\0').filter(path => path.endsWith('.sql'));
  const movedObjects = { objects: new Set(), tablesMutated: new Set(), tableTargets: new Set(), opaque: false };
  for (const movedPath of movedSqlPaths) {
    const curOid = await blobOid(cwd, current.base, movedPath);
    const prevOid = await blobOid(cwd, previous.base, movedPath);
    if ((await pathExists(cwd, current.base, movedPath)) && !curOid) movedObjects.opaque = true;
    if ((await pathExists(cwd, previous.base, movedPath)) && !prevOid) movedObjects.opaque = true;
    if (curOid) mergeSqlObjects(movedObjects, extractSqlObjects(await git(cwd, 'show', `${current.base}:${movedPath}`)));
    if (prevOid && prevOid !== curOid) mergeSqlObjects(movedObjects, extractSqlObjects(await git(cwd, 'show', `${previous.base}:${movedPath}`)));
  }
  const slugOf = p => PORTABLE_FORWARD_PATH.exec(p)?.[2];
  const bySlug = new Map();
  for (const p of [...predAdded].sort()) {
    const slug = slugOf(p);
    demand(slug, 'invalid reslot target slug');
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(p);
  }
  const changes = [];
  const reslotMap = new Map();
  const addBlobs = new Map();
  const removePaths = new Set();
  const overlapPaths = new Set();
  const sortedMissing = [...missing].sort();
  let lastNewSlot = maxMainSlot;
  for (const oldPath of sortedMissing) {
    const oldId = migrationIdentity(oldPath);
    const targets = bySlug.get(slugOf(oldPath));
    const target = targets?.shift();
    demand(target && target !== oldPath, 'reslot target missing');
    const newId = migrationIdentity(target);
    demand(oldId && newId && isUtcMigrationSlot(newId.version) && newId.version > oldId.version && newId.version > lastNewSlot,
      'reslot target slot must be strictly later valid UTC above main and original slot');
    lastNewSlot = newId.version;
    const oldOid = await blobOid(cwd, previous.head, oldPath);
    const newOid = await blobOid(cwd, current.tree, target);
    demand(oldOid && newOid && oldOid === newOid, 'reslot SQL bytes differ');
    demand(!(await pathExists(cwd, current.base, oldPath)), 'reslot old path exists on main');
    demand(!(await pathExists(cwd, current.base, target)), 'reslot target exists on main');
    const reslotObjects = extractSqlObjects(await git(cwd, 'show', `${current.tree}:${target}`));
    const overlaps = sqlObjectsOverlap(movedObjects, reslotObjects);
    changes.push({ path: oldPath, target });
    reslotMap.set(oldPath, target);
    removePaths.add(oldPath);
    addBlobs.set(target, newOid);
    if (overlaps) overlapPaths.add(target);
    const oldMirror = `packages/platform/sql/${oldPath.split('/').at(-1)}`;
    const newMirror = `packages/platform/sql/${target.split('/').at(-1)}`;
    const oldMirrorOid = await blobOid(cwd, previous.head, oldMirror);
    if (oldMirrorOid) {
      demand(!(await pathExists(cwd, current.tree, oldMirror)), 'old SQL mirror still present');
      demand(!(await pathExists(cwd, current.base, oldMirror)), 'reslot old mirror exists on main');
      demand(!(await pathExists(cwd, current.base, newMirror)), 'reslot target mirror exists on main');
      const newMirrorOid = await blobOid(cwd, current.tree, newMirror);
      demand(newMirrorOid === newOid, 'reslot SQL mirror bytes differ');
      removePaths.add(oldMirror);
      addBlobs.set(newMirror, newMirrorOid);
      if (overlaps) overlapPaths.add(newMirror);
    }
  }
  // Preserve reviewed relative execution order across ALL PR forwards (kept + reslotted).
  const finalVersions = prAdded.map(p => migrationIdentity(reslotMap.get(p) ?? p)?.version ?? '');
  for (let i = 1; i < finalVersions.length; i += 1) {
    demand(finalVersions[i] > finalVersions[i - 1], 'reslot inverted reviewed PR migration order');
  }
  return { changes, addBlobs, removePaths, overlapPaths };
}

export async function proveReviewIntegration(cwd, previous, current, portable = false, { legacy = false, resolvedOwnerOutputs = [], reslotOverlapGuard = true } = {}) {
  const parents = await integrationParents(cwd, current.head);
  demand(parents.length === 2 && parents[0] === previous.head && parents[1] === current.base, 'integration parents differ');
  demand(await ancestor(git, cwd, previous.base, current.base), 'integration base ancestry differs');
  const own = (await captureCommittedReviewCandidate(cwd, previous.base, previous.head)).changedPaths;
  const moved = (await captureCommittedReviewCandidate(cwd, previous.base, current.base)).changedPaths;
  let prediction; let conflicts = [];
  try { prediction = (await git(cwd, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', previous.head, current.base)).split('\0')[0]; }
  catch (error) {
    if (error.code !== 1) throw error;
    const parts = error.stdout.split('\0'); prediction = parts.shift(); conflicts = parts.filter(Boolean);
    demand(conflicts.length > 0, 'integration conflict list missing');
  }
  demand(SHA.test(prediction), 'merge prediction missing'); const replacements = new Map();
  const registryConflicts = conflicts.filter(path => REGISTRY_PATHS.includes(path));
  const registryBaseMatches = registryConflicts.length > 0 && (await git(cwd, 'merge-base', '--all', ...parents)).trim() === previous.base;
  // Git's clean merge stands for every carrier it merged. A conflicting carrier
  // can take the deterministic union of its named arrays from the reviewed
  // merge base. Other carrier resolutions retain their review.
  for (const path of registryBaseMatches ? registryConflicts : []) {
    const blobs = [];
    for (const revision of [previous.base, previous.head, current.base]) {
      if ((await git(cwd, 'ls-tree', revision, '--', path)).trim().startsWith('100644 blob ')) blobs.push(await git(cwd, 'show', `${revision}:${path}`));
    }
    let union; try { union = blobs.length === 3 ? registryUnion(path, ...blobs) : undefined; } catch { union = undefined; }
    if (union !== undefined) replacements.set(path, await objectInput(cwd, ['hash-object', '-w', '--stdin'], union));
  }
  // A union counts only when it is what was committed; any other carrier bytes are reviewed.
  for (const [path, blob] of replacements) {
    if ((await git(cwd, 'ls-tree', current.tree, '--', path)).trim() !== `100644 blob ${blob}\t${path}`) replacements.delete(path);
  }
  if (replacements.size) prediction = await replaceTreeBlobs(cwd, prediction, replacements);
  const oldPrediction = prediction;
  const exactParents = (await git(cwd, 'show', '-s', '--format=%P', current.head)).trim().split(' ');
  const onMain = await ancestor(git, cwd, current.base, 'origin/main');
  let derived = false;
  let reslotOverlapPaths = new Set();
  const provenDerived = new Set();
  // Preserve historical receipt identities; derived proof is selected only by
  // trusted main after this machinery lands. Errors retain the old resolution.
  if (!legacy && exactParents.length === 2 && exactParents[0] === previous.head && exactParents[1] === current.base && onMain) {
    try {
      const read = async (revision, path) => {
        demand((await git(cwd, 'ls-tree', revision, '--', path)).trim().startsWith('100644 blob '), 'derived carrier mode differs');
        return git(cwd, 'show', `${revision}:${path}`);
      };
      const reslot = await detectByteIdenticalReslot(cwd, previous, current, prediction);
      if (!reslotOverlapGuard) reslot.overlapPaths.clear();
      const inventories = await Promise.all([previous.base, previous.head, current.base, current.tree].map(revision => read(revision, INVENTORY_PATH)));
      const currentOnly = inventoryOnlyCurrent(...inventories);
      const inventorySame = inventories.every(source => source === inventories[0]);
      demand(currentOnly || inventorySame, 'historical inventory or envelope differs');
      const derivedBlobs = new Map(reslot.addBlobs);
      if (currentOnly) derivedBlobs.set(INVENTORY_PATH, await objectInput(cwd, ['hash-object', '-w', '--stdin'], inventories[3]));
      for (const path of MIGRATION_REGISTRIES) {
        const inputs = await Promise.all([previous.base, previous.head, current.base].map(revision => read(revision, path)));
        if (reslot.changes.length) inputs[1] = reslotRegistryJson(path, inputs[1], reslot.changes);
        const union = migrationRegistryUnion(path, ...inputs, inventories[3]);
        demand(union === await read(current.tree, path), 'registry union differs');
        derivedBlobs.set(path, await objectInput(cwd, ['hash-object', '-w', '--stdin'], union));
      }
      // Authored catalogue rows still come only from the existing closed union.
      // Its generated command inventory may then be reproduced by the owner.
      const catalogue = REGISTRY_PATHS[0];
      if (conflicts.includes(catalogue) && !replacements.has(catalogue)) {
        demand(registryBaseMatches, 'registry union requires the reviewed merge base');
        const inputs = await Promise.all([previous.base, previous.head, current.base].map(revision => read(revision, catalogue)));
        if (reslot.changes.length) {
          const reslotMirrorChanges = reslot.changes.flatMap(({ path: oldPath, target }) => [
            { path: oldPath, target },
            ...(oldPath.startsWith('db/platform/migrations/') ? [{
              path: `packages/platform/sql/${oldPath.split('/').at(-1)}`,
              target: `packages/platform/sql/${target.split('/').at(-1)}`,
            }] : []),
          ]);
          inputs[1] = reslotRegistryJson(catalogue, inputs[1], reslotMirrorChanges);
        }
        derivedBlobs.set(catalogue, await objectInput(cwd, ['hash-object', '-w', '--stdin'], registryUnion(catalogue, ...inputs)));
      }
      let predicted = await replaceTreeBlobs(cwd, prediction, derivedBlobs, reslot.removePaths);
      const delta = await captureCommittedReviewCandidate(cwd, predicted, current.tree);
      // SQL and modes always retain their mechanical result, including mirrors.
      // A committed conflict-marker blob has no delta from merge-tree. It still
      // needs its own generator proof; another derived carrier proves nothing
      // about that blob. SQL conflicts, including mirrors, never take this lane.
      const ownerPaths = [...new Set([...delta.changedPaths, ...conflicts].filter(ownerOutputCarrier))];
      const trustedPaths = ['scripts/agent-review-generators.mjs', 'scripts/agent-review-session.mjs',
        'scripts/agent-review/coverage.mjs', 'scripts/agent-review/git-candidate.mjs',
        'scripts/agent-review/integration.mjs', 'scripts/agent-review/sql-objects.mjs',
        'scripts/agent-review/sql-tokenize.mjs', 'scripts/agent-review/state.mjs',
        'scripts/packages/package-build.ts', 'scripts/packages/package-manifest-policy.ts',
        'scripts/build-packages-incremental.mjs', 'scripts/settings-catalogue.ts',
        'config/openlup-packages.json', 'package-lock.json',
        ...(ownerPaths.some(path => /\/api\//u.test(path)) ? [
          'packages/core/scripts/api-contract.ts',
          'packages/core/scripts/public-api-config.ts',
        ] : []),
        ...(ownerPaths.includes(MATURITY_REFERENCE) ? [
          'packages/core/scripts/documentation-ast-scan.ts',
          'packages/core/scripts/documentation-contract.ts',
          'packages/core/scripts/documentation-guide-content.ts',
          'packages/core/scripts/documentation-hygiene.ts',
          'packages/core/scripts/documentation-maturity.ts',
          'packages/core/scripts/documentation-regions.ts',
          'packages/core/scripts/documentation-sql-inventory.ts',
          'packages/ui/smoke/neutrality.ts',
        ] : [])];
      const trustedRows = ownerPaths.length ? await Promise.allSettled(trustedPaths.map(async path =>
        [path, await read(current.base, path)])) : [];
      const trusted = Object.fromEntries(trustedRows.filter(row => row.status === 'fulfilled').map(row => row.value));
      const ownerReplayAvailable = existsSync(joinPath(cwd, 'node_modules')) && trustedRows.every(row => row.status === 'fulfilled') &&
        trustedPaths.every(path => readFileSync(joinPath(cwd, path), 'utf8') === trusted[path]);
      const carrierPaths = [...new Set([...delta.changedPaths, ...conflicts].filter(path => generatedCarrier(path) && !path.endsWith('.sql') &&
        !resolvedOwnerOutputs.includes(path) && (ownerReplayAvailable || !ownerOutputCarrier(path)))
        .concat(derivedBlobs.has(REGISTRY_PATHS[0]) ? [REGISTRY_PATHS[0]] : []))];
      if (carrierPaths.length) {
        const outputs = withPredictedTree(cwd, predicted, (root, paths) => {
          runLandingGenerators(root, paths);
          if (carrierPaths.some(ownerOutputCarrier)) withPredictedTree(cwd, current.base, mainRoot =>
            runDerivedOutputGenerators(root, mainRoot, cwd, carrierPaths, trusted));
          return carrierPaths.map(path => [path, readFileSync(joinPath(root, path), 'utf8')]);
        });
        for (const [path, output] of outputs) {
          demand(output === await read(current.tree, path), 'generated bytes differ');
          derivedBlobs.set(path, await objectInput(cwd, ['hash-object', '-w', '--stdin'], output));
        }
      }
      // Exclude semantically overlapping byte-identical re-slotted SQL paths only after
      // generators verify the full projection, so only the overlapping SQL remains unresolved.
      for (const path of reslot.overlapPaths) derivedBlobs.delete(path);
      if (carrierPaths.length || reslot.overlapPaths.size) {
        predicted = await replaceTreeBlobs(cwd, prediction, derivedBlobs, reslot.removePaths);
      }
      derived = predicted !== prediction; prediction = predicted;
      reslotOverlapPaths = reslot.overlapPaths;
      // Publish exemptions only after the complete derivation succeeds. Each
      // replacement above was checked against the committed regular-file blob.
      for (const path of derivedBlobs.keys()) if (!path.endsWith('.sql')) provenDerived.add(path);
    } catch { prediction = oldPrediction; derived = false; reslotOverlapPaths = new Set(); }
  }
  const delta = await captureCommittedReviewCandidate(cwd, prediction, current.tree);
  demand(conflicts.every(path => replacements.has(path) || delta.changedPaths.includes(path) || provenDerived.has(path)), 'integration commits a conflict without resolving it');
  const resolution = delta.changedPaths; const modeChanged = delta.modeChanged;
  const kind = resolution.length ? 'resolution' : derived ? 'derived' : conflicts.length ? 'registry-union' : 'git';
  const reslotOverlap = reslotOverlapPaths.size > 0 && resolution.length > 0 && !modeChanged && resolution.every(path => reslotOverlapPaths.has(path));
  return { kind: portable ? 'portable-' + kind : kind, tree: current.tree, own, moved, ...(derived ? { derived: true } : {}), ...(reslotOverlap ? { reslotOverlap: true } : {}), ...(resolution.length ? { resolution, prediction, modeChanged } : {}) };
}
