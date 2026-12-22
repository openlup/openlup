import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { classifyQueuedRun } from './agent-ci-queued-diagnose.ts';
import { EXIT_AWAITING_RECEIPT } from './agent-review-queue.mjs';

const execute = promisify(execFile);
const MAX_EXCERPT_LINES = 15;
const MAX_STDIN_BYTES = 16 * 1024 * 1024;
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'gu');
const ACTIONS_PREFIX = /^(?:[^\t]+\t[^\t]+\t)?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/u;
const FAILURE_MARKER = /\b(?:FAIL|AssertionError|TypeError|ReferenceError|SyntaxError|ERR_[A-Z0-9_]+|Error:|Command failed|Test timed out|timed out|needs_agent_review|toomanyrequests|pull access denied|ECONNRESET|ETIMEDOUT|exit code)\b|##\[error\]|panic:/u;
const TEST_FILE_PATTERN = /(?:^|\s|["'(`])((?:packages\/[a-z0-9-]+\/test|scripts|server|src|tests)\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?::\d+(?::\d+)?)?(?=$|\s|["'`),:])/u;
const DOCKER_OR_REGISTRY_PATTERN = /\b(?:toomanyrequests|pull access denied|connection reset by peer|ECONNRESET|ETIMEDOUT|EAI_AGAIN|error getting credentials|TLS handshake timeout|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|failed to fetch oauth token|i\/o timeout)\b|docker:\s+Error response from daemon|registry\.npmjs\.org[^\n]*(?:429|5\d\d|EAI_AGAIN|ETIMEDOUT|ECONNRESET)/iu;
const TIMEOUT_PATTERN = /\b(?:Test timed out in|timed out waiting|exceeded[^\n]*timeout|VITEST_TIMEOUT|hook timed out|The action[^\n]*has timed out|Operation timed out)\b/iu;
const AWAITING_RECEIPT_PATTERN = /needs_agent_review:\s*no receipt comment yet|\bawaiting_receipt\b|Process completed with exit code 78\b/iu;
const COLLATERAL_CANCEL_PATTERN = /\b(?:roll_back|higher priority waiting request|removed merge-group|orphaned merge-group|superseded by newer merge group)\b/iu;
const RETRY_RECOVERED_PATTERN = /\b(?:passed on retry|succeeded on attempt [2-9]|flaky test recovered)\b/iu;

export type CiFailureClass =
  | 'github_actions_runner_queue_stuck'
  | 'awaiting_review_receipt'
  | 'flaky_test_recovered'
  | 'test_timeout_budget_exceeded'
  | 'docker_or_registry_transient'
  | 'merge_queue_collateral_cancelled'
  | 'deterministic_failure';

export interface CiJobInput {
  databaseId?: number;
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  runAttempt?: number;
  run_attempt?: number;
  exitCode?: number | null;
  steps?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
  log?: string;
}

export interface CiRunInput extends Record<string, unknown> {
  databaseId?: number;
  id?: number;
  workflowName?: string;
  event?: string;
  headBranch?: string;
  headSha?: string;
  prNumber?: number;
  createdAt?: string;
  status?: string;
  conclusion?: string | null;
  runAttempt?: number;
  run_attempt?: number;
  removalReason?: string;
  superseded?: boolean;
  jobs?: CiJobInput[];
  log?: string;
  attempts?: Array<{ attempt: number; conclusion?: string | null }>;
}

export interface CiDiagnosis {
  classification: CiFailureClass;
  reason: string;
  action: string;
  localRepro: string;
  excerpt: string[];
  run: {
    id: number | null;
    workflowName: string | null;
    headSha: string | null;
    status: string | null;
    conclusion: string | null;
  };
  job: {
    id: number | null;
    name: string | null;
    status: string | null;
    conclusion: string | null;
  } | null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function cleanLogLine(line: string): string {
  return line
    .replaceAll('\r', '')
    .replace(ANSI_ESCAPE, '')
    .replace(ACTIONS_PREFIX, '')
    .replace(/^##\[(?:end)?group\].*$/u, '')
    .trimEnd();
}

export function extractFailureExcerpt(rawLog: string, maxLines = MAX_EXCERPT_LINES): string[] {
  if (!rawLog) return [];
  const cap = Math.max(1, Math.min(MAX_EXCERPT_LINES, maxLines));
  const lines = rawLog.split('\n').map(cleanLogLine).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];
  const markerIndex = lines.findIndex((line) => FAILURE_MARKER.test(line));
  if (markerIndex < 0) return lines.slice(-cap);
  const start = Math.max(0, markerIndex - 2);
  return lines.slice(start, start + cap);
}

function isFailureConclusion(item: { conclusion?: string | null }): boolean {
  return item.conclusion === 'failure' || item.conclusion === 'timed_out';
}

function jobAttempt(job: CiJobInput): number {
  return job.runAttempt ?? job.run_attempt ?? 1;
}

function getLatestJobs(jobs: CiJobInput[]): CiJobInput[] {
  const byName = new Map<string, CiJobInput>();
  const unnamed: CiJobInput[] = [];
  for (const job of jobs) {
    if (typeof job.name !== 'string' || job.name.length === 0) {
      unnamed.push(job);
      continue;
    }
    const prev = byName.get(job.name);
    if (!prev || jobAttempt(job) >= jobAttempt(prev)) byName.set(job.name, job);
  }
  return [...byName.values(), ...unnamed];
}

function isAwaitingReceiptJob(job: CiJobInput): boolean {
  return job.name === 'native-review' && (job.exitCode === EXIT_AWAITING_RECEIPT || AWAITING_RECEIPT_PATTERN.test(job.log ?? ''));
}

function pickFailingJob(latestJobs: CiJobInput[]): CiJobInput | null {
  const failing = latestJobs.filter(isFailureConclusion);
  return failing.find((job) => !isAwaitingReceiptJob(job)) ?? failing[0] ?? latestJobs.find((job) => job.conclusion === 'cancelled') ?? latestJobs[0] ?? null;
}

function hasRecoveredRetry(run: CiRunInput, jobs: CiJobInput[], activeFailingJobs: CiJobInput[], logText: string): boolean {
  if (activeFailingJobs.length > 0 || run.conclusion !== 'success') return false;
  const attempts = Array.isArray(run.attempts) ? run.attempts : [];
  if (attempts.length >= 2) {
    const sorted = [...attempts].sort((a, b) => a.attempt - b.attempt);
    if (sorted.slice(0, -1).some(isFailureConclusion) && sorted.at(-1)?.conclusion === 'success') return true;
  }
  const byName = new Map<string, CiJobInput[]>();
  for (const job of jobs) {
    if (typeof job.name !== 'string' || job.name.length === 0) continue;
    byName.set(job.name, [...(byName.get(job.name) ?? []), job]);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((a, b) => jobAttempt(a) - jobAttempt(b));
    if (ordered.slice(0, -1).some(isFailureConclusion) && ordered.at(-1)?.conclusion === 'success') return true;
  }
  return RETRY_RECOVERED_PATTERN.test(logText);
}

export function suggestLocalRepro(
  classification: CiFailureClass,
  jobName: string | null,
  rawLog: string,
  prNumber: number | null,
): string {
  if (classification === 'awaiting_review_receipt') {
    return prNumber ? `node scripts/agent-review-session.mjs receipt ${prNumber}` : 'node scripts/agent-review-session.mjs receipt <PR>';
  }
  const cleanedLog = rawLog.split('\n').map(cleanLogLine).join('\n');
  const testMatch = TEST_FILE_PATTERN.exec(cleanedLog);
  if (testMatch?.[1]) {
    const file = testMatch[1];
    return file.startsWith('tests/postgres/') || file.startsWith('server/adapters/s3/')
      ? `npm run test:hosted -- ${file}`
      : `node scripts/run-vitest.mjs run ${file}`;
  }
  const name = jobName ?? '';
  if (name === 'typecheck') return 'npm run lint && npm run oss:published-tree -- --typecheck';
  if (name === 'dco') return 'npm run check:dco-signoff -- --pr-body';
  if (name === 'gitleaks') return 'gitleaks detect --source . --verbose';
  if (name === 'self-check') return 'npm run oss:published-tree -- --policy && npm run oss:published-tree -- --inventory';
  if (name === 'native-review') return 'node scripts/agent-review-queue.mjs wait';
  if (name === 'install-pack') return 'npm run packages:check -- --cold';
  if (name === 'pgtap') return 'node scripts/public-ci-pgtap.mjs';
  if (name === 'managed-services') return 'node scripts/public-ci-managed-services.mjs';
  if (name === 'blob-s3') return 'npm run test:hosted -- server/adapters/s3/objectStorageConformance.test.ts';
  if (name === 'test' || name.startsWith('test-full-shard (')) return 'node scripts/run-vitest.mjs run';
  return 'npm run preflight -- --affected';
}

function buildDiagnosis(
  run: CiRunInput,
  job: CiJobInput | null,
  classification: CiFailureClass,
  reason: string,
  action: string,
  rawLog: string,
): CiDiagnosis {
  const prNumber = asNumber(run.prNumber);
  const jobName = asString(job?.name);
  return {
    classification,
    reason,
    action,
    localRepro: suggestLocalRepro(classification, jobName, rawLog, prNumber),
    excerpt: extractFailureExcerpt(rawLog, MAX_EXCERPT_LINES),
    run: {
      id: asNumber(run.databaseId ?? run.id),
      workflowName: asString(run.workflowName),
      headSha: asString(run.headSha),
      status: asString(run.status),
      conclusion: asString(run.conclusion),
    },
    job: job ? {
      id: asNumber(job.databaseId ?? job.id),
      name: jobName,
      status: asString(job.status),
      conclusion: asString(job.conclusion),
    } : null,
  };
}

export function diagnoseCiRun(run: CiRunInput, nowMs = Date.now()): CiDiagnosis {
  const jobs = Array.isArray(run.jobs) ? run.jobs : [];
  const latestJobs = getLatestJobs(jobs);
  const projectedRun = { ...run, jobs: latestJobs };
  const activeFailingJobs = latestJobs.filter(isFailureConclusion);
  const failingJob = pickFailingJob(latestJobs);
  const rawLog = [failingJob?.log, run.log].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n');
  const isMergeGroup = run.event === 'merge_group' || (typeof run.headBranch === 'string' && run.headBranch.startsWith('gh-readonly-queue/'));
  const explicitCollateral = isMergeGroup
    && (run.conclusion === 'cancelled' || failingJob?.conclusion === 'cancelled')
    && (run.removalReason === 'roll_back' || run.superseded === true || COLLATERAL_CANCEL_PATTERN.test(rawLog));

  if (explicitCollateral) {
    return buildDiagnosis(
      run, failingJob, 'merge_queue_collateral_cancelled',
      'The merge-group run was cancelled due to a queue rollback or superseding group.',
      'No code change is needed; inspect the leading failed group in the merge queue and re-arm once main clears.',
      rawLog,
    );
  }

  if (isMergeGroup && (run.conclusion === 'cancelled' || failingJob?.conclusion === 'cancelled') && activeFailingJobs.length === 0) {
    return buildDiagnosis(
      run, failingJob, 'merge_queue_collateral_cancelled',
      'The merge-group run was cancelled while queued in GitHub merge queue.',
      'Verify whether an earlier queue group evicted or superseded this group before re-arming.',
      rawLog,
    );
  }

  const queued = run.conclusion !== 'success' && activeFailingJobs.length === 0 && !isFailureConclusion(run)
    ? classifyQueuedRun(projectedRun, nowMs)
    : null;
  if (queued) {
    const queuedJob = (queued.job.id !== undefined
      ? latestJobs.find((item) => (item.databaseId ?? item.id) === queued.job.id)
      : undefined)
      ?? (typeof queued.job.name === 'string' && queued.job.name.length > 0
        ? latestJobs.find((item) => item.name === queued.job.name)
        : undefined)
      ?? failingJob;
    return buildDiagnosis(run, queuedJob, 'github_actions_runner_queue_stuck', queued.reason, queued.action, rawLog);
  }

  const onlyNativeReviewFailed = activeFailingJobs.length === 1 && activeFailingJobs[0]?.name === 'native-review';
  const awaitingReceipt = onlyNativeReviewFailed
    && (activeFailingJobs[0].exitCode === EXIT_AWAITING_RECEIPT || AWAITING_RECEIPT_PATTERN.test(rawLog));
  if (awaitingReceipt) {
    return buildDiagnosis(
      run, failingJob, 'awaiting_review_receipt',
      'native-review exited 78 because no current-head review receipt comment was posted yet.',
      'Post the current review receipt comment; Native Review Receipt Rerun will rerun native-review automatically when it is the only failed job.',
      rawLog,
    );
  }

  if (hasRecoveredRetry(run, jobs, activeFailingJobs, rawLog)) {
    return buildDiagnosis(
      run, failingJob, 'flaky_test_recovered',
      'A prior failed or timed-out attempt recovered with a passing later attempt.',
      'Treat the run as green for this head, and record the flaking test for stability follow-up if it recurs.',
      rawLog,
    );
  }

  if (failingJob?.conclusion === 'timed_out' || run.conclusion === 'timed_out' || TIMEOUT_PATTERN.test(rawLog)) {
    return buildDiagnosis(
      run, failingJob, 'test_timeout_budget_exceeded',
      'A job or test exceeded its timeout budget.',
      'Reproduce locally with the command below; inspect slow waits, hangs, or oversized shard work before retrying.',
      rawLog,
    );
  }

  if (DOCKER_OR_REGISTRY_PATTERN.test(rawLog)) {
    return buildDiagnosis(
      run, failingJob, 'docker_or_registry_transient',
      'Logs indicate a transient Docker daemon, image pull, or npm registry error.',
      'Rerun the failed job once without editing product code; escalate if the same infrastructure error repeats.',
      rawLog,
    );
  }

  return buildDiagnosis(
    run, failingJob, 'deterministic_failure',
    'The failing job did not match a known transient, timeout, receipt-wait, or queue-cancellation signature.',
    'Reproduce locally with the command below and inspect the excerpt to fix the root cause.',
    rawLog,
  );
}

export function formatDiagnosis(diagnosis: CiDiagnosis): string {
  const lines = [
    `Classification: ${diagnosis.classification}`,
    `Reason: ${diagnosis.reason}`,
    `Action: ${diagnosis.action}`,
    `Local repro: ${diagnosis.localRepro}`,
  ];
  if (diagnosis.run.id !== null) lines.push(`Run: ${diagnosis.run.id}${diagnosis.run.workflowName ? ` (${diagnosis.run.workflowName})` : ''}`);
  if (diagnosis.job?.name) lines.push(`Job: ${diagnosis.job.name}${diagnosis.job.conclusion ? ` [${diagnosis.job.conclusion}]` : ''}`);
  if (diagnosis.excerpt.length > 0) {
    lines.push('Excerpt:', ...diagnosis.excerpt.map((line) => `  ${line}`));
  }
  return `${lines.join('\n')}\n`;
}

async function ghJson(args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await execute('gh', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout) as Record<string, unknown>;
}

async function fetchRun(runId: string, prNumber?: number): Promise<CiRunInput> {
  const run = await ghJson([
    'run', 'view', runId,
    '--json', 'databaseId,workflowName,event,headBranch,headSha,createdAt,status,conclusion,jobs',
  ]) as CiRunInput;
  const jobs = Array.isArray(run.jobs) ? run.jobs : [];
  const failing = pickFailingJob(getLatestJobs(jobs));
  if (failing?.conclusion === 'failure' || failing?.conclusion === 'timed_out' || failing?.conclusion === 'cancelled') {
    try {
      const { stdout } = await execute('gh', ['run', 'view', runId, '--log-failed'], { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      run.log = stdout;
    } catch {
      // Keep classification based on run/job metadata when failed logs are unavailable.
    }
  }
  if (prNumber !== undefined) run.prNumber = prNumber;
  return run;
}

async function fetchLatestRunForPr(prArg: string): Promise<CiRunInput> {
  const prNumber = Number(prArg);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error('PR number must be a positive integer');
  const pr = await ghJson(['pr', 'view', String(prNumber), '--json', 'headRefOid']);
  const headSha = asString(pr.headRefOid);
  if (!headSha) throw new Error(`Could not resolve head SHA for PR #${prNumber}`);
  const { stdout } = await execute(
    'gh', ['run', 'list', '--commit', headSha, '--workflow', 'published-tree-ci.yml', '--limit', '1', '--json', 'databaseId'],
    { encoding: 'utf8', timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
  );
  const runs = JSON.parse(stdout) as Array<{ databaseId?: number }>;
  const runId = runs[0]?.databaseId;
  if (!Number.isSafeInteger(runId) || !runId) throw new Error(`No workflow runs found for PR #${prNumber} (${headSha})`);
  return fetchRun(String(runId), prNumber);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_STDIN_BYTES) throw new Error('stdin fixture exceeds 16 MiB');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, length).toString('utf8');
}

function parseOfflineRun(raw: string): CiRunInput {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Offline input must be a JSON object');
  }
  return parsed as CiRunInput;
}

const USAGE = 'Usage: node scripts/agent-ci-diagnose.ts (--run <id> | --pr <num> | --offline [--input <path>]) [--json] [--now <iso-or-ms>]';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      run: { type: 'string' },
      pr: { type: 'string' },
      offline: { type: 'boolean' },
      input: { type: 'string' },
      json: { type: 'boolean' },
      now: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const modes = [values.run !== undefined, values.pr !== undefined, values.offline === true].filter(Boolean).length;
  if (modes !== 1) throw new Error(USAGE);
  if (values.input !== undefined && !values.offline) throw new Error('--input requires --offline');
  if (values.run !== undefined && !/^[1-9]\d*$/u.test(values.run)) throw new Error('Run ID must be a positive integer');
  const nowMs = values.now === undefined
    ? Date.now()
    : (/^\d+$/u.test(values.now) ? Number(values.now) : Date.parse(values.now));
  if (!Number.isFinite(nowMs)) throw new Error('Invalid --now timestamp');

  const input: CiRunInput = values.offline
    ? parseOfflineRun(values.input ? await readFile(values.input, 'utf8') : await readStdinText())
    : values.run !== undefined
      ? await fetchRun(values.run)
      : await fetchLatestRunForPr(values.pr!);
  const diagnosis = diagnoseCiRun(input, nowMs);
  process.stdout.write(values.json ? `${JSON.stringify(diagnosis, null, 2)}\n` : formatDiagnosis(diagnosis));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
