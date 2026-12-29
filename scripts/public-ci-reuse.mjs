// A main push may reuse completed checks of the very same merge-group commit.
// A main merge_group reuses all checks when the exact tested Git tree and base parent match
// with no CI/reuse file edits, or reuses only disjoint heavy lanes when main advanced cleanly
// and the reconstructed tested-tree..checkout-tree diff touches neither CI/reuse files nor that lane's inputs.
// Missing, ambiguous or unavailable evidence means running the normal commands.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { env as processEnvironment } from 'node:process';
import { readSquashSource } from './agent-review-queue-source.mjs';
import { extractSingleZipEntry, ReuseEvidenceError, shortStatus } from './ci-artifact-zip.mjs';
export { extractSingleZipEntry } from './ci-artifact-zip.mjs';
import { REQUIRED_CONTEXTS } from './packages/release-gate.ts';
import { workflowScopeFromPaths } from './ci-test-scope.mjs';

const REPOSITORY = 'openlup/openlup';
const REPOSITORY_ID = 1376035358;
const WORKFLOW = '.github/workflows/published-tree-ci.yml';
const CHECKS = [...REQUIRED_CONTEXTS, 'pgtap'];
const PR_CHECKS = [...REQUIRED_CONTEXTS, 'native-review', 'pgtap'];
const SHA = /^[a-f0-9]{40}$/u;
const MERGE_GROUP_PR_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/main\/pr-(\d+)-[a-f0-9]+$/u;
export const PR_TESTED_TREE_ARTIFACT = 'pr-tested-tree';
export const PR_TESTED_TREE_FILENAME = 'pr-tested-tree.json';
const MAX_ARTIFACT_BYTES = 16 * 1024;
const JOBS_PER_PAGE = 50;

export const SENSITIVE_CI_REUSE_PREFIXES = ['.github/'];
export const SENSITIVE_CI_REUSE_FILES = new Set([
  'scripts/public-ci-reuse.mjs',
  'scripts/agent-review-queue-source.mjs',
  'scripts/ci-artifact-zip.mjs',
  'scripts/ci-test-scope.mjs',
  'scripts/ci-vitest-shard.mjs',
  'scripts/packages/release-gate.ts',
  'scripts/starter-browser-ci.mjs',
  'scripts/public-ci-pgtap.mjs',
  'scripts/public-ci-dependencies.mjs',
  'scripts/public-ci-neutrality.mjs',
]);

const positive = value => Number.isSafeInteger(value) && value > 0;
const repository = value => value?.id === REPOSITORY_ID && value.full_name === REPOSITORY && value.private === false;

const defaultRunGit = (args, cwd = process.cwd(), timeout = 30_000) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });

export function hasSensitiveCiPath(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return true;
  for (const path of changedPaths) {
    if (typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').includes('..') || path.includes('\\')) {
      return true;
    }
    if (SENSITIVE_CI_REUSE_FILES.has(path) || SENSITIVE_CI_REUSE_PREFIXES.some(prefix => path.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

export function writePrTestedTree({
  outputPath,
  eventName,
  event,
  cwd = process.cwd(),
  runGit = args => defaultRunGit(args, cwd),
  onReason = undefined,
}) {
  const skip = reason => {
    onReason?.(reason);
    return false;
  };
  if (eventName !== 'pull_request') return skip(`eventName ${shortStatus(eventName)} is not pull_request`);
  if (!repository(event?.repository)) return skip('untrusted event repository');
  const prNumber = event?.number ?? event?.pull_request?.number;
  const prHeadSha = event?.pull_request?.head?.sha;
  const prBaseSha = event?.pull_request?.base?.sha;
  if (!positive(prNumber)) return skip('invalid pull request number');
  if (!SHA.test(prHeadSha ?? '') || !SHA.test(prBaseSha ?? '')) return skip('invalid pull request head or base SHA');
  if (typeof outputPath !== 'string' || outputPath.length === 0) return skip('missing output path');
  let parentsLine;
  let testedTreeSha;
  try {
    parentsLine = runGit(['rev-list', '--parents', '-n', '1', 'HEAD']).trim();
    testedTreeSha = runGit(['rev-parse', 'HEAD^{tree}']).trim();
  } catch {
    return skip('unable to read git merge commit parents or tree');
  }
  const parents = parentsLine.split(/\s+/u);
  if (parents.length !== 3 || !parents.every(value => SHA.test(value))) {
    return skip('HEAD is not a two-parent pull_request merge commit');
  }
  const [mergeCommitSha, parent1Sha, parent2Sha] = parents;
  if (parent1Sha !== prBaseSha) {
    try {
      runGit(['merge-base', '--is-ancestor', prBaseSha, parent1Sha]);
    } catch {
      return skip('HEAD first parent does not descend from pull request base SHA');
    }
  }
  if (parent2Sha !== prHeadSha) return skip('HEAD second parent does not match pull request head SHA');
  if (!SHA.test(testedTreeSha)) return skip('invalid HEAD tree SHA');
  const record = {
    version: 1,
    repository_id: REPOSITORY_ID,
    repository: REPOSITORY,
    event: 'pull_request',
    pr: prNumber,
    pr_head_sha: prHeadSha,
    pr_base_sha: prBaseSha,
    merge_commit_sha: mergeCommitSha,
    parent1_sha: parent1Sha,
    parent2_sha: parent2Sha,
    tested_tree_sha: testedTreeSha,
  };
  writeFileSync(outputPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return true;
}

export const GITHUB_API_TIMEOUT_MS = 20_000;
// Keep all GitHub API requests and retry backoffs strictly inside reuse-gate's 5-minute job
// timeout so degraded API responses fail closed to reuse=false instead of timing out the job.
export const GITHUB_API_OVERALL_DEADLINE_MS = 120_000;

function createApiGetter(token, fetcher, {
  now = Date.now,
  requestTimeoutMs = GITHUB_API_TIMEOUT_MS,
  deadlineAt = Infinity,
} = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const request = async (path, query) => {
    const remainingMs = deadlineAt - now();
    if (remainingMs <= 0) {
      throw new ReuseEvidenceError('GitHub API overall deadline exceeded', false);
    }
    const perRequestTimeoutMs = Math.max(1, Math.min(requestTimeoutMs, remainingMs));
    let response;
    try {
      const endpoint = path === '/graphql' ? path : `/repos/${REPOSITORY}${path}`;
      response = await fetcher(`https://api.github.com${endpoint}`, {
        headers: query ? { ...headers, 'Content-Type': 'application/json' } : headers,
        ...(query ? { method: 'POST', body: JSON.stringify({ query }) } : {}),
        signal: AbortSignal.timeout(perRequestTimeoutMs),
      });
    } catch (error) {
      const detail = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network error';
      throw new ReuseEvidenceError(`GitHub API ${detail}`, true);
    }
    if (!response.ok) throw new ReuseEvidenceError(`GitHub API HTTP ${response.status}`, true);
    return response;
  };
  return {
    getJson: async (path, query) => {
      const response = await request(path, query);
      try {
        return await response.json();
      } catch {
        throw new ReuseEvidenceError('malformed GitHub API JSON', false);
      }
    },
    getBuffer: async path => {
      const response = await request(path);
      try {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > MAX_ARTIFACT_BYTES * 2) throw new ReuseEvidenceError('artifact download exceeds size limit', false);
        return buffer;
      } catch (error) {
        if (error instanceof ReuseEvidenceError) throw error;
        throw new ReuseEvidenceError('failed reading artifact bytes', true);
      }
    },
  };
}

async function runWithRetries({
  verifyOnce,
  attempts = 3,
  delaysMs = [2000, 5000],
  sleep,
  fail,
  now = Date.now,
  deadlineAt = Infinity,
}) {
  const maxAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
  let lastReason = 'evidence unavailable';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await verifyOnce();
    } catch (error) {
      const retryable = error instanceof ReuseEvidenceError && error.retryable;
      lastReason = error instanceof ReuseEvidenceError ? error.message : 'unexpected verification error';
      if (!retryable || attempt >= maxAttempts) return fail(lastReason);
      const delay = delaysMs[attempt - 1] ?? delaysMs.at(-1) ?? 0;
      const remainingMs = deadlineAt - now();
      if (remainingMs <= 0 || delay >= remainingMs) {
        return fail('GitHub API overall deadline exceeded');
      }
      if (delay > 0) await sleep(delay);
    }
  }
  return fail(lastReason);
}

export async function completedMergeGroup({
  eventName,
  ref,
  sha,
  checkout,
  event,
  token,
  fetcher = fetch,
  attempts = 3,
  delaysMs = [2000, 5000],
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
  requestTimeoutMs = GITHUB_API_TIMEOUT_MS,
  overallDeadlineMs = GITHUB_API_OVERALL_DEADLINE_MS,
  onReason = undefined,
}) {
  const fail = reason => {
    onReason?.(reason);
    return false;
  };
  if (eventName !== 'push') return fail(`eventName ${shortStatus(eventName)} is not push`);
  if (ref !== 'refs/heads/main') return fail(`ref ${shortStatus(ref)} is not refs/heads/main`);
  if (!SHA.test(sha ?? '')) return fail('invalid commit SHA');
  if (sha !== checkout) return fail('checkout SHA does not match push SHA');
  if (!repository(event?.repository)) return fail('untrusted event repository');
  if (event.ref !== ref || event.after !== sha) return fail('event ref or after SHA mismatch');
  if (!token) return fail('missing GitHub token');

  const deadlineAt = now() + overallDeadlineMs;
  const { getJson: get } = createApiGetter(token, fetcher, { now, requestTimeoutMs, deadlineAt });
  const identity = run => positive(run?.id) && positive(run.workflow_id) && positive(run.run_attempt)
    && run.event === 'merge_group' && run.head_sha === sha && run.path === WORKFLOW
    && repository(run.repository) && repository(run.head_repository)
    && typeof run.head_branch === 'string' && run.head_branch.startsWith('gh-readonly-queue/main/');
  const latestRun = async () => {
    const listing = await get(`/actions/workflows/published-tree-ci.yml/runs?event=merge_group&head_sha=${sha}&per_page=100`);
    const runs = listing.workflow_runs;
    if (!Array.isArray(runs) || listing.total_count !== runs.length || runs.length > 100) {
      throw new ReuseEvidenceError('invalid workflow_runs listing', false);
    }
    if (runs.length === 0) throw new ReuseEvidenceError('no merge_group workflow runs found yet', true);
    if (new Set(runs.map(run => run?.id)).size !== runs.length || !runs.every(identity)) {
      throw new ReuseEvidenceError('untrusted or duplicate workflow run metadata', false);
    }
    return runs.reduce((a, b) => a.id > b.id ? a : b);
  };
  const sameSuccess = (expected, observed) => identity(observed)
    && observed.id === expected.id && observed.workflow_id === expected.workflow_id
    && observed.run_attempt === expected.run_attempt && observed.head_branch === expected.head_branch
    && observed.status === 'completed' && observed.conclusion === 'success';
  const verifyOnce = async () => {
    const latest = await latestRun();
    if (latest.status !== 'completed') throw new ReuseEvidenceError(`merge_group run status is ${shortStatus(latest.status)}`, true);
    if (!sameSuccess(latest, latest)) throw new ReuseEvidenceError(`merge_group run conclusion is ${shortStatus(latest.conclusion)}`, false);
    const run = await get(`/actions/runs/${latest.id}`);
    if (!identity(run) || run.id !== latest.id || run.workflow_id !== latest.workflow_id
      || run.run_attempt !== latest.run_attempt || run.head_branch !== latest.head_branch) {
      throw new ReuseEvidenceError('merge_group run identity changed', false);
    }
    if (run.status !== 'completed') throw new ReuseEvidenceError(`merge_group run status is ${shortStatus(run.status)}`, true);
    if (!sameSuccess(latest, run)) throw new ReuseEvidenceError(`merge_group run conclusion is ${shortStatus(run.conclusion)}`, false);
    const result = await get(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    const jobs = result.jobs;
    if (!Array.isArray(jobs) || jobs.length > 100 || result.total_count !== jobs.length
      || !jobs.every(job => positive(job?.id)) || new Set(jobs.map(job => job.id)).size !== jobs.length) {
      throw new ReuseEvidenceError('invalid jobs listing', false);
    }
    for (const name of CHECKS) {
      const matches = jobs.filter(job => job.name === name);
      if (matches.length !== 1) throw new ReuseEvidenceError(`missing or duplicate check ${name}`, false);
      const job = matches[0];
      if (job.head_sha !== sha) throw new ReuseEvidenceError(`check ${name} head_sha mismatch`, false);
      if (job.status !== 'completed') throw new ReuseEvidenceError(`check ${name} status is ${shortStatus(job.status)}`, true);
      const allowed = name === 'pgtap' ? ['success', 'skipped'] : ['success'];
      if (!allowed.includes(job.conclusion)) throw new ReuseEvidenceError(`check ${name} conclusion is ${shortStatus(job.conclusion)}`, false);
    }
    // A rerun can start while the explicitly addressed old jobs remain readable.
    // Revalidate both latest-run selection and attempt after collecting the proof.
    const revalidatedLatest = await latestRun();
    if (!sameSuccess(run, revalidatedLatest)) {
      throw new ReuseEvidenceError(
        'merge_group run superseded during verification',
        revalidatedLatest.status !== 'completed',
      );
    }
    const revalidatedRun = await get(`/actions/runs/${run.id}`);
    if (!sameSuccess(run, revalidatedRun)) {
      throw new ReuseEvidenceError(
        'merge_group run superseded during verification',
        identity(revalidatedRun) && revalidatedRun.status !== 'completed',
      );
    }
    return true;
  };

  return runWithRetries({ verifyOnce, attempts, delaysMs, sleep, fail, now, deadlineAt });
}

export const NO_REUSE_LANES = Object.freeze({
  reuse: false,
  reuse_install_proof: false,
  reuse_install_browser: false,
  reuse_managed_services: false,
  reuse_pgtap: false,
  reuse_blob_s3: false,
});
export const ALL_REUSE_LANES = Object.freeze({
  reuse: true,
  reuse_install_proof: true,
  reuse_install_browser: true,
  reuse_managed_services: true,
  reuse_pgtap: true,
  reuse_blob_s3: true,
});

function parseNameStatusDiff(raw) {
  if (typeof raw !== 'string' || !raw || !raw.endsWith('\0')) return null;
  const tokens = raw.slice(0, -1).split('\0');
  if (tokens.length === 0 || tokens.length % 2 !== 0) return null;
  const paths = [];
  let hasDeletion = false;
  for (let index = 0; index < tokens.length; index += 2) {
    const status = tokens[index];
    const path = tokens[index + 1];
    if (!/^[AMDT]$/u.test(status ?? '') || !path) return null;
    // Treat both deletions (D) and type changes (T, e.g. regular file -> dangling symlink) as deletions.
    if (status === 'D' || status === 'T') hasDeletion = true;
    paths.push(path);
  }
  return { paths, hasDeletion };
}

function laneCompletedInPr(jobs, name, expectedAttempt) {
  const matches = jobs.filter(job => job.name === name);
  const maxAttempt = matches.reduce((attempt, job) => Math.max(attempt, job.run_attempt), 0);
  if (maxAttempt !== expectedAttempt) return false;
  const selected = matches.filter(job => job.run_attempt === maxAttempt);
  if (selected.length !== 1) return false;
  const job = selected[0];
  return job.status === 'completed' && (job.conclusion === 'success' || job.conclusion === 'skipped');
}

function verifySquashTree(runGit, base, source, expected) {
  try {
    // The source is not an ancestor of a squash and may be absent from a full checkout.
    try {
      runGit(['rev-parse', '--verify', '--quiet', `${source}^{commit}`]);
    } catch {
      runGit(['-c', 'transfer.fsckObjects=true', 'fetch', '--no-tags', '--no-write-fetch-head',
        '--no-recurse-submodules', `https://github.com/${REPOSITORY}.git`, source]);
    }
    if (runGit(['merge-tree', '--write-tree', '--no-messages', base, source]).trim() === expected) return;
  } catch { /* Missing objects and conflicts cannot prove the tested tree. */ }
  throw new ReuseEvidenceError('cannot reconstruct the squash group tree from the verified source', false);
}

export async function completedPullRequestLanesForMergeGroup({
  eventName,
  ref,
  sha,
  checkout,
  event,
  token,
  cwd = process.cwd(),
  runGit = (args, timeout) => defaultRunGit(args, cwd, timeout),
  fetcher = fetch,
  attempts = 3,
  delaysMs = [2000, 5000],
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
  requestTimeoutMs = GITHUB_API_TIMEOUT_MS,
  overallDeadlineMs = GITHUB_API_OVERALL_DEADLINE_MS,
  onReason = undefined,
}) {
  const fail = reason => {
    onReason?.(reason);
    return { ...NO_REUSE_LANES };
  };
  if (eventName !== 'merge_group') return fail(`eventName ${shortStatus(eventName)} is not merge_group`);
  if (event?.action !== 'checks_requested') return fail(`merge_group action ${shortStatus(event?.action)} is not checks_requested`);
  if (!repository(event?.repository)) return fail('untrusted event repository');
  const group = event?.merge_group;
  if (group?.base_ref !== 'refs/heads/main') return fail(`merge_group base_ref ${shortStatus(group?.base_ref)} is not refs/heads/main`);
  if (!SHA.test(group?.base_sha ?? '') || !SHA.test(group?.head_sha ?? '')) return fail('invalid merge_group base or head SHA');
  if (group.base_sha === group.head_sha) return fail('merge_group base_sha equals head_sha');
  if (!SHA.test(sha ?? '') || sha !== group.head_sha || sha !== checkout) return fail('checkout or event SHA does not match merge_group head_sha');
  if (ref !== group.head_ref) return fail('event ref does not match merge_group head_ref');
  const refMatch = MERGE_GROUP_PR_REF.exec(group.head_ref ?? '');
  const prNumber = Number(refMatch?.[1]);
  if (!positive(prNumber)) return fail('merge_group head_ref does not identify a single main PR');
  if (!token) return fail('missing GitHub token');

  // Local Git checks fail closed before making any GitHub API calls.
  let diffRaw;
  let parentsLine;
  let checkoutTree;
  try {
    diffRaw = runGit(['diff', '--no-renames', '--name-only', '-z', group.base_sha, 'HEAD', '--']);
    parentsLine = runGit(['rev-list', '--parents', '-n', '1', 'HEAD']).trim();
    checkoutTree = runGit(['rev-parse', 'HEAD^{tree}']).trim();
  } catch {
    return fail('unable to inspect merge_group git diff, parents or tree');
  }
  if (!diffRaw || !diffRaw.endsWith('\0')) return fail('empty or malformed merge_group diff');
  const changedPaths = diffRaw.slice(0, -1).split('\0');
  if (hasSensitiveCiPath(changedPaths)) return fail('merge_group touches CI or reuse control files');
  const parents = parentsLine.split(/\s+/u);
  const squash = parents.length === 2;
  if ((!squash && parents.length !== 3) || !parents.every(value => SHA.test(value))) {
    return fail('merge_group HEAD has invalid parents');
  }
  if (squash && ref !== `refs/heads/gh-readonly-queue/main/pr-${prNumber}-${group.base_sha}`) {
    return fail('squash group ref does not identify this PR and base');
  }
  const [mergeCommitSha, parent1Sha, parent2Sha] = parents;
  if (mergeCommitSha !== sha || parent1Sha !== group.base_sha) {
    return fail('merge_group HEAD parents do not match base_sha');
  }
  if (!SHA.test(checkoutTree)) return fail('invalid merge_group tree SHA');

  const deadlineAt = now() + overallDeadlineMs;
  const { getJson: get, getBuffer } = createApiGetter(token, fetcher, { now, requestTimeoutMs, deadlineAt });
  const graphql = query => get('/graphql', query);
  const proofGit = squash ? args => {
    const remaining = deadlineAt - now();
    if (remaining <= 0) throw new ReuseEvidenceError('GitHub API overall deadline exceeded', false);
    return runGit(args, Math.min(30_000, remaining));
  } : runGit;
  // A transient API retry must not silently switch to a different queue entry.
  let initialSource;
  const verifyOnce = async () => {
    const pr = await get(`/pulls/${prNumber}`);
    if (pr?.number !== prNumber || pr.state !== 'open' || pr.draft !== false || pr.merged === true
      || pr.base?.ref !== 'main' || !SHA.test(pr.head?.sha ?? '')
      || !positive(pr.head?.repo?.id) || typeof pr.head?.ref !== 'string' || pr.head.ref.length === 0) {
      throw new ReuseEvidenceError('live PR is not an open non-draft main candidate', false);
    }
    if (!squash && parent2Sha !== pr.head.sha) {
      throw new ReuseEvidenceError('merge_group second parent does not match live PR head SHA', false);
    }
    const prHeadSha = pr.head.sha;
    const prHeadRepoId = pr.head.repo.id;
    const prHeadBranch = pr.head.ref;
    const verifySource = async () => {
      if (prHeadRepoId !== REPOSITORY_ID) throw new ReuseEvidenceError('squash source repository mismatch', false);
      let observed;
      try {
        observed = await readSquashSource({ group, prNumber, sourceHead: prHeadSha, sourceRef: prHeadBranch,
          checkoutTree, graphql, rules: () => get('/rules/branches/main') });
      } catch (error) {
        if (error instanceof ReuseEvidenceError) throw error;
        throw new ReuseEvidenceError('live squash group source evidence unavailable', false);
      }
      initialSource ??= observed;
      if (!observed || !isDeepStrictEqual(initialSource, observed)) {
        throw new ReuseEvidenceError('squash group source changed during verification', false);
      }
    };
    if (squash) {
      await verifySource();
      verifySquashTree(proofGit, group.base_sha, prHeadSha, checkoutTree);
    }

    const identity = run => positive(run?.id) && positive(run.workflow_id) && positive(run.run_attempt)
      && run.event === 'pull_request' && run.head_sha === prHeadSha && run.path === WORKFLOW
      && repository(run.repository) && run.head_repository?.id === prHeadRepoId
      && run.head_branch === prHeadBranch;
    const latestRun = async () => {
      const listing = await get(`/actions/workflows/published-tree-ci.yml/runs?event=pull_request&head_sha=${prHeadSha}&per_page=100`);
      const runs = listing.workflow_runs;
      if (!Array.isArray(runs) || listing.total_count !== runs.length || runs.length > 100) {
        throw new ReuseEvidenceError('invalid pull_request workflow_runs listing', false);
      }
      if (new Set(runs.map(run => run?.id)).size !== runs.length) {
        throw new ReuseEvidenceError('duplicate pull_request workflow run IDs', false);
      }
      const matching = runs.filter(identity);
      if (matching.length === 0) throw new ReuseEvidenceError('no matching pull_request workflow run found', false);
      return matching.reduce((a, b) => a.id > b.id ? a : b);
    };
    const sameIdentity = (expected, observed) => identity(observed)
      && observed.id === expected.id && observed.workflow_id === expected.workflow_id
      && observed.run_attempt === expected.run_attempt && observed.head_branch === expected.head_branch;
    const sameReusableRun = (expected, observed) => sameIdentity(expected, observed)
      && (observed.status === 'completed'
        ? observed.conclusion === 'success'
        : expected.status === 'in_progress' && observed.status === 'in_progress');

    const latest = await latestRun();
    if (latest.status !== 'completed' && latest.status !== 'in_progress') {
      throw new ReuseEvidenceError(`pull_request run status is ${shortStatus(latest.status)}`, false);
    }
    if (!sameReusableRun(latest, latest)) throw new ReuseEvidenceError(`pull_request run conclusion is ${shortStatus(latest.conclusion)}`, false);
    const run = await get(`/actions/runs/${latest.id}`);
    if (!sameReusableRun(latest, run)) throw new ReuseEvidenceError('pull_request run identity or conclusion changed', false);

    // Partial reruns (e.g. native-review-receipt-rerun) add jobs under a higher run_attempt.
    // Read every attempt and require each required check's latest attempt to succeed.
    const jobs = [];
    let totalJobs;
    for (let page = 1; totalJobs === undefined || jobs.length < totalJobs; page += 1) {
      const result = await get(`/actions/runs/${run.id}/jobs?filter=all&per_page=${JOBS_PER_PAGE}&page=${page}`);
      if (!Array.isArray(result?.jobs) || result.jobs.length > JOBS_PER_PAGE
        || !Number.isSafeInteger(result.total_count) || result.total_count < 0
        || (totalJobs !== undefined && totalJobs !== result.total_count)) {
        throw new ReuseEvidenceError('invalid pull_request jobs listing', false);
      }
      totalJobs = result.total_count;
      if (result.jobs.length !== Math.min(JOBS_PER_PAGE, totalJobs - jobs.length)) {
        throw new ReuseEvidenceError('incomplete pull_request jobs pagination', false);
      }
      jobs.push(...result.jobs);
    }
    if (!jobs.every(job => positive(job?.id) && job.run_id === run.id && job.head_sha === prHeadSha
      && positive(job.run_attempt) && job.run_attempt <= run.run_attempt)
      || new Set(jobs.map(job => job.id)).size !== jobs.length) {
      throw new ReuseEvidenceError('pull_request jobs metadata is invalid or duplicated', false);
    }
    const scopeMatches = jobs.filter(job => job.name === 'scope-gate');
    // pr-tested-tree is a run-scoped artifact uploaded without overwrite; require a single
    // attempt-1 scope-gate so a "Re-run all jobs" attempt cannot pair attempt-2 jobs with an attempt-1 artifact.
    if (scopeMatches.length !== 1 || scopeMatches[0].run_attempt !== 1) {
      throw new ReuseEvidenceError('pull_request check scope-gate must complete uniquely on attempt 1', false);
    }
    const scopeAttempt = 1;
    const scopeJob = scopeMatches[0];
    if (scopeJob.status !== 'completed') throw new ReuseEvidenceError(`pull_request check scope-gate status is ${shortStatus(scopeJob.status)}`, false);
    if (scopeJob.conclusion !== 'success') throw new ReuseEvidenceError(`pull_request check scope-gate conclusion is ${shortStatus(scopeJob.conclusion)}`, false);
    for (const name of PR_CHECKS) {
      const matches = jobs.filter(job => job.name === name);
      const maxAttempt = matches.reduce((attempt, job) => Math.max(attempt, job.run_attempt), 0);
      // Only native-review (which checks out ref: main and is rerun by ci-receipt-rerun) may pass
      // on a different attempt than scope-gate; every tree-bound check must share scope-gate's attempt.
      if (name !== 'native-review' && maxAttempt !== scopeAttempt) {
        throw new ReuseEvidenceError(`pull_request check ${name} run_attempt differs from scope-gate`, false);
      }
      const selected = matches.filter(job => job.run_attempt === maxAttempt);
      if (selected.length !== 1) throw new ReuseEvidenceError(`missing or duplicate pull_request check ${name}`, false);
      const job = selected[0];
      if (job.status !== 'completed') throw new ReuseEvidenceError(`pull_request check ${name} status is ${shortStatus(job.status)}`, false);
      const allowed = name === 'pgtap' ? ['success', 'skipped'] : ['success'];
      if (!allowed.includes(job.conclusion)) {
        throw new ReuseEvidenceError(`pull_request check ${name} conclusion is ${shortStatus(job.conclusion)}`, false);
      }
    }

    // Verify tested tree via the immutable per-run pr-tested-tree artifact.
    const artifactListing = await get(`/actions/runs/${run.id}/artifacts?name=${PR_TESTED_TREE_ARTIFACT}&per_page=100`);
    const artifacts = artifactListing?.artifacts;
    if (!Array.isArray(artifacts) || artifactListing.total_count !== 1 || artifacts.length !== 1) {
      throw new ReuseEvidenceError('missing or duplicate pr-tested-tree artifact', false);
    }
    const artifact = artifacts[0];
    if (!positive(artifact?.id) || artifact.name !== PR_TESTED_TREE_ARTIFACT || artifact.expired !== false
      || !positive(artifact.size_in_bytes) || artifact.size_in_bytes > MAX_ARTIFACT_BYTES) {
      throw new ReuseEvidenceError('pr-tested-tree artifact metadata is invalid or expired', false);
    }
    const zipBuffer = await getBuffer(`/actions/artifacts/${artifact.id}/zip`);
    const payloadText = extractSingleZipEntry(zipBuffer, PR_TESTED_TREE_FILENAME, MAX_ARTIFACT_BYTES);
    let payload;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      throw new ReuseEvidenceError('pr-tested-tree JSON is malformed', false);
    }
    if (payload?.version !== 1
      || payload.repository_id !== REPOSITORY_ID
      || payload.repository !== REPOSITORY
      || payload.event !== 'pull_request'
      || payload.pr !== prNumber
      || payload.pr_head_sha !== prHeadSha
      || payload.parent2_sha !== prHeadSha
      || !SHA.test(payload.pr_base_sha ?? '')
      || !SHA.test(payload.parent1_sha ?? '')
      || !SHA.test(payload.tested_tree_sha ?? '')) {
      throw new ReuseEvidenceError('pr-tested-tree does not match merge_group base_sha, PR head or tree', false);
    }

    let decision;
    let movedReason = null;
    if (payload.parent1_sha === group.base_sha) {
      if (payload.tested_tree_sha !== checkoutTree) {
        throw new ReuseEvidenceError('pr-tested-tree does not match merge_group base_sha, PR head or tree', false);
      }
      if (run.status === 'completed') {
        decision = { ...ALL_REUSE_LANES };
      } else {
        const managedDone = laneCompletedInPr(jobs, 'managed-services', scopeAttempt);
        const blobDone = laneCompletedInPr(jobs, 'blob-s3', scopeAttempt);
        if (managedDone && blobDone) {
          decision = { ...ALL_REUSE_LANES };
        } else {
          decision = {
            reuse: false,
            reuse_install_proof: true,
            reuse_install_browser: true,
            reuse_managed_services: managedDone,
            reuse_pgtap: true,
            reuse_blob_s3: blobDone,
          };
          movedReason = 'pull_request run still in progress; reusing only completed lanes';
        }
      }
    } else {
      // Base moved on main since the PR's green run. Reconstruct the exact PR tested tree via
      // git merge-tree --write-tree, verify it equals payload.tested_tree_sha, and evaluate
      // BOTH parent1_sha..base_sha AND tested_tree_sha..checkoutTree with the fail-closed scope oracle.
      // Diffing the actual tested and merge_group trees prevents 3-way merge rename propagation
      // and merge-base shifts (e.g. stacked PR + revert on main) from bypassing lane invalidation.
      let reconstructedTree;
      let baseDiffRaw;
      let treeDiffRaw;
      try {
        proofGit(['merge-base', '--is-ancestor', payload.parent1_sha, group.base_sha]);
        reconstructedTree = proofGit(['merge-tree', '--write-tree', '--no-messages', payload.parent1_sha, prHeadSha]).trim();
        if (!SHA.test(reconstructedTree) || reconstructedTree !== payload.tested_tree_sha) {
          throw new Error('reconstructed PR tree mismatch');
        }
        baseDiffRaw = proofGit(['diff', '--no-renames', '--name-status', '-z', payload.parent1_sha, group.base_sha, '--']);
        treeDiffRaw = proofGit(['diff', '--no-renames', '--name-status', '-z', payload.tested_tree_sha, checkoutTree, '--']);
      } catch {
        throw new ReuseEvidenceError('pr-tested-tree does not match merge_group base_sha, PR head or tree', false);
      }
      const parsedBaseDiff = parseNameStatusDiff(baseDiffRaw);
      const parsedTreeDiff = parseNameStatusDiff(treeDiffRaw);
      if (!parsedBaseDiff || !parsedTreeDiff) {
        throw new ReuseEvidenceError('unable to parse base or tested-tree diff for partial reuse', false);
      }
      const combinedPaths = [...new Set([...parsedBaseDiff.paths, ...parsedTreeDiff.paths])];
      const combinedHasDeletion = parsedBaseDiff.hasDeletion || parsedTreeDiff.hasDeletion;
      if (hasSensitiveCiPath(combinedPaths)) {
        throw new ReuseEvidenceError('main moved on CI/reuse files since pull_request proof', false);
      }
      const combinedScope = workflowScopeFromPaths(combinedPaths, { hasDeletion: combinedHasDeletion });
      decision = {
        reuse: false,
        reuse_install_proof: !combinedScope.run_install_pack
          && !combinedScope.run_package_gates
          && !combinedScope.run_reference_build
          && !combinedScope.run_install_browser,
        reuse_install_browser: !combinedScope.run_install_browser,
        reuse_managed_services: !combinedScope.run_managed_services && laneCompletedInPr(jobs, 'managed-services', scopeAttempt),
        reuse_pgtap: !combinedScope.run_pgtap,
        reuse_blob_s3: !combinedScope.run_blob_s3 && laneCompletedInPr(jobs, 'blob-s3', scopeAttempt),
      };
      const anyReused = decision.reuse_install_proof
        || decision.reuse_install_browser
        || decision.reuse_managed_services
        || decision.reuse_pgtap
        || decision.reuse_blob_s3;
      movedReason = anyReused
        ? 'base moved on main since pull_request proof; reusing only disjoint lanes'
        : 'base moved on main since pull_request proof; all lanes require re-verification';
    }

    // Run after exact-tree / merge-tree verification so payload.tested_tree_sha is
    // guaranteed to exist in the local Git object store on a fresh merge_group checkout.
    if (payload.pr_base_sha !== payload.parent1_sha) {
      // Main advanced between PR base SHA and pull_request checkout's parent1_sha.
      // Prove pr_base_sha -> parent1_sha is a strict ancestor advance on non-CI paths
      // disjoint from parent1_sha..tested_tree_sha so scope-gate saw a strict superset.
      let driftDiffRaw;
      let prTreeDiffRaw;
      try {
        proofGit(['merge-base', '--is-ancestor', payload.pr_base_sha, payload.parent1_sha]);
        driftDiffRaw = proofGit(['diff', '--no-renames', '--name-status', '-z', payload.pr_base_sha, payload.parent1_sha, '--']);
        prTreeDiffRaw = proofGit(['diff', '--no-renames', '--name-status', '-z', payload.parent1_sha, payload.tested_tree_sha, '--']);
      } catch {
        throw new ReuseEvidenceError('pr-tested-tree does not match merge_group base_sha, PR head or tree', false);
      }
      const parsedDriftDiff = parseNameStatusDiff(driftDiffRaw);
      const parsedPrTreeDiff = parseNameStatusDiff(prTreeDiffRaw);
      if (!parsedDriftDiff || !parsedPrTreeDiff) {
        throw new ReuseEvidenceError('unable to parse base-drift diff for pr-tested-tree verification', false);
      }
      const prTreePathSet = new Set(parsedPrTreeDiff.paths);
      if (parsedDriftDiff.paths.some(path => prTreePathSet.has(path))) {
        throw new ReuseEvidenceError('pr_base_sha..parent1_sha overlaps PR changes; cannot verify scope-gate coverage', false);
      }
      if (parsedDriftDiff.paths.length > 0 && hasSensitiveCiPath(parsedDriftDiff.paths)) {
        throw new ReuseEvidenceError('main moved on CI/reuse files before pull_request checkout', false);
      }
    }

    // Revalidate latest-run selection and attempt after collecting proof (TOCTOU guard).
    const revalidatedLatest = await latestRun();
    if (!sameReusableRun(run, revalidatedLatest)) {
      throw new ReuseEvidenceError('pull_request run superseded during verification', false);
    }
    const revalidatedRun = await get(`/actions/runs/${run.id}`);
    if (!sameReusableRun(run, revalidatedRun)) {
      throw new ReuseEvidenceError('pull_request run superseded during verification', false);
    }
    if (squash) await verifySource();
    if (movedReason) onReason?.(movedReason);
    return decision;
  };

  return runWithRetries({ verifyOnce, attempts, delaysMs, sleep, fail, now, deadlineAt });
}

export async function completedPullRequestForMergeGroup(options) {
  const decision = await completedPullRequestLanesForMergeGroup(options);
  return decision.reuse;
}

export async function resolveReuseLanes(options) {
  if (options?.eventName === 'push') {
    const reuse = await completedMergeGroup(options);
    return reuse ? { ...ALL_REUSE_LANES } : { ...NO_REUSE_LANES };
  }
  if (options?.eventName === 'merge_group') return completedPullRequestLanesForMergeGroup(options);
  options?.onReason?.(`eventName ${shortStatus(options?.eventName)} does not support reuse`);
  return { ...NO_REUSE_LANES };
}

export async function resolveReuseDecision(options) {
  const decision = await resolveReuseLanes(options);
  return decision.reuse;
}

export function reuseDecisionLog(reuse, eventName, reason, lanes = undefined) {
  if (reuse) return `Reusing verified checks for this exact ${eventName} candidate.`;
  const reusedLanes = lanes
    ? [
      ['install-proof', lanes.reuse_install_proof === true],
      ['install-browser', lanes.reuse_install_proof !== true && lanes.reuse_install_browser === true],
      ['managed-services', lanes.reuse_managed_services === true],
      ['pgtap', lanes.reuse_pgtap === true],
      ['blob-s3', lanes.reuse_blob_s3 === true],
    ].filter(([, enabled]) => enabled).map(([lane]) => lane)
    : [];
  const escaped = JSON.stringify(reason).replace(/[\u2028\u2029]/gu, character => character === '\u2028' ? '\\u2028' : '\\u2029');
  if (reusedLanes.length > 0) {
    return `Partial merge-group reuse (${reusedLanes.join(', ')}); running merged-tree checks (${escaped}).`;
  }
  return `Running checks: no complete reuse proof for this candidate (${escaped}).`;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--write-pr-tree') {
    let wrote = false;
    let reason = 'malformed local inputs';
    try {
      wrote = writePrTestedTree({
        outputPath: args[1],
        eventName: processEnvironment.GITHUB_EVENT_NAME,
        event: JSON.parse(readFileSync(processEnvironment.GITHUB_EVENT_PATH, 'utf8')),
        onReason: value => { reason = value; },
      });
    } catch { /* Missing artifact falls back safely to running merge_group checks. */ }
    if (processEnvironment.GITHUB_OUTPUT) appendFileSync(processEnvironment.GITHUB_OUTPUT, `wrote=${wrote}\n`);
    console.log(wrote ? `Recorded pull_request tested tree to ${args[1]}.` : `Skipped pr-tested-tree artifact (${reason}).`);
    return;
  }
  let lanes = { ...NO_REUSE_LANES };
  let reason = 'malformed local inputs';
  try {
    lanes = await resolveReuseLanes({
      eventName: processEnvironment.GITHUB_EVENT_NAME,
      ref: processEnvironment.GITHUB_REF,
      sha: processEnvironment.GITHUB_SHA,
      checkout: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      event: JSON.parse(readFileSync(processEnvironment.GITHUB_EVENT_PATH, 'utf8')),
      token: processEnvironment.GH_TOKEN,
      onReason: value => { reason = value; },
    });
  } catch { /* Ordinary execution is the fallback, including malformed local inputs. */ }
  appendFileSync(
    processEnvironment.GITHUB_OUTPUT,
    [
      `reuse=${lanes.reuse}`,
      `reuse_install_proof=${lanes.reuse_install_proof}`,
      `reuse_install_browser=${lanes.reuse_install_browser}`,
      `reuse_managed_services=${lanes.reuse_managed_services}`,
      `reuse_pgtap=${lanes.reuse_pgtap}`,
      `reuse_blob_s3=${lanes.reuse_blob_s3}`,
      '',
    ].join('\n'),
  );
  console.log(reuseDecisionLog(lanes.reuse, processEnvironment.GITHUB_EVENT_NAME, reason, lanes));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
