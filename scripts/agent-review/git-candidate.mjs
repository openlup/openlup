import { execFile, spawn } from 'node:child_process';
import { env as processEnvironment } from 'node:process';
import { promisify } from 'node:util';
import { carryOver, demand, digest, protectedCoveragePath } from '../agent-review-decide.mjs';
import { RULE_SNAPSHOT_REGISTRY_PATHS } from '../agent-review-registry.mjs';

const execute = promisify(execFile);
export const SHA = /^[a-f0-9]{40}$/u;

/** @param {string} cwd @param {...string} args */
export async function git(cwd, ...args) {
  return (await execute('/usr/bin/git', ['--no-replace-objects', '-C', cwd, '-c', 'core.fsmonitor=false', '-c', 'merge.renames=false', '-c', 'merge.directoryRenames=false', '-c', 'merge.conflictStyle=merge', ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, env: { ...processEnvironment, PATH: '/usr/bin:/bin' } })).stdout;
}

/** @param {string} cwd @param {string} base @param {string} head @param {typeof git} [runGit] */
export async function captureCommittedReviewCandidate(cwd, base, head, runGit = git) {
  demand(SHA.test(base) && SHA.test(head), 'base and head must be full commit digests');
  const tree = (await runGit(cwd, 'rev-parse', '--verify', `${head}^{tree}`)).trim();
  const raw = (await runGit(cwd, 'diff', '--raw', '--no-abbrev', '--no-renames', '-z', base, head)).split('\0').filter(Boolean);
  const changedPaths = []; let modeChanged = false;
  for (let index = 0; index < raw.length; index += 2) {
    const modes = /^:(\d{6}) (\d{6}) /u.exec(raw[index]); demand(modes && raw[index + 1], 'unreadable diff');
    changedPaths.push(raw[index + 1]);
    const [oldMode, newMode] = modes.slice(1);
    modeChanged ||= oldMode === '120000' || newMode === '120000' || (oldMode === '000000' ? newMode !== '100644' : newMode === '000000' ? oldMode !== '100644' : oldMode !== newMode);
  }
  return { base, head, tree, changedPaths, modeChanged, clean: true };
}

export async function captureSessionCandidate(cwd, base, { runGit = git, env = processEnvironment } = {}) {
  const head = (await runGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  const forks = (await runGit(cwd, 'merge-base', '--all', head, 'origin/main')).trim().split('\n');
  demand(forks.length === 1 && SHA.test(forks[0]), 'HEAD must have a single fork point with origin/main');
  const pinned = env.OPENLUP_STACK_BASE;
  demand(pinned === undefined || SHA.test(pinned), 'OPENLUP_STACK_BASE must be a full commit digest');
  base ??= pinned ?? forks[0];
  if (pinned) {
    demand(base === pinned, 'stack base changed', 'stale');
    try { await runGit(cwd, 'merge-base', '--is-ancestor', forks[0], base); await runGit(cwd, 'merge-base', '--is-ancestor', base, head); }
    catch { throw new Error('invalid: OPENLUP_STACK_BASE must lie between the fork point and HEAD'); }
  } else demand(base === forks[0], 'fork point changed; prepare again', 'stale');
  const candidate = await captureCommittedReviewCandidate(cwd, base, head, runGit);
  candidate.clean = !(await runGit(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.', ':(exclude).context/scratch')).length;
  return candidate;
}

export async function ancestor(runGit, cwd, base, head) {
  try { await runGit(cwd, 'merge-base', '--is-ancestor', base, head); return true; } catch { return false; }
}

// Normalize lineage evidence only; the candidate/receipt still binds the actual tip.
export async function integrationParents(cwd, head) {
  const [parentLine, tree] = (await git(cwd, 'show', '-s', '--format=%P%n%T', head)).trimEnd().split('\n');
  const parents = parentLine.split(' ').filter(Boolean);
  if (parents.length !== 1) return parents;
  // Pretty-printed %B truncates at NUL; validate the complete raw message instead.
  const commit = await git(cwd, 'cat-file', 'commit', head); const boundary = commit.indexOf('\n\n');
  if (boundary < 0 || commit.includes('\0')) return parents;
  const [subject, ...body] = commit.slice(boundary + 2).trimEnd().split('\n');
  if (!subject?.trim() || body[0] !== '' ||
    !body.some(line => /^OpenLup-Doc-Impact:[ \t]*\S/u.test(line)) ||
    !body.every(line => line === '' || /^(?:OpenLup-Doc-Impact|Signed-off-by):[ \t]*\S[^\r\n]*$/u.test(line))) return parents;
  const [mergeParents, mergeTree] = (await git(cwd, 'show', '-s', '--format=%P%n%T', parents[0])).trim().split('\n');
  const joined = mergeParents.split(' ').filter(Boolean);
  // Do not recurse: two trailer commits, or a trailer on a non-merge, cannot qualify.
  return tree === mergeTree && joined.length === 2 ? joined : parents;
}

// Review evidence binds to the candidate's own change: a clean merge onto a later base keeps it.
export async function carryOverSourceReview(cwd, candidate, group, runGit = git) {
  const baseAncestor = await ancestor(runGit, cwd, candidate.base, group.base);
  let predictedTree;
  if (baseAncestor && candidate.tree !== group.tree) {
    try { predictedTree = (await runGit(cwd, 'merge-tree', '--write-tree', `--merge-base=${candidate.base}`, group.base, candidate.head)).trim(); } catch { predictedTree = null; }
  }
  return carryOver({ reviewedTree: candidate.tree, groupTree: group.tree, baseAncestor, predictedTree });
}

// Source objects are parsed, never imported as candidate modules.
export async function captureReviewRules(cwd, candidate, runGit = git) {
  let source;
  try { source = await runGit(cwd, 'show', `${candidate.base}:scripts/agent-review-decide.mjs`); } catch { return undefined; }
  if (!/^export const REVIEW_RULES_VERSION = 3;$/mu.test(source)) return undefined;
  const snapshot = async revision => {
    const rows = (await runGit(cwd, 'ls-tree', '-rz', '--full-tree', revision)).split('\0').filter(Boolean);
    return digest(rows.filter(row => {
      const path = row.slice(row.indexOf('\t') + 1);
      return protectedCoveragePath(path) && !RULE_SNAPSHOT_REGISTRY_PATHS.includes(path);
    }).sort());
  };
  return { version: 3, base: await snapshot(candidate.base), head: await snapshot(candidate.head) };
}

export async function objectInput(cwd, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/git', ['--no-replace-objects', '-C', cwd, '-c', 'core.fsmonitor=false', ...args],
      { env: { ...processEnvironment, PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = ''; let error = ''; const timer = setTimeout(() => child.kill('SIGTERM'), 30000);
    child.stdout.on('data', bytes => { output += bytes; if (output.length > 16 * 1024 * 1024) child.kill('SIGTERM'); });
    child.stderr.on('data', bytes => { error += bytes; }); child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); if (code === 0) resolve(output.trim()); else reject(new Error(`Git object write refused: ${error}`)); });
    child.stdin.end(input);
  });
}

export async function replaceTreeBlobs(cwd, tree, replacements, removals = new Set()) {
  const rows = (await git(cwd, 'ls-tree', '-z', tree)).split('\0').filter(Boolean);
  const existing = new Map();
  const output = [];
  for (const row of rows) {
    const match = /^(\d{6}) (blob|tree) ([a-f0-9]{40})\t([\s\S]+)$/u.exec(row); demand(match, 'unreadable merge tree');
    const [, mode, type, oid, name] = match;
    existing.set(name, { mode, type, oid });
    if (removals.has(name)) continue;
    let next = replacements.get(name) ?? oid;
    const nestedRep = new Map([...replacements].filter(([path]) => path.startsWith(name + '/')).map(([path, value]) => [path.slice(name.length + 1), value]));
    const nestedRem = new Set([...removals].filter(path => path.startsWith(name + '/')).map(path => path.slice(name.length + 1)));
    if (nestedRep.size || nestedRem.size) { demand(type === 'tree', 'registry parent is not a tree'); next = await replaceTreeBlobs(cwd, oid, nestedRep, nestedRem); }
    output.push(`${mode} ${type} ${next}\t${name}\0`);
  }
  const topAdditions = [...replacements.entries()].filter(([path]) => !path.includes('/') && !existing.has(path));
  for (const [name, oid] of topAdditions) output.push(`100644 blob ${oid}\t${name}\0`);
  const missingNested = [...replacements.keys()].filter(path => path.includes('/') && !existing.has(path.split('/')[0]));
  demand(missingNested.length === 0, 'registry absent from merge tree');
  return objectInput(cwd, ['mktree', '-z'], output.join(''));
}

export async function blobOid(cwd, revision, path) {
  const line = (await git(cwd, 'ls-tree', revision, '--', path)).trim();
  const match = /^100644 blob ([a-f0-9]{40})\t/u.exec(line);
  return match ? match[1] : null;
}

export async function pathExists(cwd, revision, path) {
  return (await git(cwd, 'ls-tree', revision, '--', path)).trim().length > 0;
}
