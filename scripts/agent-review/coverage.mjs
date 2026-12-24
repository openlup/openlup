import { spawn } from 'node:child_process';
import { env as processEnvironment } from 'node:process';
import { DEFER_HARDENING, cumulativeRepairPrefix, demand, digest, fullReviewReports, verdict } from '../agent-review-decide.mjs';
import { ownerOutputCarrier } from '../agent-review-generators.mjs';
import { resolveResourceGateInvocation } from '../resource-gate.mjs';
import {
  SHA,
  ancestor,
  captureCommittedReviewCandidate,
  captureReviewRules,
  captureSessionCandidate,
  carryOverSourceReview,
  git,
} from './git-candidate.mjs';
import { proveReviewIntegration } from './integration.mjs';

const PORTABLE_REVIEW_MARKER = 'openlup-portable-review-20261103';
const DERIVED_REVIEW_MARKER = 'openlup-derived-review-20261110';
const RESLOT_OVERLAP_GUARD_MARKER = 'openlup-reslot-overlap-20261126';
const SESSION_PATH = 'scripts/agent-review-session.mjs';

/** Identify pre-hardening prepare bases when defer history exists so legacy v3 defers remain replayable. */
export async function sessionLegacyDeferOptions(cwd, session, runGit = git, extraBases = []) {
  if (session?.version !== 3 || !session.history?.some(event => event.type === 'defer')) return {};
  const bases = [...new Set([
    ...extraBases,
    session.candidate?.base,
    ...session.history.filter(event => event.type === 'prepare').map(event => event.candidate?.base),
  ].filter(Boolean))];
  const legacyDeferBases = new Set();
  for (const base of bases) {
    let source = '';
    try { source = await runGit(cwd, 'show', `${base}:scripts/agent-review-decide.mjs`); } catch { source = ''; }
    if (source.includes('export function deferFinding(') && !source.includes(DEFER_HARDENING)) legacyDeferBases.add(base);
  }
  return legacyDeferBases.size ? { legacyDeferBases } : {};
}

export async function captureCoverageEdge(cwd, session, observed, now, historicalKind, {
  abbreviatedIndex = false, allowDerived = historicalKind === undefined, resolvedOwnerOutputs = [],
} = {}) {
  if (!session || !observed.rules ||
    digest(observed.intent) !== digest(session.history.findLast(event => event.type === 'prepare').intent) ||
    observed.authorSessionId !== session.history.findLast(event => event.type === 'prepare').authorSessionId) return undefined;
  const deferOptions = await sessionLegacyDeferOptions(cwd, session);
  const decision = verdict(session, session.candidate, now, deferOptions);
  const sameBase = session.candidate.base === observed.base;
  const priorFull = !decision.ok && sameBase && fullReviewReports(session);
  const cumulative = !priorFull && sameBase && decision.code === 'needs_agent_review'
    ? cumulativeRepairPrefix(session) : undefined;
  if (!decision.ok && !priorFull && !cumulative) return undefined;
  let proof; let kind; let from = session.candidate.head; let to = observed.head;
  if (!sameBase) {
    // An integration base must be on main; a repair keeps its existing (possibly stacked) base.
    if (!await ancestor(git, cwd, observed.base, 'origin/main')) return undefined;
    kind = 'integration';
    try {
      const entry = await git(cwd, 'ls-tree', observed.base, '--', SESSION_PATH);
      const source = entry ? await git(cwd, 'show', `${observed.base}:${SESSION_PATH}`) : '';
      const portable = source.includes(`const PORTABLE_REVIEW = '${PORTABLE_REVIEW_MARKER}';`);
      // The landed base selects the proof. A receipt cannot opt into the old
      // selector after the rollout, even when historical fingerprints match.
      // A session from before the version-3 rules can inherit only through the portable proof.
      if ((historicalKind && historicalKind.startsWith('portable-') !== portable) || (!portable && session.candidate.rules?.version !== 3)) return undefined;
      const derivedEnabled = source.includes(`const DERIVED_REVIEW = '${DERIVED_REVIEW_MARKER}';`);
      const reslotOverlapGuard = source.includes(`const RESLOT_OVERLAP_GUARD = '${RESLOT_OVERLAP_GUARD_MARKER}';`);
      const historicalLegacy = !allowDerived && historicalKind && !['derived', 'portable-derived'].includes(historicalKind);
      proof = await proveReviewIntegration(cwd, session.candidate, observed, portable, { legacy: !derivedEnabled || historicalLegacy, resolvedOwnerOutputs, reslotOverlapGuard });
      if (proof.prediction) { from = proof.prediction; to = observed.tree; }
    } catch { return undefined; }
  }
  try {
    if (sameBase) {
      if (session.candidate.rules?.version !== 3) return undefined;
      from = cumulative?.candidate.head ?? from;
      const delta = await captureCommittedReviewCandidate(cwd, from, observed.head);
      const commits = (await git(cwd, 'rev-list', '--merges', `${from}..${observed.head}`)).trim();
      if (!await ancestor(git, cwd, session.candidate.head, observed.head) || commits || !delta.changedPaths.length) return undefined;
      if (cumulative && !await ancestor(git, cwd, from, session.candidate.head)) return undefined;
      proof = { paths: delta.changedPaths, modeChanged: delta.modeChanged, ...(cumulative ? { cumulativeFrom: from } : {}) }; kind = 'repair';
    }
    // Full object names keep the digest identical in every clone; abbreviated ones
    // lengthen with the number of objects in the repository that runs git.
    const index = abbreviatedIndex ? [] : ['--full-index'];
    return { kind, previous: digest(session.history), from: { base: session.candidate.base, head: session.candidate.head, tree: session.candidate.tree },
      delta: digest(await git(cwd, 'diff', '--binary', ...index, '--no-renames', from, to)), proof };
  } catch (error) {
    if (cumulative) return undefined;
    throw error;
  }
}

// Trusted admission and local verify rederive every recorded exceptional edge.
export async function validateEconomySession(cwd, session, runGit = git) {
  if (session.version !== 3) return;
  for (let index = 0; index < session.history.length; index++) {
    const event = session.history[index];
    if (event.type === 'prepare') {
      const actual = await captureCommittedReviewCandidate(cwd, event.candidate.base, event.candidate.head, runGit);
      for (const key of ['base', 'head', 'tree', 'changedPaths', 'modeChanged']) demand(digest(actual[key]) === digest(event.candidate[key]), 'recorded candidate diff differs');
      const rules = await captureReviewRules(cwd, actual, runGit);
      demand(rules === undefined ? event.candidate.rules === undefined :
        event.candidate.rules !== undefined && digest(rules) === digest(event.candidate.rules), 'recorded policy or base rules differ');
      if (event.candidate.coverage) {
        const prefix = session.history.slice(0, session.history[index - 1]?.type === 'rules' ? index - 1 : index); const prior = prefix.findLast(item => item.type === 'prepare');
        const version = prefix.some(item => item.type === 'rules' || item.candidate?.rules?.version === 3) ? 3 : 2;
        const before = { ...session, version, candidate: prior.candidate, history: prefix, preparedAt: prior.at };
        const observed = { ...actual, rules, intent: event.intent, authorSessionId: event.authorSessionId };
        const recorded = digest(event.candidate.coverage); const kind = event.candidate.coverage.proof?.kind;
        const resolvedOwnerOutputs = (event.candidate.coverage.proof?.resolution ?? []).filter(ownerOutputCarrier);
        const edge = await captureCoverageEdge(cwd, before, observed, event.at, kind,
          { allowDerived: event.candidate.coverage.proof?.derived === true, resolvedOwnerOutputs });
        // An edge recorded before full-index digests replays through the abbreviated diff it was recorded with.
        const legacy = edge && !edge.proof.cumulativeFrom && digest(edge) !== recorded ? await captureCoverageEdge(cwd, before, observed, event.at, kind,
          { abbreviatedIndex: true, allowDerived: event.candidate.coverage.proof?.derived === true, resolvedOwnerOutputs }) : undefined;
        demand(edge && (digest(edge) === recorded || (legacy && digest(legacy) === recorded)), 'recorded coverage proof differs');
      }
    }
  }
}

export async function assertMergePreflight(cwd, candidate, { runGit = git, env = processEnvironment, forReceipt = false } = {}) {
  const main = (await runGit(cwd, 'rev-parse', '--verify', 'origin/main^{commit}')).trim();
  demand(SHA.test(main), 'origin/main commit identity is invalid');
  // A stacked candidate may be reviewed before its prerequisite lands. Hosted
  // admission still requires its exact pin on main before it can enter the queue.
  if (env.OPENLUP_STACK_BASE === candidate.base && !await ancestor(runGit, cwd, candidate.base, main)) {
    demand(!forReceipt, 'receipt requires the exact stack pin on origin/main. Fetch main, wait for the predecessor or use node scripts/agent-review-replay-stack.mjs after a squash.', 'merge_preflight');
    return;
  }
  let tree;
  try { tree = (await runGit(cwd, 'merge-tree', '--write-tree', main, candidate.head)).trim(); }
  catch (error) {
    if (error.code === 1) throw new Error('merge_preflight: candidate conflicts with origin/main; merge main and resolve before review or verification');
    throw new Error(`merge_preflight: cannot compute merge with origin/main: ${error.message}`);
  }
  demand(SHA.test(tree), 'merge preflight did not produce a tree', 'merge_preflight');
  const decision = await carryOverSourceReview(cwd, candidate, { base: main, tree, trustedMain: main }, runGit);
  demand(decision.ok, `clean merge cannot carry over source review: ${decision.reason}`, 'merge_preflight');
}

export function runReviewCommand(command, args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    const interrupt = () => child.kill('SIGINT'); const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    const cleanup = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', code => { cleanup(); resolve(code ?? 1); });
  });
}

export async function verifyCandidateCommand({ cwd, session, command, args = [], resource, env = processEnvironment, snapshot = captureSessionCandidate, run = runReviewCommand }) {
  demand(env.AI_RESOURCE_GATE_ACTIVE !== '1' && !env.OPENLUP_HEAVY_ACTIVE, 'nested verification inside the resource broker is refused');
  const deferOptions = await sessionLegacyDeferOptions(cwd, session);
  const before = await snapshot(cwd, session.candidate.base, { env }); const decision = verdict(session, before, Date.now(), deferOptions); demand(decision.ok, decision.reason, decision.code);
  await validateEconomySession(cwd, session);
  await assertMergePreflight(cwd, before, { env });
  if (resource) {
    const gated = resolveResourceGateInvocation({ cwd, profile: resource, command, args, env, requireBroker: true });
    command = gated.command;
    args = gated.args;
  }
  const code = await run(command, args, cwd, { ...env, OPENLUP_HEAVY_ACTIVE: cwd });
  await validateEconomySession(cwd, session);
  const after = await snapshot(cwd, before.base, { env }); const final = verdict(session, after, Date.now(), deferOptions); demand(final.ok, final.reason, final.code);
  return code;
}
