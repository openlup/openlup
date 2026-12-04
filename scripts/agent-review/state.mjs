import { randomUUID } from 'node:crypto';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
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

export async function boundedJson(path, limit = 1024 * 1024) {
  const handle = await open(path, 'r');
  try {
    demand((await handle.stat()).size <= limit, 'JSON input exceeds size bound');
    const bytes = Buffer.alloc(limit + 1); const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    demand(bytesRead <= limit, 'JSON input exceeds size bound'); return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
}

export async function saveState(path, state) {
  const bytes = `${JSON.stringify(state, null, 2)}\n`; demand(Buffer.byteLength(bytes) <= 8 * 1024 * 1024, 'session exceeds 8 MiB; previous state preserved');
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}

export async function handlePrepare({ cwd, env, directory, path, session, args }) {
  const fresh = args[0] === '--new'; if (fresh) args.shift();
  const spec = await boundedJson(args[0] ?? join(directory, 'intent.json'));
  const observed = { ...await captureSessionCandidate(cwd, undefined, { env }), intent: spec.intent, authorSessionId: spec.authorSessionId ?? env.CODEX_THREAD_ID };
  if (!fresh && session?.candidate && session.candidate.head !== observed.head) {
    try { await git(cwd, 'merge-base', '--is-ancestor', session.candidate.head, observed.head); }
    catch { throw new Error('invalid: rebased history; use prepare --new'); }
  }
  const deferOptions = await sessionLegacyDeferOptions(cwd, session);
  if (!fresh && session?.version === 3 && session.candidate &&
    session.candidate.base === observed.base && session.candidate.head !== observed.head &&
    observed.clean) {
    const lastPrepare = session.history?.findLast(event => event.type === 'prepare');
    const expectedAuthor = lastPrepare?.authorSessionId ?? session.authorSessionId;
    const expectedIntent = lastPrepare?.intent ?? session.intent;
    if (expectedAuthor === observed.authorSessionId && digest(expectedIntent) === digest(observed.intent)) {
      const regroup = computeRegroupAdvisory(session, undefined, { supersedeTrailing: true, ...deferOptions });
      if (regroup.triggered) {
        throw new Error(`REGROUP_REQUIRED: ${regroup.reason} Run node scripts/agent-review-session.mjs regroup --summary "<root cause and new approach>" before preparing a new repair round.`);
      }
    }
  }
  await assertMergePreflight(cwd, observed, { env });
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
  if (!fresh && session?.candidate.head !== observed.head) {
    const coverage = await captureCoverageEdge(cwd, session, observed, now); if (coverage) observed.coverage = coverage;
  }
  const next = prepareCandidate(session, observed, now, fresh, deferOptions);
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
