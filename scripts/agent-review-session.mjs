// Local Git and state adapters for native supervisor process evidence.
import { mkdir, open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { fileURLToPath } from 'node:url';
import { demand, explainSession, receiptBody, receiptSummary, recordRegroup, recordReport, verdict } from './agent-review-decide.mjs';
import {
  assertMergePreflight,
  captureCoverageEdge,
  runReviewCommand,
  sessionLegacyDeferOptions,
  validateEconomySession,
  verifyCandidateCommand,
} from './agent-review/coverage.mjs';
import {
  captureCommittedReviewCandidate,
  captureReviewRules,
  captureSessionCandidate,
  carryOverSourceReview,
  git,
  objectInput,
  replaceTreeBlobs,
} from './agent-review/git-candidate.mjs';
import { proveReviewIntegration } from './agent-review/integration.mjs';
import { extractSqlObjects } from './agent-review/sql-objects.mjs';
import { boundedJson, classifyAuthoredProductionPath, evaluateLocBudget, handleDefer, handlePrepare, handleStatus, parseDiffNumstat, saveState } from './agent-review/state.mjs';

// These literals anchor one-time transitions in trusted main's first-parent history.
const PORTABLE_REVIEW = 'openlup-portable-review-20261103';
const DERIVED_REVIEW = 'openlup-derived-review-20261110';
const RESLOT_OVERLAP_GUARD = 'openlup-reslot-overlap-20261126';
export const SESSION_POLICY_MARKERS = Object.freeze({ PORTABLE_REVIEW, DERIVED_REVIEW, RESLOT_OVERLAP_GUARD });

export {
  assertMergePreflight,
  captureCommittedReviewCandidate,
  captureCoverageEdge,
  captureReviewRules,
  captureSessionCandidate,
  carryOverSourceReview,
  classifyAuthoredProductionPath,
  evaluateLocBudget,
  extractSqlObjects,
  git,
  objectInput,
  parseDiffNumstat,
  proveReviewIntegration,
  replaceTreeBlobs,
  runReviewCommand,
  sessionLegacyDeferOptions,
  validateEconomySession,
  verifyCandidateCommand,
};

const SESSION_HELP = `Usage:
  node scripts/agent-review-session.mjs --help
  node scripts/agent-review-session.mjs prepare [--new] [--criteria-from <public-task.md>] [--loc-override <reason>] [intent.json]
  node scripts/agent-review-session.mjs status [--explain]
  node scripts/agent-review-session.mjs record <report.json>
  node scripts/agent-review-session.mjs defer <findingId> --to <target> --decision <ref> --reason <text>
  node scripts/agent-review-session.mjs regroup --summary <note> [--decision <ref> [--conditional | --ongoing] | --progress | --rethink <method>]
  node scripts/agent-review-session.mjs verify
  node scripts/agent-review-session.mjs receipt <PR>
  node scripts/agent-review-session.mjs verify-command [--resource PROFILE] -- <command> [args...]

status prints the raw recorded session JSON.
status --explain compares the recorded session with the local checkout without writing Git objects, running generators or claiming verify completion.`;

export async function sessionMain(argv = process.argv.slice(2), { cwd = process.cwd(), env = processEnvironment } = {}) {
  const [verb, ...args] = argv;
  if (verb === '--help' || verb === '-h' || verb === 'help') {
    demand(args.length === 0, 'use --help without extra arguments');
    console.log(SESSION_HELP); return 0;
  }
  demand(['prepare', 'record', 'defer', 'regroup', 'verify', 'status', 'receipt', 'verify-command'].includes(verb), 'use prepare [--new] [--criteria-from <public-task.md>] [--loc-override <reason>] <intent.json>, record <report.json>, defer <findingId> --to <target> --decision <ref> --reason <text>, regroup --summary <note> [--decision <ref> [--conditional | --ongoing] | --progress | --rethink <method>], verify, status [--explain], receipt <PR>, verify-command or --help');
  const directory = join(cwd, '.context', 'scratch', 'agent-review'); const path = join(directory, 'session.json');
  let lock;
  if (['prepare', 'record', 'defer', 'regroup'].includes(verb)) {
    await mkdir(directory, { recursive: true });
    try { lock = await open(join(directory, '.session.lock'), 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('invalid: session is busy; retry after the active transaction finishes'); throw error; }
  }
  try {
    let session; try { session = await boundedJson(path, 8 * 1024 * 1024); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (verb === 'prepare') return await handlePrepare({ cwd, env, directory, path, session, args });
    demand([2, 3].includes(session?.version), 'prepare a version-2 session before review');
    if (verb === 'regroup') {
      const rethink = args.length === 4 && args[2] === '--rethink' ? args[3] : undefined;
      const progress = rethink !== undefined || (args.length === 3 && args[2] === '--progress');
      const ongoing = args.length === 5 && args[4] === '--ongoing';
      const conditional = args.length === 5 && args[4] === '--conditional';
      const decision = (args.length === 4 || conditional || ongoing) && args[2] === '--decision' ? args[3]?.trim() : undefined;
      demand((progress || args.length === 2 || (decision && !decision.startsWith('--'))) &&
        args[0] === '--summary' && args[1]?.trim() && !args[1].trim().startsWith('--'), 'use regroup --summary <note> [--decision <ref> [--conditional | --ongoing] | --progress | --rethink <method>]');
      const options = await sessionLegacyDeferOptions(cwd, session);
      const observed = progress ? await captureSessionCandidate(cwd, undefined, { env }) : session.candidate;
      const { campaignAdvisory: campaign, nextAction } = explainSession(session, observed, Date.now(), options);
      demand(!progress || (rethink !== undefined ? campaign?.rethinkEligible : campaign?.progressEligible), 'progress unavailable. Check status --explain and the repair rules.');
      demand(!campaign?.awaitingReview && !campaign?.panelPending, nextAction);
      const superseding = session.history.at(-1)?.progress === true && decision;
      demand(!campaign?.regroupReady || superseding, 'regroup already recorded; prepare the new candidate');
      demand(!campaign?.materialAfterRegroup || !campaign.stopRepairs || decision || progress, nextAction);
      session = recordRegroup(session, args[1], Date.now(), decision, progress, conditional, { rethink, ongoing });
      await saveState(path, session);
      return 0;
    }
    if (verb === 'status') return await handleStatus({ cwd, env, session, args });
    if (verb === 'verify-command') {
      const resource = args[0] === '--resource' ? args.splice(0, 2)[1] : undefined;
      demand(args.shift() === '--' && args[0], 'verify-command [--resource PROFILE] -- CMD ARGS...');
      return verifyCandidateCommand({ cwd, session, command: args[0], args: args.slice(1), resource, env });
    }
    const observed = await captureSessionCandidate(cwd, session.candidate.base, { env });
    demand(observed.clean, 'commit source changes before review', 'dirty');
    demand(['base', 'head', 'tree'].every(key => observed[key] === session.candidate[key]), 'candidate changed; prepare again', 'stale');
    const deferOptions = await sessionLegacyDeferOptions(cwd, session);
    if (verb === 'record') {
      session = recordReport(session, await boundedJson(args[0]), Date.now(), deferOptions);
      await saveState(path, session);
      const { campaignAdvisory, nextAction } = explainSession(session, observed, Date.now(), deferOptions);
      if (campaignAdvisory?.stopRepairs) console.error(nextAction);
      return 0;
    }
    if (verb === 'defer') return await handleDefer({ path, session, args });
    await validateEconomySession(cwd, session);
    const decision = verdict(session, observed, Date.now(), deferOptions); demand(decision.ok, decision.reason, decision.code);
    if (verb === 'receipt') await assertMergePreflight(cwd, observed, { env, forReceipt: true });
    if (verb === 'receipt') console.log(receiptBody(receiptSummary(session, Number(args[0]), Date.now(), deferOptions), deferOptions));
    else console.log('reviewed');
    return 0;
  } finally { if (lock) { await lock.close(); await rm(join(directory, '.session.lock')); } }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) sessionMain().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
