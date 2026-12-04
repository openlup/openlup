#!/usr/bin/env node
import fs from 'node:fs';
import { execCommand, isDirectCliInvocation, requireFlagValue } from './exec.mjs';
import { DEFAULT_INBOX_DIR, inboxStatus } from './inbox.mjs';
import {
  DEFAULT_ACK_FILE, classifyPullRequest, detectActiveLocalWorker, getLocalProcessList,
  loadAcks, parseAckToken, parsePsOutput, saveAck,
} from './stall-classify.mjs';
import {
  DEFAULT_REPO, OPEN_PRS_GRAPHQL_QUERY, detectAuthorEmail, detectDefaultRepo,
  fetchOpenPullRequests, normalizePullRequestNode, parseGithubRepoFromRemoteUrl, validateRepo,
} from './stall-github.mjs';

export {
  DEFAULT_ACK_FILE, DEFAULT_REPO, OPEN_PRS_GRAPHQL_QUERY, classifyPullRequest,
  detectActiveLocalWorker, detectAuthorEmail, detectDefaultRepo, fetchOpenPullRequests,
  getLocalProcessList, loadAcks, normalizePullRequestNode, parseAckToken,
  parseGithubRepoFromRemoteUrl, parsePsOutput, saveAck, validateRepo,
};

const USAGE = `Usage:
  npm run pr:watch -- [--repo owner/name] [--stale-minutes 30] [--queue-stale-minutes 60] \\
    [--ignore-label held-for-release] [--ack-file <path>] [--ack <pr>:<sha>] \\
    [--inbox-dir <path>] [--include-drafts] [--json]

Exit codes:
  0  No alerts
  2  One or more ALERT_* findings
  1  Tool / GitHub API / argument error (fail-closed)
`;

export function evaluateStallWatch(options = {}) {
  const {
    repo = null,
    staleMinutes = 30,
    queueStaleMinutes = 60,
    draftStaleMinutes = 180,
    ignoreLabels = ['held-for-release'],
    ackFile = DEFAULT_ACK_FILE,
    inboxDir = null,
    checkDefaultInbox = true,
    includeDrafts = false,
    exec = execCommand,
    now = () => new Date(),
    selfPid = process.pid,
    selfPpid = process.ppid,
    pullRequests = null,
    processList = null,
    authorEmail = undefined,
  } = options;

  const resolvedRepo = repo ?? detectDefaultRepo({ exec });
  const resolvedAuthorEmail =
    authorEmail === undefined ? detectAuthorEmail({ exec }) : authorEmail;

  const prs = pullRequests ?? fetchOpenPullRequests({ repo: resolvedRepo, exec });
  const procs = processList ?? getLocalProcessList({ exec });
  const acks = loadAcks(ackFile);

  const results = prs.map((pr) =>
    classifyPullRequest(pr, {
      now,
      staleMinutes,
      queueStaleMinutes,
      draftStaleMinutes,
      ignoreLabels,
      includeDrafts,
      processList: procs,
      selfPid,
      selfPpid,
      acks,
      authorEmail: resolvedAuthorEmail,
    }),
  );

  const alerts = results.filter((r) => r.isAlert);
  const skipped = results.filter((r) => !r.isAlert);

  // Optional unread inbox integration
  const resolvedInboxDir =
    inboxDir ?? (checkDefaultInbox && fs.existsSync(DEFAULT_INBOX_DIR) ? DEFAULT_INBOX_DIR : null);

  const inboxAlerts = [];
  if (resolvedInboxDir) {
    const status = inboxStatus({ dir: resolvedInboxDir, staleMinutes, now });
    for (const item of status.staleUnread) {
      const alert = {
        code: 'ALERT_INBOX_UNREAD',
        isAlert: true,
        lane: item.lane,
        id: item.id,
        from: item.from,
        kind: item.kind,
        subject: item.subject,
        pr: item.pr,
        head: item.head,
        ageMinutes: item.ageMinutes,
        ts: item.ts,
        reason: `Unread ${item.kind} in lane "${item.lane}" from "${item.from}" (${item.ageMinutes}m >= ${staleMinutes}m): ${item.subject}`,
      };
      inboxAlerts.push(alert);
      alerts.push(alert);
    }
  }

  return {
    repo: resolvedRepo,
    checkedAt: now().toISOString(),
    openPullRequests: prs.length,
    alerts,
    skipped,
    inboxAlerts,
    exitCode: alerts.length > 0 ? 2 : 0,
  };
}

export function parseStallWatchArgs(argv) {
  const opts = {
    help: false,
    repo: null,
    staleMinutes: 30,
    queueStaleMinutes: 60,
    ignoreLabels: ['held-for-release'],
    customIgnoreLabels: false,
    ackFile: DEFAULT_ACK_FILE,
    ack: null,
    inboxDir: null,
    includeDrafts: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { ...opts, help: true };
    if (arg === '--repo') {
      opts.repo = requireFlagValue(argv, i, arg);
      validateRepo(opts.repo);
      i += 1;
    } else if (arg === '--stale-minutes') {
      const val = requireFlagValue(argv, i, arg);
      if (!/^\d+$/.test(val)) throw new Error(`Invalid integer for --stale-minutes: ${val}`);
      opts.staleMinutes = Number(val);
      i += 1;
    } else if (arg === '--queue-stale-minutes') {
      const val = requireFlagValue(argv, i, arg);
      if (!/^\d+$/.test(val)) throw new Error(`Invalid integer for --queue-stale-minutes: ${val}`);
      opts.queueStaleMinutes = Number(val);
      i += 1;
    } else if (arg === '--ignore-label') {
      const val = requireFlagValue(argv, i, arg).trim();
      if (!val) throw new Error('Empty value for --ignore-label');
      if (!opts.customIgnoreLabels) {
        opts.ignoreLabels = [];
        opts.customIgnoreLabels = true;
      }
      for (const part of val.split(',').map((s) => s.trim()).filter(Boolean)) opts.ignoreLabels.push(part);
      i += 1;
    } else if (arg === '--ack-file') {
      opts.ackFile = requireFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--ack') {
      opts.ack = parseAckToken(requireFlagValue(argv, i, arg));
      i += 1;
    } else if (arg === '--inbox-dir') {
      opts.inboxDir = requireFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--include-drafts') {
      opts.includeDrafts = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown or invalid argument: ${arg}`);
    }
  }

  return opts;
}

function printHuman(report) {
  process.stdout.write(
    `pr:watch (${report.repo}) @ ${report.checkedAt}: ${report.openPullRequests} open PR(s), ${report.alerts.length} alert(s), ${report.skipped.length} skipped\n`,
  );

  if (report.alerts.length > 0) {
    process.stdout.write('\nALERTS:\n');
    for (const a of report.alerts) {
      if (a.code === 'ALERT_INBOX_UNREAD') {
        process.stdout.write(`- [${a.code}] lane=${a.lane} id=${a.id}: ${a.reason}\n`);
      } else {
        process.stdout.write(`- [${a.code}] PR #${a.pr} (${a.headRefName}): ${a.reason}\n`);
        if (a.suggestedCommand) process.stdout.write(`    run: ${a.suggestedCommand}\n`);
      }
    }
  }

  if (report.skipped.length > 0) {
    process.stdout.write('\nSKIPPED:\n');
    for (const s of report.skipped) {
      process.stdout.write(`- [${s.code}] PR #${s.pr} (${s.headRefName}): ${s.reason}\n`);
    }
  }
}

function main() {
  let opts;
  try {
    opts = parseStallWatchArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`pr:watch: ${err.message}\n\n${USAGE}`);
    process.exit(1);
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  try {
    if (opts.ack) {
      const saved = saveAck(opts.ackFile, opts.ack.pr, opts.ack.headRefOid);
      const out = opts.json
        ? `${JSON.stringify(saved, null, 2)}\n`
        : `Recorded ack ${saved.key} in ${saved.ackFile}\n`;
      process.stdout.write(out);
      process.exit(0);
    }

    const report = evaluateStallWatch({
      repo: opts.repo,
      staleMinutes: opts.staleMinutes,
      queueStaleMinutes: opts.queueStaleMinutes,
      ignoreLabels: opts.ignoreLabels,
      ackFile: opts.ackFile,
      inboxDir: opts.inboxDir,
      includeDrafts: opts.includeDrafts,
    });

    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : '');
    if (!opts.json) printHuman(report);
    process.exit(report.exitCode);
  } catch (err) {
    process.stderr.write(`pr:watch: ${err.message}\n`);
    process.exit(1);
  }
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  main();
}
