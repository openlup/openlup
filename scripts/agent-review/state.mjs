import { randomUUID } from 'node:crypto';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  PROGRESS_REPAIR,
  classifyRisk,
  computeRegroupAdvisory,
  deferFinding,
  demand,
  digest,
  explainSession,
  integrationReviewContext,
  prepareCandidate,
} from '../agent-review-decide.mjs';
import { assertMergePreflight, captureCoverageEdge, sessionLegacyDeferOptions } from './coverage.mjs';
import { ancestor, captureReviewRules, captureSessionCandidate, git, integrationParents } from './git-candidate.mjs';

async function boundedText(path, limit, label) {
  const handle = await open(path, 'r');
  try {
    const size = (await handle.stat()).size;
    demand(size <= limit, label + ' input exceeds size bound');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset <= size) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    demand(offset === size, label + ' input changed while reading');
    return bytes.subarray(0, size).toString('utf8');
  } finally { await handle.close(); }
}

export async function boundedJson(path, limit = 1024 * 1024) {
  return JSON.parse(await boundedText(path, limit, 'JSON'));
}

export function publicCriteria(text) {
  const start = '<!-- review-criteria -->';
  const end = '<!-- /review-criteria -->';
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  demand(first >= 0 && last > first && text.split(start).length === 2 && text.split(end).length === 2,
    'use exactly one <!-- review-criteria --> and <!-- /review-criteria --> pair on separate lines');
  const criteria = lines.slice(first + 1, last).join('\n');
  demand(criteria.trim(), 'review-criteria cannot be blank');
  return criteria;
}

export async function saveState(path, state) {
  const bytes = `${JSON.stringify(state, null, 2)}\n`; demand(Buffer.byteLength(bytes) <= 8 * 1024 * 1024, 'session exceeds 8 MiB; previous state preserved');
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}

export const LOC_BUDGET_TARGET = 400;
export const LOC_BUDGET_HARD_CAP = 600;

const LOC_EXCLUDED_PATTERNS = [
  /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/u,
  /\.(?:test|spec)\.[^./]+$/u,
  /\.api\.md$/u,
  /\.md$/iu,
  /^docs(?:\/|$)/u,
  /^packages\/platform\/sql(?:\/|$)/u,
  /^config\/platform-migration-manifest\.json$/u,
  /^config\/reviewed-platform-forwards\.json$/u,
  /^tests\/postgres\/current-installation-inventory\.json$/u,
  /^examples\/neutral-store\/(?:release-inputs|templates)(?:\/|$)/u,
  /(?:^|\/)package-lock\.json$/u,
];

/** Return true for authored production source files counted toward the PR LOC budget. */
export function classifyAuthoredProductionPath(path) {
  return typeof path === 'string' && path.length > 0 && !LOC_EXCLUDED_PATTERNS.some(pattern => pattern.test(path));
}

/** Parse `git diff --numstat --no-renames` rows, skipping binary `-` entries. */
export function parseDiffNumstat(output) {
  const entries = [];
  for (const line of String(output ?? '').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    demand(parts.length >= 3, 'unreadable git diff --numstat row');
    const [addedRaw, deletedRaw, ...pathParts] = parts;
    const filePath = pathParts.join('\t');
    demand(Boolean(filePath), 'unreadable git diff --numstat path');
    if (addedRaw === '-' || deletedRaw === '-') continue;
    const added = Number(addedRaw);
    const deleted = Number(deletedRaw);
    demand(Number.isInteger(added) && added >= 0 && Number.isInteger(deleted) && deleted >= 0, 'unreadable git diff --numstat counts');
    entries.push({ path: filePath, added, deleted });
  }
  return entries;
}

/** Enforce the two-tier authored production LOC limit (target 400, hard cap 600). */
export function evaluateLocBudget(entries, { overrideReason } = {}) {
  let normalizedOverride = null;
  if (overrideReason !== undefined && overrideReason !== null) {
    demand(typeof overrideReason === 'string' && overrideReason.trim().length > 0, 'LOC override reason must be non-empty');
    normalizedOverride = overrideReason.trim();
  }
  const files = entries
    .filter(entry => classifyAuthoredProductionPath(entry.path))
    .map(({ path, added, deleted }) => ({ path, added, deleted }))
    .sort((left, right) => left.path.localeCompare(right.path));
  let authoredProductionAdded = 0;
  let authoredProductionDeleted = 0;
  for (const file of files) {
    authoredProductionAdded += file.added;
    authoredProductionDeleted += file.deleted;
  }
  const authoredProductionChurn = authoredProductionAdded + authoredProductionDeleted;
  if (authoredProductionAdded > LOC_BUDGET_HARD_CAP && !normalizedOverride) {
    demand(false, `authored production LOC added (${authoredProductionAdded}) exceeds hard cap (${LOC_BUDGET_HARD_CAP}); split the PR toward the ${LOC_BUDGET_TARGET}-LOC target or pass --loc-override "<reason>"`);
  }
  const status = authoredProductionAdded > LOC_BUDGET_TARGET
    ? (normalizedOverride ? 'override' : 'warn')
    : 'ok';
  return {
    authoredProductionAdded,
    authoredProductionDeleted,
    authoredProductionChurn,
    target: LOC_BUDGET_TARGET,
    hardCap: LOC_BUDGET_HARD_CAP,
    status,
    overrideReason: normalizedOverride,
    files,
  };
}

export async function handlePrepare({ cwd, env, directory, path, session, args }) {
  let fresh = false;
  let cliOverride;
  let criteriaFrom;
  const positional = [];
  while (args.length) {
    const token = args.shift();
    if (token === '--new') fresh = true;
    else if (token === '--criteria-from') {
      demand(!criteriaFrom, 'supply --criteria-from only once');
      criteriaFrom = args.shift();
      demand(criteriaFrom?.trim() && !criteriaFrom.startsWith('--'), 'use --criteria-from <public-task.md>');
    } else if (token === '--loc-override') {
      const reason = args.shift();
      demand(typeof reason === 'string' && reason.trim().length > 0 && !reason.startsWith('--'), 'use --loc-override <reason> with a non-empty reason');
      cliOverride = reason.trim();
    } else {
      demand(!token.startsWith('--'), `unknown option ${token}; use prepare [--new] [--criteria-from <public-task.md>] [--loc-override <reason>] [intent.json]`);
      positional.push(token);
    }
  }
  demand(positional.length <= 1, 'use prepare [--new] [--criteria-from <public-task.md>] [--loc-override <reason>] [intent.json]');
  const spec = await boundedJson(positional[0] ?? join(directory, 'intent.json'));
  if (criteriaFrom) {
    const intent = spec?.intent;
    demand(intent && typeof intent === 'object' && !Array.isArray(intent) &&
      Object.hasOwn(intent, 'risk') && !Object.hasOwn(intent, 'criteria'),
      'supply intent.risk and omit intent.criteria with --criteria-from');
    intent.criteria = publicCriteria(await boundedText(resolve(cwd, criteriaFrom), 1024 * 1024, 'Markdown'));
  }
  const observed = { ...await captureSessionCandidate(cwd, undefined, { env }), intent: spec.intent, authorSessionId: spec.authorSessionId ?? env.CODEX_THREAD_ID };
  const numstat = await git(cwd, '-c', 'core.quotePath=false', 'diff', '--numstat', '--no-renames', `${observed.base}...${observed.head}`);
  const locBudget = evaluateLocBudget(parseDiffNumstat(numstat), {
    overrideReason: cliOverride ?? spec.locOverride,
  });
  if (locBudget.status === 'warn') {
    process.stderr.write(`WARNING: authored production LOC added (${locBudget.authoredProductionAdded}) exceeds target (${locBudget.target}); split the PR or document a cohesion rationale (hard cap ${locBudget.hardCap}).\n`);
  }
  const deferOptions = await sessionLegacyDeferOptions(cwd, session);
  const sameTask = () => {
    const lastPrepare = session.history.findLast(event => event.type === 'prepare');
    return (lastPrepare?.authorSessionId ?? session.authorSessionId) === observed.authorSessionId &&
      digest(lastPrepare?.intent ?? session.intent) === digest(observed.intent);
  };
  let restartInvalidReview = false;
  if (session?.candidate && observed.clean) {
    const sameHead = session.candidate.head === observed.head;
    const sameBase = session.candidate.base === observed.base;
    if (fresh || !sameHead || !sameBase) {
      const { status, campaignAdvisory: campaign, nextAction } = explainSession(session, observed, Date.now(), deferOptions);
      // Bad coverage cannot be corrected by appending another PASS. Keep the same successor bound.
      restartInvalidReview = fresh && status === 'invalid' && campaign?.awaitingReview && !campaign.failedCandidates &&
        sameHead && sameBase && session.candidate.tree === observed.tree && sameTask();
      demand(!campaign?.stopRepairs || restartInvalidReview, nextAction, 'REGROUP_REQUIRED');
      if (session.history.at(-1)?.progress === true) {
        demand(campaign?.regroupReady && !fresh && sameTask() && sameBase && session.candidate.tree !== observed.tree &&
          classifyRisk(session.candidate, observed.intent.risk) === classifyRisk(observed, observed.intent.risk),
          'progress requires a distinct descendant with the same base, author, risk and intent, without --new', 'REGROUP_REQUIRED');
      }
      demand(!campaign?.regroupReady || !sameHead, 'prepare the distinct regrouped head, not a reset of the same candidate', 'REGROUP_REQUIRED');
    }
  }
  if (!fresh && session?.candidate && session.candidate.head !== observed.head) {
    try { await git(cwd, 'merge-base', '--is-ancestor', session.candidate.head, observed.head); }
    catch {
      const action = session.history.at(-1)?.progress === true ? PROGRESS_REPAIR : 'use prepare --new';
      throw new Error(`invalid: rebased history; ${action}`);
    }
  }
  if (!fresh && session?.version === 3 && session.candidate &&
    session.candidate.base === observed.base && session.candidate.head !== observed.head &&
    observed.clean) {
    if (sameTask()) {
      const regroup = computeRegroupAdvisory(session, undefined, { supersedeTrailing: true, ...deferOptions });
      if (regroup.triggered) {
        throw new Error(`REGROUP_REQUIRED: ${regroup.reason} Run node scripts/agent-review-session.mjs regroup --summary "<root cause and new approach>" before preparing a new repair round.`);
      }
    }
  }
  // The bound head must finish review before a later main conflict can be resolved.
  if (!restartInvalidReview) await assertMergePreflight(cwd, observed, { env });
  const now = Date.now();
  const rules = await captureReviewRules(cwd, observed);
  if (rules) observed.rules = rules;
  if (!fresh && session?.candidate && session.candidate.head !== observed.head) {
    const parents = await integrationParents(cwd, observed.head);
    const baseAncestor = await ancestor(git, cwd, session.candidate.base, observed.base) &&
      await ancestor(git, cwd, observed.base, 'origin/main');
    const integration = integrationReviewContext(session, observed, { parents, baseAncestor }, now, deferOptions);
    if (integration) {
      try {
        integration.mechanical = (await git(cwd, 'merge-tree', '--write-tree', session.candidate.head, observed.base)).trim() === observed.tree;
      } catch (error) {
        if (error.code !== 1) throw new Error(`invalid: cannot verify mechanical integration: ${error.message}`);
      }
      observed.integration = integration;
    }
  }
  if (!fresh && session?.history.at(-1)?.progress !== true && session?.candidate.head !== observed.head) {
    const coverage = await captureCoverageEdge(cwd, session, observed, now); if (coverage) observed.coverage = coverage;
  }
  const next = prepareCandidate(session, observed, now, fresh, deferOptions);
  next.locBudget = locBudget;
  await saveState(path, next);
  console.log(JSON.stringify(next, null, 2));
  return 0;
}

export async function handleStatus({ cwd, env, session, args }) {
  demand(args.length === 0 || (args.length === 1 && args[0] === '--explain'), 'use status [--explain]');
  if (!args.length) { console.log(JSON.stringify(session, null, 2)); return 0; }
  let observed;
  try {
    observed = await captureSessionCandidate(cwd, undefined, {
      env, runGit: (root, ...gitArgs) => git(root, '--no-optional-locks', ...gitArgs),
    });
  } catch (error) { observed = { error: error.message }; }
  const deferOptions = await sessionLegacyDeferOptions(cwd, session);
  console.log(JSON.stringify(explainSession(session, observed, Date.now(), deferOptions), null, 2));
  return 0;
}

export async function handleDefer({ path, session, args }) {
  const findingId = args.shift();
  let target; let decision; let reason;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--to') target = args.shift();
    else if (flag === '--decision') decision = args.shift();
    else if (flag === '--reason') reason = args.shift();
    else demand(false, `unknown defer option: ${flag}`);
  }
  const next = deferFinding(session, { findingId, target, decision, reason }, Date.now());
  await saveState(path, next);
  return 0;
}
