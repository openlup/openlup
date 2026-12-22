import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diagnoseCiRun, extractFailureExcerpt, formatDiagnosis } from './agent-ci-diagnose.ts';
import { classifyQueuedRun } from './agent-ci-queued-diagnose.ts';

const CLI_PATH = fileURLToPath(new URL('./agent-ci-diagnose.ts', import.meta.url));
const NOW_MS = Date.parse('2024-01-15T10:00:00Z');
const STALE_CREATED_AT = '2024-01-15T09:40:00Z';

function runCli(args: string[], input?: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    input,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

describe('agent-ci-diagnose', () => {
  it('classifies github_actions_runner_queue_stuck by reusing classifyQueuedRun', () => {
    const run = {
      databaseId: 101,
      workflowName: 'Published Tree CI',
      headSha: 'a'.repeat(40),
      createdAt: STALE_CREATED_AT,
      status: 'queued',
      conclusion: null,
      jobs: [{ databaseId: 201, name: 'test-full-shard (1/10)', status: 'queued', startedAt: null, steps: [] }],
    };
    const queued = classifyQueuedRun(run, NOW_MS);
    expect(queued?.classification).toBe('github_actions_runner_queue_stuck');
    const diagnosis = diagnoseCiRun(run, NOW_MS);
    expect(diagnosis.classification).toBe('github_actions_runner_queue_stuck');
    expect(diagnosis.reason).toBe(queued?.reason);
    expect(diagnosis.action).toBe(queued?.action);
    expect(diagnosis.job?.name).toBe('test-full-shard (1/10)');
  });

  it('classifies awaiting_review_receipt for exit 78 and prints exact receipt command', () => {
    const diagnosis = diagnoseCiRun({
      databaseId: 102,
      prNumber: 1842,
      status: 'completed',
      conclusion: 'failure',
      jobs: [{
        databaseId: 202,
        name: 'native-review',
        status: 'completed',
        conclusion: 'failure',
        exitCode: 78,
        log: '2024-01-15T09:55:00.000Z needs_agent_review: no receipt comment yet for head abcdef\n##[error]Process completed with exit code 78.',
      }],
    }, NOW_MS);
    expect(diagnosis.classification).toBe('awaiting_review_receipt');
    expect(diagnosis.localRepro).toBe('node scripts/agent-review-session.mjs receipt 1842');
  });

  it('classifies flaky_test_recovered when a later attempt succeeds after a failure', () => {
    const byAttempts = diagnoseCiRun({
      databaseId: 103,
      status: 'completed',
      conclusion: 'success',
      attempts: [{ attempt: 1, conclusion: 'failure' }, { attempt: 2, conclusion: 'success' }],
      jobs: [{ databaseId: 203, name: 'test-full-shard (2/10)', status: 'completed', conclusion: 'success' }],
    }, NOW_MS);
    expect(byAttempts.classification).toBe('flaky_test_recovered');

    const byJobAttempt = diagnoseCiRun({
      databaseId: 104,
      status: 'completed',
      conclusion: 'success',
      jobs: [
        { databaseId: 204, name: 'blob-s3', runAttempt: 1, status: 'completed', conclusion: 'failure' },
        { databaseId: 205, name: 'blob-s3', runAttempt: 2, status: 'completed', conclusion: 'success' },
      ],
    }, NOW_MS);
    expect(byJobAttempt.classification).toBe('flaky_test_recovered');
  });

  it('classifies test_timeout_budget_exceeded on timed_out jobs and timeout log signatures', () => {
    const timedOut = diagnoseCiRun({
      databaseId: 105,
      status: 'completed',
      conclusion: 'timed_out',
      jobs: [{ databaseId: 206, name: 'test-full-shard (4/10)', status: 'completed', conclusion: 'timed_out' }],
    }, NOW_MS);
    expect(timedOut.classification).toBe('test_timeout_budget_exceeded');
    expect(timedOut.localRepro).toBe('node scripts/run-vitest.mjs run');

    const logTimeout = diagnoseCiRun({
      databaseId: 106,
      status: 'completed',
      conclusion: 'failure',
      jobs: [{
        databaseId: 207,
        name: 'test-full-shard (5/10)',
        status: 'completed',
        conclusion: 'failure',
        log: 'FAIL  src/lib/checkout.test.ts > slow path\nError: Test timed out in 5000ms.',
      }],
    }, NOW_MS);
    expect(logTimeout.classification).toBe('test_timeout_budget_exceeded');
    expect(logTimeout.localRepro).toBe('node scripts/run-vitest.mjs run src/lib/checkout.test.ts');
  });

  it('classifies docker_or_registry_transient for registry and daemon transient errors', () => {
    const diagnosis = diagnoseCiRun({
      databaseId: 107,
      status: 'completed',
      conclusion: 'failure',
      jobs: [{
        databaseId: 208,
        name: 'pgtap',
        status: 'completed',
        conclusion: 'failure',
        log: 'docker: Error response from daemon: toomanyrequests: You have reached your pull rate limit.',
      }],
    }, NOW_MS);
    expect(diagnosis.classification).toBe('docker_or_registry_transient');
    expect(diagnosis.localRepro).toBe('node scripts/public-ci-pgtap.mjs');
  });

  it('classifies merge_queue_collateral_cancelled even for older merge_group rollbacks with no steps', () => {
    const diagnosis = diagnoseCiRun({
      databaseId: 108,
      event: 'merge_group',
      headBranch: 'gh-readonly-queue/main/pr-1800-deadbeef',
      createdAt: STALE_CREATED_AT,
      status: 'completed',
      conclusion: 'cancelled',
      removalReason: 'roll_back',
      jobs: [{ databaseId: 209, name: 'test', status: 'completed', conclusion: 'cancelled', steps: [] }],
    }, NOW_MS);
    expect(diagnosis.classification).toBe('merge_queue_collateral_cancelled');
  });

  it('classifies deterministic_failure and extracts exact local repro commands', () => {
    const vitest = diagnoseCiRun({
      databaseId: 109,
      status: 'completed',
      conclusion: 'failure',
      jobs: [{
        databaseId: 210,
        name: 'test-full-shard (3/10)',
        status: 'completed',
        conclusion: 'failure',
        log: 'FAIL  scripts/agent-review-queue.test.ts > overlap check\nAssertionError: expected 1 to be 2',
      }],
    }, NOW_MS);
    expect(vitest.classification).toBe('deterministic_failure');
    expect(vitest.localRepro).toBe('node scripts/run-vitest.mjs run scripts/agent-review-queue.test.ts');

    const s3 = diagnoseCiRun({
      databaseId: 110,
      status: 'completed',
      conclusion: 'failure',
      jobs: [{ databaseId: 211, name: 'blob-s3', status: 'completed', conclusion: 'failure', log: 'AssertionError: checksum mismatch' }],
    }, NOW_MS);
    expect(s3.localRepro).toBe('npm run test:hosted -- server/adapters/s3/objectStorageConformance.test.ts');

    const typecheck = diagnoseCiRun({
      databaseId: 111,
      status: 'completed',
      conclusion: 'failure',
      jobs: [{ databaseId: 212, name: 'typecheck', status: 'completed', conclusion: 'failure', log: 'TS2322: Type string is not assignable to type number' }],
    }, NOW_MS);
    expect(typecheck.localRepro).toBe('npm run lint && npm run oss:published-tree -- --typecheck');
  });

  it('strips ANSI escapes and timestamps and caps excerpts at 15 lines', () => {
    const esc = String.fromCharCode(27);
    const noise = Array.from({ length: 30 }, (_, index) =>
      `test\tRun checks\t2024-01-15T09:50:${String(index).padStart(2, '0')}.1234567Z ${esc}[31mline ${index}${esc}[0m`,
    );
    noise[5] = `test\tRun checks\t2024-01-15T09:50:05.1234567Z ${esc}[31mFAIL scripts/example.test.ts${esc}[0m`;
    const excerpt = extractFailureExcerpt(['##[group]Run', ...noise, '##[endgroup]'].join('\n'));
    expect(excerpt).toHaveLength(15);
    expect(excerpt.join('\n')).not.toContain(esc);
    expect(excerpt.join('\n')).not.toContain('2024-01-15T09:50:');
    expect(excerpt.join('\n')).not.toContain('##[group]');
    expect(excerpt[2]).toBe('FAIL scripts/example.test.ts');
  });

  it('supports --offline via stdin and --input in both JSON and human output modes', () => {
    const fixture = {
      databaseId: 300,
      workflowName: 'Published Tree CI',
      status: 'completed',
      conclusion: 'failure',
      jobs: [{
        databaseId: 301,
        name: 'managed-services',
        status: 'completed',
        conclusion: 'failure',
        log: 'Error: restore checksum mismatch',
      }],
    };
    const fromStdin = runCli(['--offline', '--json'], JSON.stringify(fixture));
    expect(fromStdin.status, fromStdin.stderr).toBe(0);
    expect(JSON.parse(fromStdin.stdout)).toMatchObject({
      classification: 'deterministic_failure',
      localRepro: 'node scripts/public-ci-managed-services.mjs',
      run: { id: 300 },
      job: { id: 301, name: 'managed-services' },
    });

    const dir = mkdtempSync(join(tmpdir(), 'openlup-ci-diagnose-'));
    try {
      const path = join(dir, 'fixture.json');
      writeFileSync(path, JSON.stringify({ ...fixture, prNumber: 99, jobs: [{ databaseId: 302, name: 'native-review', conclusion: 'failure', exitCode: 78 }] }));
      const fromFile = runCli(['--offline', '--input', path, '--now', String(NOW_MS)]);
      expect(fromFile.status, fromFile.stderr).toBe(0);
      expect(fromFile.stdout).toContain('Classification: awaiting_review_receipt');
      expect(fromFile.stdout).toContain('Local repro: node scripts/agent-review-session.mjs receipt 99');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const formatted = formatDiagnosis(diagnoseCiRun(fixture, NOW_MS));
    expect(formatted).toContain('Excerpt:');
    expect(formatted).toContain('Error: restore checksum mismatch');
  });

  it('does not let stale cancelled no-step siblings swallow real failures or merge-group cancellations', () => {
    const realFailure = diagnoseCiRun({
      databaseId: 401,
      createdAt: STALE_CREATED_AT,
      status: 'completed',
      conclusion: 'failure',
      jobs: [
        { databaseId: 411, name: 'test-full-shard (1/10)', status: 'completed', conclusion: 'failure', log: 'AssertionError: expected true to be false' },
        { databaseId: 412, name: 'native-review', status: 'completed', conclusion: 'cancelled', steps: [] },
      ],
    }, NOW_MS);
    expect(realFailure.classification).toBe('deterministic_failure');
    expect(realFailure.job?.name).toBe('test-full-shard (1/10)');

    const mergeGroupCancelled = diagnoseCiRun({
      databaseId: 402,
      event: 'merge_group',
      createdAt: STALE_CREATED_AT,
      status: 'completed',
      conclusion: 'cancelled',
      jobs: [{ databaseId: 413, name: 'test', status: 'completed', conclusion: 'cancelled', steps: [] }],
    }, NOW_MS);
    expect(mergeGroupCancelled.classification).toBe('merge_queue_collateral_cancelled');

    const receiptWithCancelledSibling = diagnoseCiRun({
      databaseId: 403,
      prNumber: 1842,
      createdAt: STALE_CREATED_AT,
      status: 'completed',
      conclusion: 'failure',
      jobs: [
        { databaseId: 414, name: 'native-review', status: 'completed', conclusion: 'failure', exitCode: 78 },
        { databaseId: 415, name: 'install-proof', status: 'completed', conclusion: 'cancelled', steps: [] },
      ],
    }, NOW_MS);
    expect(receiptWithCancelledSibling.classification).toBe('awaiting_review_receipt');
    expect(receiptWithCancelledSibling.job?.name).toBe('native-review');

    const queuedByName = diagnoseCiRun({
      databaseId: 404,
      createdAt: STALE_CREATED_AT,
      status: 'queued',
      conclusion: null,
      jobs: [
        { id: 416, name: 'typecheck', status: 'in_progress', steps: [{ name: 'install' }] },
        { id: 417, name: 'test-full-shard (2/10)', status: 'queued', steps: [] },
      ],
    }, NOW_MS);
    expect(queuedByName.classification).toBe('github_actions_runner_queue_stuck');
    expect(queuedByName.job?.name).toBe('test-full-shard (2/10)');
  });

  it('prevents flaky_test_recovered false greens and handles unsorted attempts and multi-failures', () => {
    const mixedFailure = diagnoseCiRun({
      databaseId: 501,
      status: 'completed',
      conclusion: 'failure',
      jobs: [
        { databaseId: 511, name: 'blob-s3', runAttempt: 1, status: 'completed', conclusion: 'failure' },
        { databaseId: 512, name: 'blob-s3', runAttempt: 2, status: 'completed', conclusion: 'success' },
        { databaseId: 513, name: 'typecheck', runAttempt: 1, status: 'completed', conclusion: 'failure', log: 'TS2322: mismatch' },
      ],
    }, NOW_MS);
    expect(mixedFailure.classification).toBe('deterministic_failure');
    expect(mixedFailure.job?.name).toBe('typecheck');

    const unsortedRecovered = diagnoseCiRun({
      databaseId: 502,
      status: 'completed',
      conclusion: 'success',
      attempts: [{ attempt: 2, conclusion: 'success' }, { attempt: 1, conclusion: 'failure' }],
      jobs: [{ databaseId: 514, name: 'test-full-shard (3/10)', status: 'completed', conclusion: 'success' }],
    }, NOW_MS);
    expect(unsortedRecovered.classification).toBe('flaky_test_recovered');

    const multiFailure = diagnoseCiRun({
      databaseId: 503,
      status: 'completed',
      conclusion: 'failure',
      jobs: [
        { databaseId: 515, name: 'native-review', status: 'completed', conclusion: 'failure', exitCode: 78 },
        { databaseId: 516, name: 'typecheck', status: 'completed', conclusion: 'failure', log: 'TS2345: wrong argument' },
      ],
    }, NOW_MS);
    expect(multiFailure.classification).toBe('deterministic_failure');
    expect(multiFailure.job?.name).toBe('typecheck');
  });

  it('does not classify superseded cancelled attempts or in-progress runs as queue-stuck or recovered', () => {
    const completedSuccessAfterCancel = diagnoseCiRun({
      databaseId: 601,
      createdAt: STALE_CREATED_AT,
      status: 'completed',
      conclusion: 'success',
      jobs: [
        { databaseId: 611, name: 'test-full-shard (1/10)', runAttempt: 1, status: 'completed', conclusion: 'cancelled', steps: [] },
        { databaseId: 612, name: 'test-full-shard (1/10)', runAttempt: 2, status: 'completed', conclusion: 'success', steps: [{ name: 'test' }] },
      ],
    }, NOW_MS);
    expect(completedSuccessAfterCancel.classification).not.toBe('github_actions_runner_queue_stuck');

    const inProgressAfterCancel = diagnoseCiRun({
      databaseId: 602,
      createdAt: STALE_CREATED_AT,
      status: 'in_progress',
      conclusion: null,
      jobs: [
        { databaseId: 613, name: 'test-full-shard (2/10)', runAttempt: 1, status: 'completed', conclusion: 'cancelled', steps: [] },
        { databaseId: 614, name: 'test-full-shard (2/10)', runAttempt: 2, status: 'in_progress', conclusion: null, steps: [{ name: 'install' }] },
      ],
    }, NOW_MS);
    expect(inProgressAfterCancel.classification).not.toBe('github_actions_runner_queue_stuck');

    const inProgressRecoveredByJobs = diagnoseCiRun({
      databaseId: 603,
      status: 'in_progress',
      conclusion: null,
      jobs: [
        { databaseId: 615, name: 'blob-s3', runAttempt: 1, status: 'completed', conclusion: 'failure' },
        { databaseId: 616, name: 'blob-s3', runAttempt: 2, status: 'completed', conclusion: 'success' },
      ],
    }, NOW_MS);
    expect(inProgressRecoveredByJobs.classification).not.toBe('flaky_test_recovered');

    const inProgressRecoveredByAttempts = diagnoseCiRun({
      databaseId: 604,
      status: 'in_progress',
      conclusion: null,
      attempts: [{ attempt: 1, conclusion: 'failure' }, { attempt: 2, conclusion: 'success' }],
      jobs: [{ databaseId: 617, name: 'blob-s3', runAttempt: 2, status: 'completed', conclusion: 'success' }],
    }, NOW_MS);
    expect(inProgressRecoveredByAttempts.classification).not.toBe('flaky_test_recovered');

    const prCancelledAfterCancel = diagnoseCiRun({
      databaseId: 605,
      event: 'pull_request',
      createdAt: STALE_CREATED_AT,
      status: 'completed',
      conclusion: 'cancelled',
      jobs: [
        { databaseId: 618, name: 'typecheck', runAttempt: 1, status: 'completed', conclusion: 'cancelled', steps: [] },
        { databaseId: 619, name: 'typecheck', runAttempt: 2, status: 'completed', conclusion: 'cancelled', steps: [{ name: 'lint' }] },
      ],
    }, NOW_MS);
    expect(prCancelledAfterCancel.classification).not.toBe('github_actions_runner_queue_stuck');
  });

  it('fails closed on invalid --run values and non-object --offline JSON', () => {
    for (const badRun of ['0', '-1', 'abc', '12abc', '01']) {
      const res = runCli([`--run=${badRun}`]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Run ID must be a positive integer');
    }
    for (const badJson of ['null', '[]', '"hello"', '42', 'true']) {
      const res = runCli(['--offline'], badJson);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Offline input must be a JSON object');
    }
  });
});
