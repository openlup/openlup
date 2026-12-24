import fs from 'node:fs';
import path from 'node:path';
import { env as processEnvironment } from 'node:process';
import { execCommand } from './exec.mjs';

export const DEFAULT_ACK_FILE =
  processEnvironment.OPENLUP_STALL_ACK_FILE ||
  path.join(process.cwd(), '.context', 'scratch', 'harness', 'stall-acks.json');

const ACK_TOKEN_RE = /^([1-9]\d*):([0-9a-f]{7,40})$/i;
const WORKER_TOOL_RE = /\b(codex|claude|vitest|agent-review)\b|npm\s+run\b/i;

/** Parses an `--ack <pr>:<sha>` token into `{ pr, headRefOid }`. */
export function parseAckToken(token) {
  if (typeof token !== 'string' || !ACK_TOKEN_RE.test(token.trim())) {
    throw new Error(
      `Invalid --ack value "${token}". Expected "<pr-number>:<head-sha>"`,
    );
  }
  const [, prStr, sha] = ACK_TOKEN_RE.exec(token.trim());
  return { pr: Number(prStr), headRefOid: sha.toLowerCase() };
}

/** Parses `ps -eo pid=,ppid=,command=` output into `{ pid, ppid, command }` rows. */
export function parsePsOutput(stdout) {
  const list = [];
  for (const rawLine of String(stdout ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    list.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3],
    });
  }
  return list;
}

/** Lists local processes via `ps` for active worker detection. */
export function getLocalProcessList({ exec = execCommand } = {}) {
  const res = exec('ps', ['-eo', 'pid=,ppid=,command=']);
  if (res.status !== 0) {
    const detail = (res.stderr || res.error?.message || '').trim();
    throw new Error(`Failed to list local processes via ps (status ${res.status}): ${detail}`);
  }
  return parsePsOutput(res.stdout);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detects an active local worker working on the given PR.
 * Strictly excludes self PID, self PPID, direct children of self, and any
 * command line referencing stall-watch to prevent self-match bugs.
 */
export function detectActiveLocalWorker(
  pr,
  processList = [],
  selfPid = process.pid,
  selfPpid = process.ppid,
) {
  const prTagRe = new RegExp(`#${pr.number}(?!\\d)`);
  const branch = pr.headRefName ? String(pr.headRefName).trim() : '';
  const branchTokenRe =
    branch.length > 0
      ? new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(branch)}(?![A-Za-z0-9._/-])`)
      : null;

  for (const proc of processList) {
    if (!proc || typeof proc.command !== 'string') continue;
    if (proc.pid === selfPid || proc.pid === selfPpid || proc.ppid === selfPid) {
      continue;
    }
    if (proc.command.includes('stall-watch')) {
      continue;
    }
    if (!WORKER_TOOL_RE.test(proc.command)) {
      continue;
    }

    const matchesBranch = branchTokenRe !== null && branchTokenRe.test(proc.command);
    const matchesPrNum = prTagRe.test(proc.command);
    if (matchesBranch || matchesPrNum) {
      return { pid: proc.pid, ppid: proc.ppid, command: proc.command };
    }
  }

  return null;
}

/** Loads persisted PR stall acknowledgements keyed by `<pr>:<sha>`. */
export function loadAcks(ackFile) {
  if (!ackFile || !fs.existsSync(ackFile)) {
    return new Map();
  }
  const raw = fs.readFileSync(ackFile, 'utf8').trim();
  if (!raw) return new Map();

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt ack file ${ackFile}: ${err.message}`);
  }

  const map = new Map();
  const entries = parsed?.acks ?? parsed;
  if (entries && typeof entries === 'object') {
    for (const [key, val] of Object.entries(entries)) {
      map.set(key.toLowerCase(), val);
    }
  }
  return map;
}

/** Atomically saves a PR stall acknowledgement keyed by `(prNumber, headRefOid)`. */
export function saveAck(ackFile, prNumber, headRefOid, now = () => new Date()) {
  const key = `${prNumber}:${headRefOid.toLowerCase()}`;
  const map = loadAcks(ackFile);
  const record = {
    pr: prNumber,
    headRefOid: headRefOid.toLowerCase(),
    ackedAt: now().toISOString(),
  };
  map.set(key, record);

  const dir = path.dirname(ackFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${ackFile}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({ acks: Object.fromEntries(map.entries()) }, null, 2);
  fs.writeFileSync(tmpPath, `${payload}\n`, 'utf8');
  fs.renameSync(tmpPath, ackFile);

  return { key, record, ackFile };
}

function ageMinutesSince(isoTs, nowMs) {
  if (!isoTs) return 0;
  const ms = Date.parse(isoTs);
  if (Number.isNaN(ms)) return 0;
  return Math.max(0, Math.floor((nowMs - ms) / 60_000));
}

function findMatchingAckKey(acks, prNumber, headRefOid) {
  const fullSha = (headRefOid ?? '').toLowerCase();
  if (fullSha.length < 7) return null;
  const prPrefix = `${prNumber}:`;
  const exactKey = `${prPrefix}${fullSha}`;
  if (acks.has(exactKey)) return exactKey;
  for (const key of acks.keys()) {
    if (!key.startsWith(prPrefix)) continue;
    const ackSha = key.slice(prPrefix.length);
    if (ackSha.length >= 7 && fullSha.startsWith(ackSha)) {
      return key;
    }
  }
  return null;
}

/**
 * Deterministic PR classification.
 */
export function classifyPullRequest(pr, ctx = {}) {
  const {
    now = () => new Date(),
    staleMinutes = 30,
    queueStaleMinutes = 60,
    draftStaleMinutes = 180,
    ignoreLabels = ['held-for-release'],
    includeDrafts = false,
    processList = [],
    selfPid = process.pid,
    selfPpid = process.ppid,
    acks = new Map(),
    authorEmail = null,
  } = ctx;

  const nowMs = now().getTime();
  const ageMinutes = ageMinutesSince(pr.lastActivityAt ?? pr.updatedAt, nowMs);
  const base = {
    pr: pr.number,
    title: pr.title,
    url: pr.url,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    ageMinutes,
  };

  // 1. Ignore labels (default: held-for-release)
  const ignoredLabel = pr.labels.find((l) => ignoreLabels.includes(l));
  if (ignoredLabel) {
    return {
      ...base,
      code: 'SKIP_HELD',
      isAlert: false,
      reason: `Labeled with ignored label "${ignoredLabel}"`,
    };
  }

  // 2. Merge queue entry
  if (pr.mergeQueueEntry != null) {
    const queueAgeMinutes = ageMinutesSince(
      pr.mergeQueueEntry.enqueuedAt ?? pr.lastActivityAt ?? pr.updatedAt,
      nowMs,
    );
    const queueState = pr.mergeQueueEntry.state ?? 'QUEUED';
    if (queueState === 'UNMERGEABLE' || queueAgeMinutes > queueStaleMinutes) {
      return {
        ...base,
        code: 'ALERT_QUEUE_STUCK',
        isAlert: true,
        queueState,
        queueAgeMinutes,
        reason:
          queueState === 'UNMERGEABLE'
            ? 'Merge queue entry is UNMERGEABLE'
            : `Merge queue entry stuck for ${queueAgeMinutes}m (> ${queueStaleMinutes}m, state=${queueState})`,
      };
    }
    return {
      ...base,
      code: 'SKIP_QUEUED',
      isAlert: false,
      queueState,
      queueAgeMinutes,
      reason: `In merge queue (state=${queueState}, ${queueAgeMinutes}m)`,
    };
  }

  // 3. Draft PR
  if (pr.isDraft) {
    if (includeDrafts && ageMinutes > draftStaleMinutes) {
      return {
        ...base,
        code: 'ALERT_DRAFT_STALE',
        isAlert: true,
        reason: `Draft PR inactive for ${ageMinutes}m (> ${draftStaleMinutes}m)`,
      };
    }
    return {
      ...base,
      code: 'SKIP_DRAFT',
      isAlert: false,
      reason: 'Draft PR',
    };
  }

  // 4. Active local worker
  const worker = detectActiveLocalWorker(pr, processList, selfPid, selfPpid);
  if (worker) {
    return {
      ...base,
      code: 'SKIP_ACTIVE_LOCAL',
      isAlert: false,
      worker,
      reason: `Active local worker PID ${worker.pid}`,
    };
  }

  // 5. Ready & unarmed -> immediate alert (no 30m wait)
  if (
    pr.autoMergeRequest === null &&
    pr.baseRefName === 'main' &&
    pr.mergeStateStatus === 'CLEAN' &&
    pr.unresolvedThreads === 0 &&
    pr.rollupState === 'SUCCESS'
  ) {
    const emailArg =
      typeof authorEmail === 'string' && authorEmail.trim() !== ''
        ? ` --author-email ${authorEmail.trim()}`
        : '';
    const suggestedCommand = `node scripts/merge-queue-check-arm.mjs ${pr.number} ${pr.headRefOid} && gh pr merge ${pr.number} --auto --match-head-commit ${pr.headRefOid}${emailArg}`;
    return {
      ...base,
      code: 'ALERT_READY_UNARMED',
      isAlert: true,
      suggestedCommand,
      reason: 'PR is CLEAN with green checks and 0 unresolved threads, but auto-merge is not armed',
    };
  }

  // 6. Unresolved review threads blocking Queue Handoff
  if (pr.unresolvedThreads > 0 && pr.rollupState === 'SUCCESS') {
    return {
      ...base,
      code: 'ALERT_UNRESOLVED_THREADS',
      isAlert: true,
      unresolvedThreads: pr.unresolvedThreads,
      reason: `${pr.unresolvedThreads} unresolved review thread(s) with green CI`,
    };
  }

  // 7. CI currently running
  if (pr.rollupState === 'PENDING' || pr.rollupState === 'EXPECTED') {
    return {
      ...base,
      code: 'SKIP_CI_RUNNING',
      isAlert: false,
      reason: `CI rollup state is ${pr.rollupState}`,
    };
  }

  // 8. Ack keyed by (pr, headRefOid) — supports full or >=7-char prefix SHA, automatically invalidated on new push
  const matchedAckKey = findMatchingAckKey(acks, pr.number, pr.headRefOid);
  if (matchedAckKey) {
    return {
      ...base,
      code: 'SKIP_ACKED',
      isAlert: false,
      ackKey: matchedAckKey,
      reason: `Acknowledged for ${matchedAckKey}`,
    };
  }

  // 9. CI failed & stale
  if (
    (pr.rollupState === 'FAILURE' || pr.rollupState === 'ERROR') &&
    ageMinutes >= staleMinutes
  ) {
    return {
      ...base,
      code: 'ALERT_CI_FAILED_STALE',
      isAlert: true,
      rollupState: pr.rollupState,
      reason: `CI ${pr.rollupState} and inactive for ${ageMinutes}m (>= ${staleMinutes}m)`,
    };
  }

  // 10. Remaining open non-draft PR stale
  if (ageMinutes >= staleMinutes) {
    return {
      ...base,
      code: 'ALERT_STALE_OPEN',
      isAlert: true,
      mergeStateStatus: pr.mergeStateStatus,
      rollupState: pr.rollupState,
      reason: `Open PR inactive for ${ageMinutes}m (>= ${staleMinutes}m)`,
    };
  }

  return {
    ...base,
    code: 'SKIP_FRESH',
    isAlert: false,
    reason: `Recently active (${ageMinutes}m < ${staleMinutes}m)`,
  };
}
