// Native supervisor process evidence, not a signature or remote attestation.
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { NATIVE_CATALOG_CONTROLS } from './reviewed-platform-forward.ts';

export const REVIEW_RULES_VERSION = 3;
export const DEFER_HARDENING = 'openlup-defer-hardening-20261126';
export const ECONOMY_RECEIPT_MARKER = '<!-- openlup-native-review-receipt v3 -->';
export const COMPRESSED_RECEIPT_MARKER = '<!-- openlup-native-review-receipt v3 gzip -->';
export const RECEIPT_MARKER = '<!-- openlup-native-review-receipt v2 -->';
export const RECEIPT_DETAILS_HEADER = '<details><summary>Machine-readable receipt (verified by admission)</summary>';
const SHA = /^[a-f0-9]{40}$/u;
const RISKS = ['prose', 'routine', 'behavior', 'unknown'];
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function demand(ok, reason, code = 'invalid') { if (!ok) throw new Error(`${code}: ${reason}`); }
const IDENTITY_LIMIT = 4096;
const identity = value => typeof value === 'string' && value.trim().length > 0 && value.length <= IDENTITY_LIMIT;
const result = (ok, code, reason) => ({ ok, code, reason });
function sensitivePath(path) {
  return /^(?:\.github|config|db|supabase)(?:\/|$)/iu.test(path) || /\.sql$/iu.test(path) ||
    /(?:^|\/)(?:AGENTS|CLAUDE)(?:\.local)?\.(?:md|txt|rst)$/iu.test(path) ||
    /(?:^|\/)(?:CONTRIBUTING|SECURITY|AI_CONTRIBUTION_POLICY|AGENT_GUIDE)\.(?:md|txt|rst)$/iu.test(path) ||
    /^scripts\/(?:agent-review|check-|oss-|dco-|run-|merge-preview|verify-candidate|packages\/)/iu.test(path) ||
    /^(?:package(?:-lock)?\.json|\.git(?:attributes|ignore)|.*(?:config|policy|security|auth|migration|payment|checkout|subscription|permission|access|credential|secret|token|release|publish|deploy|schema|contract|account|login|otp|cardSetup|paymentCard|customer|invoice).*)$/iu.test(path) ||
    /^(?:packages\/core|server\/(?:bff|adapters|runtime|domains\/(?:accounting|customers|shipping))|src\/(?:integrations|pages\/account|domains\/(?:customers|shipping)))(?:\/|$)/iu.test(path) ||
    /^docs\/platform\/plans\/autonomous-reviewed-delivery/iu.test(path);
}
export function classifyRisk({ changedPaths = [], modeChanged = false }, risk = 'routine') {
  demand(RISKS.includes(risk), 'risk is invalid');
  return requiredReviewers(risk) === 2 ? risk : modeChanged || changedPaths.some(twoReviewerPath) ? 'behavior' : risk;
}
export function requiredReviewers(risk) { demand(RISKS.includes(risk), 'risk is invalid'); return risk === 'behavior' ? 2 : 1; }
// Replay v2 evidence with the classification used when it was recorded.
function legacyRequiredReviewers(risk) { demand(RISKS.includes(risk), 'risk is invalid'); return ['prose', 'routine'].includes(risk) ? 1 : 2; }
function legacyClassifyRisk({ changedPaths = [], modeChanged = false }, risk = 'routine') {
  return legacyRequiredReviewers(risk) === 2 ? risk : modeChanged || changedPaths.some(sensitivePath) ? 'behavior' : risk;
}
function candidateValid(candidate) {
  demand(candidate && ['base', 'head', 'tree'].every(key => SHA.test(candidate[key])) && Array.isArray(candidate.changedPaths) && candidate.changedPaths.every(identity), 'candidate is invalid');
}
function stateValid(session) { demand([2, 3].includes(session?.version), 'session version must be 2; a version-1 session from before 2026-10-19 cannot be converted: delete .context/scratch/agent-review/session.json and prepare again'); }
const latestPrepare = session => session.history.findLast(event => event.type === 'prepare');
const latestIntent = session => latestPrepare(session)?.intent ?? session.intent;
const authorIds = session => new Set([session.authorSessionId, ...session.history.filter(event => event.type === 'prepare').map(event => event.authorSessionId)]);
function currentReports(session) {
  const start = session.history.findLastIndex(event => event.type === 'prepare');
  return session.history.slice(start + 1).filter(event => event.type === 'report').map(event => event.report);
}
const DEFER_TARGETS = [
  /^#[1-9]\d*$/u,
  /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*#[1-9]\d*$/u,
  /^(?:PR|issue)[-#][1-9]\d*$/iu,
  /^docs\/(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.md(?:#[A-Za-z0-9_.:-]+)?$/u,
  /^(?:milestone|plan):[A-Za-z0-9][A-Za-z0-9_./:#-]*$/u,
  /^(?=[A-Za-z0-9-]*\d)[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+$/u,
];
const structuredDeferTarget = target => typeof target === 'string' &&
  !target.includes('..') &&
  DEFER_TARGETS.some(pattern => pattern.test(target));
const normalizeSummary = summary => summary.trim().replace(/\s+/gu, ' ').toLowerCase();
const isLegacyDefer = (base, options = {}) =>
  options.legacyDefer === true || Boolean(base && options.legacyDeferBases?.has(base));
function findingState(session, options = {}) {
  const open = new Map();
  const pendingDefer = new Map();
  const deferred = new Map();
  let openAtPrepare = new Set();
  const closedInCurrentRound = new Set();
  const confirmedDefersInCurrentRound = new Set();
  let currentBase = session.candidate?.base;
  for (const event of session.history) {
    if (event.type === 'prepare') {
      currentBase = event.candidate?.base;
      openAtPrepare = new Set(open.keys());
      closedInCurrentRound.clear();
      confirmedDefersInCurrentRound.clear();
    } else if (event.type === 'report') {
      for (const finding of event.report.findings) if (finding.material) {
        open.set(finding.id, { id: finding.id, summary: finding.summary, material: true });
        pendingDefer.delete(finding.id);
        deferred.delete(finding.id);
        closedInCurrentRound.delete(finding.id);
        confirmedDefersInCurrentRound.delete(finding.id);
      }
      for (const id of event.report.closes) {
        open.delete(id);
        if (openAtPrepare.has(id)) closedInCurrentRound.add(id);
      }
      for (const id of event.report.acceptsDefer ?? []) {
        const pending = pendingDefer.get(id);
        if (pending) {
          pendingDefer.delete(id);
          deferred.set(id, pending);
        }
        confirmedDefersInCurrentRound.add(id);
      }
    } else if (event.type === 'defer') {
      const prior = open.get(event.findingId);
      open.delete(event.findingId);
      const entry = {
        id: event.findingId,
        summary: prior?.summary ?? event.findingId,
        target: event.target,
        decision: event.decision,
        reason: event.reason,
        at: event.at,
      };
      if (isLegacyDefer(currentBase, options)) deferred.set(event.findingId, entry);
      else pendingDefer.set(event.findingId, entry);
    }
  }
  return { open, pendingDefer, deferred, openAtPrepare, closedInCurrentRound, confirmedDefersInCurrentRound };
}
function openFindings(session, options = {}) { return findingState(session, options).open; }
function roundFloorForPrepare(session, index, event, options = {}) {
  const fallback = candidateFloor(event.candidate, event.intent?.risk ?? 'routine');
  try {
    const nextPrepare = session.history.findIndex((item, pos) => pos > index && item.type === 'prepare');
    const end = nextPrepare === -1 ? session.history.length : nextPrepare;
    const sliceEnd = nextPrepare !== -1 && end > 0 && session.history[end - 1]?.type === 'rules' ? end - 1 : end;
    const history = session.history.slice(0, sliceEnd);
    const version = history.some(item => item.type === 'rules' || item.candidate?.rules?.version === 3) ? 3 : 2;
    if (version === 2) {
      return Math.max(
        legacyRequiredReviewers(legacyClassifyRisk(event.candidate, event.intent?.risk ?? 'routine')),
        event.candidate.integration ? 2 : 0,
      );
    }
    const slice = { ...session, version, history, candidate: event.candidate, preparedAt: event.at };
    return coverageRequirement(slice, options).floor;
  } catch {
    return fallback;
  }
}
export function classifyReportScope(report, candidate, { ordinaryAllowed = false, deltaDigest = undefined } = {}) {
  if (!report || report.cold !== true || !candidate || report.tree !== candidate.tree || !['PASS', 'FAIL'].includes(report.verdict)) {
    return 'invalid';
  }
  if (report.ordinary === undefined || report.ordinary === false) return 'full';
  if (report.ordinary === true) {
    if (!ordinaryAllowed) return 'disallowed-delta';
    return typeof deltaDigest === 'string' && deltaDigest.length > 0 && report.delta === deltaDigest ? 'delta' : 'invalid';
  }
  return 'invalid';
}
export function computeRegroupAdvisory(session, trailingFloor = undefined, options = {}) {
  const open = new Map();
  const findingSummaries = new Map();
  const closedIds = new Set();
  const closedSummaries = new Set();
  const cycles = [];
  let current = null;
  let activeFloor = candidateFloor(session.candidate, latestIntent(session)?.risk ?? 'routine');
  let activePolicy = {
    candidate: session.candidate,
    ordinaryAllowed: Boolean(session.candidate?.coverage?.delta &&
      (session.candidate.coverage.kind === 'repair'
        ? session.candidate.coverage.proof?.paths?.length
        : session.candidate.coverage.proof?.resolution?.length)),
    deltaDigest: session.candidate?.coverage?.delta,
    isV3: session.version === 3,
  };
  const pushCycle = (cycle, floorOverride, superseded = false) => {
    const floor = Math.max(1, floorOverride ?? cycle.floor);
    if (cycle.reports < floor && !(superseded && cycle.failedReports > 0)) return;
    const openIdsAfter = new Set(open.keys());
    let sameIdPersists = false;
    let repeatedClosed = false;
    for (const [id, summary] of open.entries()) {
      if (cycle.openIdsBefore.has(id)) {
        sameIdPersists = true;
      } else if (closedIds.has(id) || closedSummaries.has(summary)) {
        repeatedClosed = true;
      }
    }
    cycles.push({
      beforeSize: cycle.openBefore,
      afterSize: openIdsAfter.size,
      sameIdPersists,
      repeatedClosed,
    });
  };
  for (let index = 0; index < session.history.length; index++) {
    const event = session.history[index];
    if (event.type === 'prepare') {
      if (current) pushCycle(current, undefined, true);
      activeFloor = roundFloorForPrepare(session, index, event, options);
      const edge = event.candidate?.coverage;
      activePolicy = {
        candidate: event.candidate,
        ordinaryAllowed: Boolean(edge?.delta && (edge.kind === 'repair' ? edge.proof?.paths?.length : edge.proof?.resolution?.length)),
        deltaDigest: edge?.delta,
        isV3: Boolean(event.candidate?.rules?.version === 3 || session.history.slice(0, index + 1).some(item => item.type === 'rules')),
      };
      current = {
        openBefore: open.size,
        openIdsBefore: new Set(open.keys()),
        reports: 0,
        failedReports: 0,
        floor: activeFloor,
      };
    } else if (event.type === 'regroup') {
      cycles.length = 0;
      current = null;
    } else if (event.type === 'report') {
      if (!current) {
        current = {
          openBefore: open.size,
          openIdsBefore: new Set(open.keys()),
          reports: 0,
          failedReports: 0,
          floor: activeFloor,
        };
      }
      const scopeKind = activePolicy.isV3 && activePolicy.candidate
        ? classifyReportScope(event.report, activePolicy.candidate, {
            ordinaryAllowed: activePolicy.ordinaryAllowed,
            deltaDigest: activePolicy.deltaDigest,
          })
        : 'full';
      if (scopeKind === 'full' || scopeKind === 'delta') {
        current.reports += 1;
        if (event.report.verdict === 'FAIL') current.failedReports += 1;
      }
      for (const finding of event.report.findings) if (finding.material) {
        const normalized = normalizeSummary(finding.summary);
        open.set(finding.id, normalized);
        findingSummaries.set(finding.id, normalized);
      }
      for (const id of [...event.report.closes, ...(event.report.acceptsDefer ?? [])]) {
        const summary = open.get(id) ?? findingSummaries.get(id);
        open.delete(id);
        closedIds.add(id);
        if (summary) closedSummaries.add(summary);
      }
    }
  }
  if (current) pushCycle(current, trailingFloor, options.supersedeTrailing === true);
  let nonConvergingCycles = 0;
  for (let index = cycles.length - 1; index >= 0; index--) {
    const cycle = cycles[index];
    const nonConverging = cycle.beforeSize > 0 && (
      cycle.afterSize > cycle.beforeSize ||
      (cycle.afterSize >= cycle.beforeSize && (cycle.sameIdPersists || cycle.repeatedClosed))
    );
    if (nonConverging) nonConvergingCycles += 1;
    else break;
  }
  const triggered = nonConvergingCycles >= 2;
  return {
    triggered,
    nonConvergingCycles,
    reason: triggered ? `${nonConvergingCycles} consecutive repair cycles did not reduce open material findings; regroup before editing further.` : null,
  };
}
// Earlier source coverage narrows inspection, never the fresh reviewer floor.
const legacyReviewExpiry = session => Math.min(
  ...currentReports(session).filter(report => report.verdict === 'PASS').map(report => report.at + 86400000),
  session.candidate.integration?.expires ?? (currentReports(session).some(report => report.verdict === 'PASS') ? Infinity : session.preparedAt + 86400000),
);
const DAY = 86400000;
const CONTROL_PATHS = new Set([
  'AGENTS.md', 'CONTRIBUTING.md', 'docs/platform/AGENT_GUIDE.md',
  'docs/platform/DOCUMENTATION.md', 'docs/platform/DEVELOPMENT_AND_RELEASE.md',
  'docs/platform/plans/native-review-simplification-proposal.md',
  'docs/platform/plans/ci-base-move-and-receipts.md',
  'docs/platform/plans/oss-m19-review-economy.md',
  'docs/platform/plans/oss-m19-integration-trailer.md',
  '.gitleaksignore', 'packages/ui/smoke/neutrality.ts',
  'scripts/verification-plan.mjs',
  'packages/platform/test/packageBoundary.test.ts',
  'docs/platform/communications-conformance.mjs',
]);
export function protectedCoveragePath(path) {
  if (typeof path !== 'string' || /[\\\x00-\x1f\x7f]/u.test(path) || path.startsWith('/') || path.split('/').some(part => part === '.' || part === '..' || part === '')) return true;
  return sensitivePath(path) || TRUST_PATHS.some(pattern => pattern.test(path)) || CONTROL_PATHS.has(path) || NATIVE_CATALOG_CONTROLS.includes(path) ||
    /^(?:config|db|supabase|\.github|tests\/setup)(?:\/|$)/u.test(path) ||
    /^scripts\/(?:documentation-|reviewed-|ci-|ast-grep\/|agent-context\/|public-ci-|pgtap-|assert-coverage-|site-routes\.|platform-migration-manifest\.|run-|verify-|coverage-|disposable-|oss-|source-|packages\/)/u.test(path) ||
    /^packages\/[^/]+\/scripts\//u.test(path) || /\.api\.md$/u.test(path) ||
    /^docs\/platform\/plans\/autonomous-reviewed-delivery/u.test(path) ||
    /(?:^|\/)(?:AGENTS|AGENT_GUIDE|CLAUDE|CONTRIBUTING|SECURITY|AI_CONTRIBUTION_POLICY)(?:\.local)?\.(?:md|txt|rst)$/iu.test(path) ||
    /(?:manifest|lockfile|release-gates|budget)|\.sql$|(?:^|\/)migrations(?:\/|$)/iu.test(path) ||
    /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/u.test(path) ||
    /^(?:\.gitignore|\.gitattributes|\.npmrc|\.nvmrc|[^/]*config\.[^/]+)$/u.test(path);
}
// Reader-guide pages ship to npm and the website unchanged, so they keep one review like a rule file (D7).
const RULE_FILE = /(?:^|\/)(?:AGENTS|AGENT_GUIDE|CLAUDE|GEMINI|CONTRIBUTING|SECURITY|AI_CONTRIBUTION_POLICY)(?:\.local)?\.(?:md|txt|rst)$|^\.github\/.*\.md$|(?:^|\/)(?:\.claude|\.agents|\.codex)\/|(?:^|\/)\.cursor\/rules(?:\/|$)|(?:^|\/)SKILL\.md$|^packages\/core\/docs\/guide\/.+\.md$/iu;
const twoReviewerPath = path => protectedCoveragePath(path) && !/\.md$/iu.test(path);
export const deltaFloor = (paths, modeChanged = false) => modeChanged || paths.some(twoReviewerPath) ? 2 : paths.every(path => /\.md$/iu.test(path) && !RULE_FILE.test(path)) ? 0 : 1;
export const candidateFloor = (candidate, risk) => requiredReviewers(classifyRisk(candidate, risk)) === 2 ? 2 : deltaFloor(candidate.changedPaths ?? [], candidate.modeChanged);
export function fullReviewReports(session) {
  const reports = currentReports(session).filter(report => classifyReportScope(report, session.candidate) === 'full');
  return reports.length > 0 && reports.length >= candidateFloor(session.candidate, latestIntent(session).risk) ? reports : undefined;
}
function prefixSession(session, end) {
  const history = session.history.slice(0, end); const event = history.findLast(item => item.type === 'prepare');
  demand(event, 'coverage prefix has no candidate');
  const version = history.some(item => item.type === 'rules' || item.candidate?.rules?.version === 3) ? 3 : 2;
  return { ...session, version, history, candidate: event.candidate, preparedAt: event.at };
}
export function cumulativeRepairPrefix(session) {
  const { candidate, intent, authorSessionId } = latestPrepare(session);
  const reports = currentReports(session);
  if (!candidate.coverage || !reports.some(report => report.verdict === 'FAIL') ||
    !reports.every(report => classifyReportScope(report, candidate, { ordinaryAllowed: true, deltaDigest: candidate.coverage.delta }) === 'delta')) {
    return undefined;
  }
  const intentDigest = digest(intent);
  let repair = candidate.coverage;
  let end = session.history.findLastIndex(event => event.type === 'prepare');
  for (let index = end - 1; index >= 0; index--) {
    const prior = session.history[index];
    if (prior.type !== 'prepare') continue;
    if (repair?.kind !== 'repair' || repair.from?.head !== prior.candidate.head) return undefined;
    if (prior.candidate.base !== candidate.base || prior.candidate.rules?.base !== candidate.rules?.base ||
      prior.authorSessionId !== authorSessionId || digest(prior.intent) !== intentDigest) return undefined;
    const prefix = prefixSession(session, end);
    if (fullReviewReports(prefix)) return prefix;
    repair = prior.candidate.coverage;
    end = index;
  }
}
function resolveCoveragePolicy(session, options = {}) {
  demand(digest(session.candidate) === digest(latestPrepare(session)?.candidate), 'candidate differs from history');
  const start = session.history.findLastIndex(event => event.type === 'prepare');
  const event = session.history[start]; demand(event, 'missing prepare');
  const candidate = event.candidate;
  const edge = candidate.coverage; let inherited; let floor = candidateFloor(candidate, event.intent.risk);
  let scope = 'full'; let deltaPaths; let deltaDigest; let modeChanged = Boolean(candidate.modeChanged);
  // Restarting an invalid review on this head must not drop its full-review floor.
  const previousHead = session.history.findLastIndex(item => item.type === 'prepare' && item.candidate.head !== candidate.head);
  const firstOnHead = session.history.findIndex((item, index) => index > previousHead && item.type === 'prepare');
  const progressElevated = session.history[firstOnHead - 1]?.progress === true;
  if (progressElevated) {
    demand(!edge, 'progress requires a full review');
    floor = Math.max(1, floor);
  }
  if (edge) {
    demand(start > 0 && candidate.rules?.version === 3, 'missing enabled coverage policy');
    const prior = prefixSession(session, session.history[start - 1]?.type === 'rules' ? start - 1 : start);
    demand(edge.previous === digest(prior.history) && digest(edge.from) === digest({ base: prior.candidate.base, head: prior.candidate.head, tree: prior.candidate.tree }), 'coverage prefix differs');
    demand(digest(event.intent) === digest(latestIntent(prior)) && event.authorSessionId === latestPrepare(prior).authorSessionId, 'coverage intent or author changed');
    const decision = verdict(prior, prior.candidate, event.at, options);
    const cumulativeFrom = edge.proof?.cumulativeFrom;
    const repair = cumulativeFrom === undefined ? prior : cumulativeRepairPrefix(prior);
    demand(cumulativeFrom === undefined || (edge.kind === 'repair' && decision.code === 'needs_agent_review' && repair?.candidate.head === cumulativeFrom), 'cumulative repair prefix differs');
    const priorFull = !decision.ok && edge.kind === 'repair' && repair ? fullReviewReports(repair) : undefined;
    demand(decision.ok || priorFull, 'prior coverage is incomplete or unresolved');
    const portable = edge.kind === 'integration' && ['portable-git', 'portable-registry-union', 'portable-derived', 'portable-resolution'].includes(edge.proof?.kind);
    inherited = priorFull ? {
      earliest: Math.min(...priorFull.map(report => report.at)), expires: Math.min(...priorFull.map(report => report.at + DAY)),
      base: repair.candidate.base, paths: repair.candidate.changedPaths,
    } : prior.version === 2 && portable ? {
      earliest: Math.min(...currentReports(prior).filter(report => report.verdict === 'PASS').map(report => report.at)),
      expires: legacyReviewExpiry(prior), base: prior.candidate.base, paths: prior.candidate.changedPaths,
    } : coverageState(prior, options);
    if (!portable) demand(prior.candidate.rules?.version === 3, 'coverage policy changed');
    if (edge.kind === 'integration') {
      demand(candidate.integration && (portable || ['git', 'registry-union', 'derived', 'resolution'].includes(edge.proof?.kind)) && edge.proof.tree === candidate.tree, 'integration proof missing'); floor = 0; scope = edge.proof.kind;
    } else demand(edge.kind === 'repair' && candidate.base === prior.candidate.base && candidate.rules.base === prior.candidate.rules.base && edge.proof?.paths?.length > 0, 'repair delta is missing');
    const delta = edge.kind === 'repair' ? edge.proof.paths : edge.proof.resolution;
    if (delta) {
      floor = deltaFloor(delta, edge.proof.modeChanged === true);
      const anchor = priorFull ? repair : prior;
      const anchorFull = priorFull ?? fullReviewReports(prior);
      if (edge.kind === 'repair' && anchorFull) {
        const anchorHasPass = anchorFull.some(report => report.verdict === 'PASS');
        const anchorProtected = anchor.candidate.modeChanged === true || anchor.candidate.changedPaths.some(twoReviewerPath);
        const addsNewProtected = delta.some(path => twoReviewerPath(path) && !anchor.candidate.changedPaths.includes(path));
        if (!anchorHasPass && anchorProtected) {
          floor = 2;
        } else if (edge.proof.modeChanged !== true && !addsNewProtected) {
          if (floor === 0 && !decision.ok) floor = 1;
          else if (floor !== 0) floor = 1;
        }
      }
      if (edge.kind === 'integration' && edge.proof.reslotOverlap === true &&
        edge.proof.derived === true && edge.proof.modeChanged !== true &&
        delta.every(path => path.endsWith('.sql')) && floor !== 0) floor = 1;
      scope = edge.kind === 'repair' ? 'repair-delta' : 'resolution-delta';
      deltaPaths = delta; deltaDigest = edge.delta; modeChanged = edge.proof.modeChanged === true;
    }
  }
  const policyDeltaPaths = deltaPaths;
  const policyDeltaDigest = deltaDigest;
  const ordinaryAllowed = Boolean(policyDeltaPaths && policyDeltaDigest);
  const roundReports = currentReports(session);
  const hasValidFullPass = roundReports.some(report =>
    report.verdict === 'PASS' && classifyReportScope(report, candidate, { ordinaryAllowed, deltaDigest: policyDeltaDigest }) === 'full');
  const roundRequiresPass = roundReports.some(report => {
    const kind = classifyReportScope(report, candidate, { ordinaryAllowed, deltaDigest: policyDeltaDigest });
    return report.verdict === 'FAIL' || kind === 'disallowed-delta' || kind === 'invalid' || report.closes.length > 0 || (report.acceptsDefer?.length ?? 0) > 0;
  });
  if (policyDeltaPaths && hasValidFullPass) {
    inherited = undefined;
    floor = candidateFloor(candidate, event.intent.risk);
    scope = 'full';
    deltaPaths = undefined;
    deltaDigest = undefined;
    modeChanged = Boolean(candidate.modeChanged);
  }
  if (floor === 0 && ((policyDeltaPaths && hasValidFullPass && progressElevated) || roundRequiresPass || (!policyDeltaPaths && progressElevated))) {
    floor = 1;
  }
  return {
    candidate, event, inherited, floor, scope, deltaPaths, deltaDigest, modeChanged,
    policyOrdinaryAllowed: ordinaryAllowed, policyDeltaPaths, policyDeltaDigest,
  };
}
export function coverageRequirement(session, options = {}, policy = resolveCoveragePolicy(session, options)) {
  const { candidate, inherited, floor, scope, deltaPaths, deltaDigest, modeChanged, policyOrdinaryAllowed, policyDeltaPaths, policyDeltaDigest } = policy;
  const passes = currentReports(session).filter(report => report.verdict === 'PASS');
  demand(passes.every(report => report.ordinary === undefined || report.ordinary === false || report.ordinary === true), 'review scope must be full or delta-only');
  const fullReports = passes.filter(report => classifyReportScope(report, candidate, { ordinaryAllowed: policyOrdinaryAllowed, deltaDigest: policyDeltaDigest }) === 'full');
  const deltaReports = policyOrdinaryAllowed ? passes.filter(report => report.ordinary === true) : [];
  if (policyDeltaPaths) {
    demand(deltaReports.every(report => classifyReportScope(report, candidate, { ordinaryAllowed: policyOrdinaryAllowed, deltaDigest: policyDeltaDigest }) === 'delta'), 'delta reviewer must confirm the exact delta');
  }
  const reports = policyDeltaPaths && !fullReports.length ? deltaReports : fullReports;
  return { candidate, event: policy.event, inherited, floor, reports, scope, deltaPaths, deltaDigest, modeChanged };
}
export function coverageState(session, options = {}) {
  const { candidate, inherited, floor, reports } = coverageRequirement(session, options);
  demand(reports.length >= floor, `${floor} independent PASS reports required`, 'needs_agent_review');
  const earliest = inherited?.earliest ?? (reports.length ? Math.min(...reports.map(report => report.at)) : session.preparedAt);
  const expires = Math.min(inherited?.expires ?? Infinity, ...(reports.length ? reports.map(report => report.at + DAY) : [earliest + DAY]), candidate.integration?.expires ?? Infinity);
  return { earliest, expires, base: inherited?.base ?? candidate.base, paths: [...new Set([...(inherited?.paths ?? []), ...candidate.changedPaths])] };
}
const reviewExpiry = (session, options = {}) => session.version === 3 ? coverageState(session, options).expires : legacyReviewExpiry(session);
export function integrationReviewContext(session, observed, { parents, baseAncestor, mechanical = false }, now, options = {}) {
  if (!session || !verdict(session, session.candidate, now, options).ok || !baseAncestor ||
    digest(latestIntent(session)) !== digest(observed.intent) ||
    latestPrepare(session).authorSessionId !== observed.authorSessionId ||
    !Array.isArray(parents) || parents.length !== 2 || parents[0] !== session.candidate.head || parents[1] !== observed.base ||
    observed.base === session.candidate.base) return undefined;
  return { base: session.candidate.base, head: session.candidate.head, tree: session.candidate.tree, expires: reviewExpiry(session, options), mechanical };
}
export function prepareCandidate(session, observed, now, fresh = false, options = {}) {
  candidateValid(observed); demand(Number.isFinite(now), 'prepare time is invalid'); demand(observed.clean, 'commit source changes before prepare', 'dirty');
  for (const [field, value] of [['authorSessionId', observed.authorSessionId], ['intent.criteria', observed.intent?.criteria]]) {
    if (typeof value === 'string' && value.length > IDENTITY_LIMIT && value.trim())
      demand(false, `${field} is ${value.length} characters (limit ${IDENTITY_LIMIT.toLocaleString('en-US')}); shorten it`);
  }
  demand(identity(observed.authorSessionId) && identity(observed.intent?.criteria), 'author and intent.criteria are required');
  const intent = observed.intent; classifyRisk(observed, intent.risk);
  if (session) {
    stateValid(session);
    demand(session.history.every(event => event.at <= now), 'prepare time is invalid');
    if (!fresh) {
      demand((latestPrepare(session)?.authorSessionId ?? session.authorSessionId) === observed.authorSessionId && digest(latestIntent(session)) === digest(intent), 'author or intent changed; use prepare --new');
      if (session.candidate.tree === observed.tree && session.candidate.head === observed.head && session.candidate.base === observed.base) return structuredClone(session);
    }
  }
  if (observed.integration) {
    const expected = integrationReviewContext(session, observed, { parents: [session?.candidate.head, observed.base], baseAncestor: true, mechanical: observed.integration.mechanical === true }, now, options);
    demand(!fresh && expected && digest(expected) === digest(observed.integration), 'integration coverage is invalid');
  }
  const { authorSessionId, intent: ignored, ...candidate } = observed;
  const next = session ? structuredClone(session) : { version: 2, authorSessionId, intent, history: [] };
  if (candidate.rules?.version === 3) {
    if (next.version === 2) next.history.push({ type: 'rules', version: 3, at: now });
    next.version = 3;
  }
  next.candidate = candidate; next.preparedAt = now;
  next.history.push({ type: 'prepare', intent, candidate, authorSessionId, at: now });
  return next;
}
export function recordReport(session, report, now, options = {}) {
  stateValid(session);
  demand(report && identity(report.reviewer) && !authorIds(session).has(report.reviewer) && report.cold === true, 'reviewer must be cold and independent of the author');
  demand(identity(report.documentation), 'documentation assessment is required');
  demand(!(session.version === 3 ? currentReports(session).some(prior => prior.reviewer === report.reviewer) :
    session.history.some(event => event.type === 'report' && event.report.reviewer === report.reviewer)),
  session.version === 3 ? 'reviewer id already used in this round' : 'reviewer id already used in this session');
  demand(report.tree === session.candidate.tree && ['PASS', 'FAIL'].includes(report.verdict), 'report tree or verdict differs');
  demand(Number.isFinite(now) && now >= session.preparedAt && session.history.every(event => event.at <= now), 'report time is invalid');
  demand(Array.isArray(report.findings) && Array.isArray(report.closes), 'findings and closes must be arrays');
  if (report.acceptsDefer !== undefined) {
    demand(Array.isArray(report.acceptsDefer) && report.acceptsDefer.every(identity) && new Set(report.acceptsDefer).size === report.acceptsDefer.length, 'acceptsDefer must be an array of unique finding ids');
    demand(report.verdict === 'PASS', 'acceptsDefer is only valid on PASS reports');
  }
  const findingIds = new Set(report.findings.map(finding => finding.id));
  demand(report.findings.every(finding => identity(finding.id) && identity(finding.summary) && typeof finding.material === 'boolean') && findingIds.size === report.findings.length, 'findings need unique stable ids, summaries and material flags');
  const prior = session.history.filter(event => event.type === 'report').flatMap(event => event.report.findings);
  demand(report.findings.every(finding => prior.every(old => old.id !== finding.id || digest(old) === digest(finding))), 'finding id changed meaning');
  const { open, pendingDefer, closedInCurrentRound, confirmedDefersInCurrentRound } = findingState(session, options);
  const closesSet = new Set(report.closes);
  demand(closesSet.size === report.closes.length && report.closes.every(id => !findingIds.has(id) && (open.has(id) || closedInCurrentRound.has(id))), 'closes must name open material findings');
  const acceptsDefer = report.acceptsDefer ?? [];
  demand(acceptsDefer.every(id => !findingIds.has(id) && !closesSet.has(id) && (pendingDefer.has(id) || confirmedDefersInCurrentRound.has(id))), 'acceptsDefer must name pending deferred material findings');
  const next = structuredClone(session); next.history.push({ type: 'report', at: now, report: { ...report, at: now } }); return next;
}
export function deferFinding(session, { findingId, target, decision, reason }, now) {
  stateValid(session);
  demand(identity(findingId) && identity(target) && identity(decision) && identity(reason), 'defer requires findingId, target, decision, and reason');
  demand(structuredDeferTarget(target), 'defer target must reference a structured issue, PR, doc anchor, milestone/plan, or slice ID');
  demand(Number.isFinite(now) && now >= session.preparedAt && session.history.every(event => event.at <= now), 'defer time is invalid');
  const { open } = findingState(session);
  demand(open.has(findingId), 'defer must name an open material finding');
  const next = structuredClone(session);
  next.history.push({ type: 'defer', at: now, findingId, target, decision, reason });
  return next;
}
function validateContinuation(event, strategies) {
  if (event.ongoing !== undefined) {
    demand(event.ongoing === true && !event.progress && !event.conditional &&
      identity(event.decision) && !event.decision.trim().startsWith('--'), 'ongoing requires a fresh decision reference');
  }
  if (event.rethink !== undefined) {
    demand(event.progress === true && event.decision === undefined && !event.conditional &&
      identity(event.rethink) && !event.rethink.trim().startsWith('--'), 'rethink requires a new method');
    const key = normalizeSummary(event.rethink);
    demand(!strategies.has(key), 'rethink requires a different method');
    strategies.add(key);
  }
}

export function recordRegroup(session, summary, now, decision, progress = false, conditional = false, { rethink, ongoing } = {}) {
  stateValid(session);
  if (typeof summary === 'string' && summary.length > IDENTITY_LIMIT && summary.trim()) {
    demand(false, `regroup summary is ${summary.length} characters (limit ${IDENTITY_LIMIT.toLocaleString('en-US')}); shorten it`);
  }
  demand(identity(summary), 'regroup requires a non-empty summary');
  demand(Number.isFinite(now) && now >= session.preparedAt && session.history.every(event => event.at <= now), 'regroup time is invalid');
  const next = structuredClone(session);
  demand(!conditional || (identity(decision) && !progress && !decision.trim().startsWith('--')), 'conditional requires a fresh decision reference');
  if (decision !== undefined) {
    demand(identity(decision) && !session.history.some(event => event.type === 'regroup' && event.decision === decision.trim()),
      'use a fresh decision reference for this regroup');
  }
  const event = { type: 'regroup', at: now, summary, ...(conditional && { conditional }),
    ...(progress && { progress }), ...(ongoing && { ongoing }), ...(rethink !== undefined && { rethink }),
    ...(decision === undefined ? {} : { decision: decision.trim() }) };
  validateContinuation(event, new Set(session.history.filter(item => item.rethink).map(item => normalizeSummary(item.rethink))));
  next.history.push(event);
  return next;
}
function validateHistory(session, options = {}) {
  let candidate; let enabled = false; const findings = new Map(); const open = new Set();
  const pendingDefer = new Set();
  let openAtPrepare = new Set(); const closedInCurrentRound = new Set();
  const confirmedDefersInCurrentRound = new Set();
  const rulings = new Set();
  const strategies = new Set();
  for (const event of session.history) {
    demand(['prepare', 'report', 'continue', 'rules', 'renew', 'defer', 'regroup'].includes(event.type), 'unknown history event');
    if (event.type === 'rules') { demand(event.version === 3, 'unknown rules transition'); enabled = true; }
    if (event.type === 'prepare') {
      candidate = event.candidate; candidateValid(candidate); enabled ||= candidate.rules?.version === 3;
      openAtPrepare = new Set(open); closedInCurrentRound.clear(); confirmedDefersInCurrentRound.clear();
    }
    if (event.type === 'regroup') {
      demand(identity(event.summary), 'invalid historical regroup summary');
      validateContinuation(event, strategies);
      if (event.conditional !== undefined || event.ongoing) {
        demand((event.conditional === true || event.ongoing === true) && !event.progress && identity(event.decision) &&
          !event.decision.trim().startsWith('--') && !rulings.has(event.decision.trim()), 'invalid conditional ruling');
      }
      if (identity(event.decision)) rulings.add(event.decision.trim());
      continue;
    }
    if (event.type === 'defer') {
      const legacy = isLegacyDefer(candidate?.base, options);
      demand(identity(event.findingId) && identity(event.target) && (legacy || structuredDeferTarget(event.target)) && identity(event.decision) && identity(event.reason) && open.has(event.findingId), 'invalid historical finding deferral');
      open.delete(event.findingId);
      if (!legacy) pendingDefer.add(event.findingId);
      continue;
    }
    if (event.type !== 'report') continue;
    const report = event.report;
    if (enabled) demand(identity(report.documentation), 'documentation assessment is required');
    demand(candidate && report.tree === candidate.tree && report.at === event.at && ['PASS', 'FAIL'].includes(report.verdict) &&
      Array.isArray(report.findings) && Array.isArray(report.closes), 'report differs from its historical candidate');
    if (report.acceptsDefer !== undefined) {
      demand(Array.isArray(report.acceptsDefer) && report.acceptsDefer.every(identity) &&
        new Set(report.acceptsDefer).size === report.acceptsDefer.length && report.verdict === 'PASS', 'invalid historical acceptsDefer');
    }
    const findingIds = new Set();
    for (const finding of report.findings) {
      demand(identity(finding.id) && identity(finding.summary) && typeof finding.material === 'boolean' &&
        (!findings.has(finding.id) || digest(findings.get(finding.id)) === digest(finding)), 'finding changed meaning');
      findings.set(finding.id, finding);
      findingIds.add(finding.id);
    }
    const closesSet = new Set(report.closes);
    demand(closesSet.size === report.closes.length && report.closes.every(id => !findingIds.has(id) && (open.has(id) || closedInCurrentRound.has(id))), 'invalid historical finding closure');
    const acceptsDefer = report.acceptsDefer ?? [];
    demand(acceptsDefer.every(id => !findingIds.has(id) && !closesSet.has(id) && (pendingDefer.has(id) || confirmedDefersInCurrentRound.has(id))), 'invalid historical acceptsDefer');
    for (const finding of report.findings) if (finding.material) {
      open.add(finding.id);
      pendingDefer.delete(finding.id);
      closedInCurrentRound.delete(finding.id);
      confirmedDefersInCurrentRound.delete(finding.id);
    }
    for (const id of report.closes) { open.delete(id); if (openAtPrepare.has(id)) closedInCurrentRound.add(id); }
    for (const id of acceptsDefer) { pendingDefer.delete(id); confirmedDefersInCurrentRound.add(id); }
  }
}
function validateSessionReports(session, now, options = {}) {
  const identities = authorIds(session);
  const round = new Set();
  for (const event of session.history) {
    if (event.type === 'prepare') round.clear();
    if (event.type !== 'report') continue;
    demand(event.report.cold === true && identity(event.report.reviewer) && !identities.has(event.report.reviewer), 'reviewer must be cold and independent of the author');
    demand(!round.has(event.report.reviewer), 'reviewer id already used in this round'); round.add(event.report.reviewer);
    if (session.version === 2) identities.add(event.report.reviewer);
  }
  demand(session.history.every((event, index) => Number.isFinite(event.at) && event.at <= now && (index === 0 || event.at >= session.history[index - 1].at)), 'history time is invalid');
  if (session.version === 3) validateHistory(session, options);
}
export function verdict(session, observed, now, options = {}) {
  try {
    stateValid(session); candidateValid(observed); demand(Number.isFinite(now), 'verification time is invalid');
    if (!observed.clean) return result(false, 'dirty', 'commit source changes before verification');
    if (['base', 'head', 'tree'].some(key => session.candidate[key] !== observed[key])) return result(false, 'stale', 'candidate changed; prepare and re-review');
    validateSessionReports(session, now, options);
    if (session.version === 3) {
      coverageState(session, options);
      const { open, pendingDefer } = findingState(session, options);
      if (open.size) return result(false, 'needs_agent_review', 'close every material finding');
      if (pendingDefer.size) return result(false, 'needs_agent_review', 'confirm every deferred material finding in a cold PASS report (acceptsDefer)');
      return result(true, 'reviewed', 'reviewed');
    }
    const reports = currentReports(session).filter(report => report.verdict === 'PASS');
    const floor = Math.max(legacyRequiredReviewers(legacyClassifyRisk(observed, latestIntent(session).risk)), session.candidate.integration ? 2 : 0);
    if (reports.length < floor) return result(false, 'needs_agent_review', `${floor} independent PASS reports required`);
    if (reports.some(report => report.at > now)) return result(false, 'invalid', 'report is from the future');
    const { open, pendingDefer } = findingState(session, options);
    if (open.size) return result(false, 'needs_agent_review', 'close every material finding');
    if (pendingDefer.size) return result(false, 'needs_agent_review', 'confirm every deferred material finding in a cold PASS report (acceptsDefer)');
    return result(true, 'reviewed', 'reviewed');
  } catch (error) { return result(false, error.message.startsWith('needs_agent_review:') ? 'needs_agent_review' : 'invalid', error.message); }
}
// Evidence for a single additional repair, never proof of authority or a PASS.
// Return the first unmet condition. A plain ruling never inherits an older grant.
const COUNT_BLOCKER = 'Open material count did not fall to a smaller positive number.';

function progressBlocker(session, options, repeatableAnchor, rethink = false) {
  const { history } = session;
  const anchor = history.findLastIndex(event => event.type === 'regroup');
  const ruling = history[anchor];
  if (session.version !== 3 || anchor < 1) return 'No supported regroup.';
  if (ruling.progress && anchor !== repeatableAnchor) return 'Continuation spent or superseded by later evidence.';
  if (!ruling.progress && !ruling.conditional && !ruling.ongoing && (ruling.decision || history.slice(0, anchor).some(event => event.type === 'regroup'))) {
    return 'No conditional repair in the latest ruling.';
  }
  if (history.some(event => event.type === 'defer')) return 'Deferral in review history.';
  const prior = prefixSession(session, anchor);
  const old = latestPrepare(prior);
  const next = history[anchor + 1];
  if (next?.type !== 'prepare' || history.slice(anchor + 2).some(event => event.type !== 'report')) return 'Intervening evidence.';
  if ((rethink || ruling.ongoing) && (anchor !== repeatableAnchor || old.candidate.base !== next.candidate.base)) return 'Requires a repeatable chain on the same base.';
  if (classifyRisk(old.candidate, old.intent.risk) !== classifyRisk(next.candidate, next.intent.risk)) return 'Risk changed.';
  if (old.authorSessionId !== next.authorSessionId || digest(old.intent) !== digest(next.intent)) return 'Author or intent changed.';
  if (old.candidate.head === next.candidate.head || old.candidate.tree === next.candidate.tree) return 'No distinct repair.';
  const complete = round => {
    const reports = fullReviewReports(round);
    return round.version === 3 && reports && reports.length === currentReports(round).length &&
      reports.every(report => classifyReportScope(report, round.candidate) === 'full') &&
      reports.some(report => report.verdict === 'FAIL');
  };
  if (!complete(prior)) return 'Previous head lacks a full panel.';
  if (!complete(session)) return 'Current head lacks a full panel. Delta votes cannot count as full.';
  try {
    // Validate edges, but scope describes available PASS credit, not the FAIL panel.
    coverageRequirement(prior, options);
    coverageRequirement(session, options);
  } catch { return 'Invalid review coverage.'; }
  const previous = findingState(prior, options).open;
  const remaining = findingState(session, options).open;
  const closed = new Set(currentReports(session).flatMap(report => report.closes));
  if (![...previous.keys()].every(id => closed.has(id))) return 'Missing explicit closure.';
  if (!remaining.size) return COUNT_BLOCKER;
  const known = prior.history.flatMap(event => event.report?.findings ?? []);
  const distinct = currentReports(session).every(report => report.findings.every(item => !item.material ||
    !known.some(oldItem => oldItem.id === item.id || normalizeSummary(oldItem.summary) === normalizeSummary(item.summary))));
  if (!distinct) return 'Repeated finding ID or summary.';
  if (rethink) return remaining.size >= previous.size ? undefined : 'Use progress for shrinking findings.';
  return remaining.size < previous.size ? undefined : COUNT_BLOCKER;
}

// A regroup is about the next distinct candidate. Remaining votes still
// describe the old head. Only a successful prepare can spend the continuation.
function campaignAdvice(session, options, needsReview, panelIncomplete) {
  const failed = new Set();
  const qualifiedBefore = index => {
    const prior = prefixSession(session, session.history[index - 1]?.type === 'rules' ? index - 1 : index);
    return verdict(prior, prior.candidate, session.history[index].at, options).ok;
  };
  let head;
  let regroupReady = false;
  let reviewingRegroup = false;
  // Only a plain chain or an explicit ongoing ruling can repeat. Ignored history and one-shot
  // owner rulings must never mint another continuation.
  let repeatableAnchor = -1;
  for (const [index, event] of session.history.entries()) {
    if (event.type === 'prepare' && event.candidate.head !== head) {
      if (reviewingRegroup && failed.size) {
        // Older sessions could replace a failed successor before it qualified.
        reviewingRegroup = !qualifiedBefore(index);
      } else {
        reviewingRegroup = regroupReady;
      }
      head = event.candidate.head;
      regroupReady = false;
    } else if (event.type === 'regroup' && failed.size) {
      // Older CLIs accepted a summary alone while the failed successor still needed a ruling.
      if (event.progress === true) {
        const successor = session.history[index + 1];
        const prior = session.history[index - 1];
        const bound = latestPrepare(prefixSession(session, index));
        if (event.decision !== undefined || !reviewingRegroup || prior.type !== 'report' || (successor && (successor.type !== 'prepare' ||
          successor.candidate.base !== bound.candidate.base || successor.candidate.head === bound.candidate.head ||
          classifyRisk(successor.candidate, successor.intent.risk) !== classifyRisk(bound.candidate, bound.intent.risk) ||
          successor.candidate.tree === bound.candidate.tree || successor.authorSessionId !== bound.authorSessionId ||
          digest(successor.intent) !== digest(bound.intent))) ||
          progressBlocker(prefixSession(session, index), options, repeatableAnchor, event.rethink !== undefined)) continue;
        const previous = session.history.findLastIndex((item, i) => i < index && item.type === 'regroup');
        if (previous === repeatableAnchor && latestPrepare(prefixSession(session, previous)).candidate.base === bound.candidate.base) {
          repeatableAnchor = index;
        }
      } else if (reviewingRegroup && !identity(event.decision) && !qualifiedBefore(index)) continue;
      if (event.ongoing === true || (event.progress === undefined && event.decision === undefined && index === session.history.findIndex(item => item.type === 'regroup'))) {
        repeatableAnchor = index;
      }
      regroupReady = true;
      reviewingRegroup = false;
      failed.clear();
    } else if (event.type === 'report' && event.report.verdict === 'FAIL' && !regroupReady) {
      // A carried FAIL counts even when a parallel closure arrived first.
      failed.add(head);
    }
  }
  const findings = findingState(session, options);
  const unresolved = findings.open.size > 0 || findings.pendingDefer.size > 0;
  const pending = unresolved || needsReview;
  const materialAfterRegroup = reviewingRegroup && pending && failed.size > 0;
  const awaitingReview = reviewingRegroup && pending && failed.size === 0;
  // Keep the recorded decision, but finish the failed panel before releasing a writer.
  // PASS credit and completed reviews are different counts.
  const panel = currentReports(session);
  // A legacy replacement may carry an earlier failure with no panel of its own.
  const panelPending = regroupReady && panel.some(report => report.verdict === 'FAIL') && panelIncomplete;
  const stopRepairs = panelPending || materialAfterRegroup || awaitingReview ||
    (failed.size >= 2 && (unresolved || (failed.has(head) && needsReview)));
  const campaignAdvisory = {
    failedCandidates: failed.size, failedHeads: [...failed].slice(-2), materialAfterRegroup,
    awaitingReview, regroupReady: regroupReady && pending && !panelPending, stopRepairs,
    ...(panelPending ? { panelPending: true } : {}),
  };
  return { findings, campaignAdvisory, repeatableAnchor };
}

export const PROGRESS_REPAIR = 'Preserve your work. Prepare a distinct descendant with the same base, author, risk and intent. If a change is necessary, obtain a fresh owner ruling and record it with regroup --summary "<cause and repair>" --decision "<fresh ruling reference>".';

export function explainSession(session, observed = session?.candidate, now = Date.now(), options = {}) {
  stateValid(session); candidateValid(session.candidate); demand(Number.isFinite(now), 'verification time is invalid');
  const hasObserved = Boolean(observed && !observed.error && ['base', 'head', 'tree'].every(key => SHA.test(observed[key])) && Array.isArray(observed.changedPaths));
  const stale = hasObserved ? ['base', 'head', 'tree'].some(key => session.candidate[key] !== observed[key]) : null;
  const clean = hasObserved ? Boolean(observed.clean) : null;
  const candidateStatus = !hasObserved ? 'unreadable' : !clean ? 'dirty' : stale ? 'stale' : 'clean';
  const intent = latestIntent(session);
  let floor; let reports = []; let scope; let deltaPaths; let deltaDigest; let modeChanged = Boolean(session.candidate.modeChanged);
  let policyOrdinaryAllowed = false; let policyDeltaDigest; let policyFloor;
  let effectiveRisk; let twoReviewerPaths; let invalidReason;
  try {
    validateSessionReports(session, now, options);
    if (session.version === 3) {
      const policy = resolveCoveragePolicy(session, options);
      ({ floor: policyFloor, scope, deltaPaths, deltaDigest, modeChanged, policyOrdinaryAllowed, policyDeltaDigest } = policy);
      ({ floor, reports, scope, deltaPaths, deltaDigest, modeChanged } = coverageRequirement(session, options, policy));
      effectiveRisk = classifyRisk(session.candidate, intent.risk);
      twoReviewerPaths = (deltaPaths ?? session.candidate.changedPaths ?? []).filter(twoReviewerPath);
    } else {
      reports = currentReports(session).filter(report => report.verdict === 'PASS');
      effectiveRisk = session.candidate.integration ? 'behavior' : legacyClassifyRisk(session.candidate, intent.risk);
      floor = Math.max(legacyRequiredReviewers(effectiveRisk), session.candidate.integration ? 2 : 0);
      if (reports.length >= floor) demand(!reports.some(report => report.at > now), 'report is from the future');
      scope = session.candidate.integration ? 'integration' : 'full';
      twoReviewerPaths = (session.candidate.changedPaths ?? []).filter(sensitivePath);
    }
  } catch (error) {
    invalidReason = error.message;
    effectiveRisk = session.version === 3 ? classifyRisk(session.candidate, intent.risk) : (session.candidate.integration ? 'behavior' : legacyClassifyRisk(session.candidate, intent.risk));
    floor = policyFloor ?? (session.version === 3 ? candidateFloor(session.candidate, intent.risk) : Math.max(legacyRequiredReviewers(effectiveRisk), session.candidate.integration ? 2 : 0));
    scope ??= session.candidate.integration ? 'integration' : 'full';
    twoReviewerPaths = (deltaPaths ?? session.candidate.changedPaths ?? []).filter(session.version === 3 ? twoReviewerPath : sensitivePath);
  }
  let openMaterial = null;
  let unconfirmedDefers = null;
  let regroupAdvisory = null;
  let campaignAdvisory = null, repeatableAnchor;
  const missingReports = Math.max(0, floor - reports.length);
  // A full FAIL starts a full panel even while PASS credit could use a cheaper delta.
  const votes = currentReports(session);
  const classifiedVotes = votes.map(report => ({
    report,
    scopeKind: session.version === 3
      ? classifyReportScope(report, session.candidate, { ordinaryAllowed: policyOrdinaryAllowed, deltaDigest: policyDeltaDigest })
      : (report.cold === true && report.tree === session.candidate.tree && ['PASS', 'FAIL'].includes(report.verdict) ? 'full' : 'invalid'),
  }));
  const fullVotes = classifiedVotes.filter(entry => entry.scopeKind === 'full').map(entry => entry.report);
  const fullPanel = session.version === 3 && fullVotes.some(report => report.verdict === 'FAIL');
  const panelFloor = fullPanel ? Math.max(floor, candidateFloor(session.candidate, intent.risk)) : floor;
  const panelVotes = fullPanel
    ? fullVotes
    : classifiedVotes
        .filter(entry => entry.scopeKind === 'full' || entry.scopeKind === 'delta')
        .map(entry => entry.report);
  const panelIncomplete = panelVotes.length < panelFloor;
  try {
    // Invalid coverage prevents qualification, but does not erase the finding history.
    const campaign = campaignAdvice(session, options, Boolean(invalidReason) || missingReports > 0, panelIncomplete);
    ({ campaignAdvisory, repeatableAnchor } = campaign);
    const { findings } = campaign;
    openMaterial = [...findings.open.values()];
    unconfirmedDefers = [...findings.pendingDefer.values()];
    regroupAdvisory = computeRegroupAdvisory(session, floor, options);
  } catch (error) { invalidReason ??= error.message; }
  const edge = session.version === 3 ? session.candidate.coverage : undefined;
  const coverage = edge ? {
    kind: edge.kind,
    proofKind: edge.proof?.kind ?? null,
    scope,
    delta: edge.delta ?? null,
    ...(edge.proof?.cumulativeFrom ? { cumulativeFrom: edge.proof.cumulativeFrom } : {}),
    paths: deltaPaths ?? (edge.kind === 'repair' ? edge.proof?.paths ?? [] : edge.proof?.resolution ?? []),
    modeChanged: Boolean(edge.proof?.modeChanged),
    ordinaryAllowed: Boolean(deltaPaths && deltaDigest),
  } : session.candidate.integration ? {
    kind: 'integration', proofKind: null, scope, delta: null,
    paths: session.candidate.changedPaths, modeChanged: Boolean(session.candidate.modeChanged), ordinaryAllowed: false,
  } : null;
  const status = invalidReason || candidateStatus === 'unreadable' ? 'invalid'
    : candidateStatus === 'dirty' ? 'dirty'
      : candidateStatus === 'stale' ? 'stale'
        : missingReports > 0 || openMaterial?.length || unconfirmedDefers?.length ? 'needs_agent_review' : 'verify_required';
  if (campaignAdvisory?.materialAfterRegroup) {
    const blocker = status !== 'needs_agent_review' ? 'Reconcile candidate and review evidence.'
      : panelIncomplete ? 'Finish assigned reviews first.'
        : progressBlocker(session, options, repeatableAnchor);
    if (blocker === COUNT_BLOCKER && !progressBlocker(session, options, repeatableAnchor, true)) {
      campaignAdvisory.rethinkEligible = true;
    }
    if (blocker) campaignAdvisory.progressBlocker = blocker;
    else campaignAdvisory.progressEligible = true;
  }
  const deferAction = unconfirmedDefers?.length
    ? `confirm deferred material finding(s) via acceptsDefer in a cold PASS report: ${unconfirmedDefers.map(item => item.id).join(', ')}` : null;
  const ordinaryAction = candidateStatus === 'unreadable'
    ? `Resolve the Git comparison or OPENLUP_STACK_BASE error (${observed?.error ?? 'candidate unreadable'}) before running prepare or verify.`
    : candidateStatus === 'dirty'
      ? 'Commit or discard working-tree changes before running prepare, record or verify.'
      : candidateStatus === 'stale'
        ? (session.version === 3 && regroupAdvisory?.triggered && observed?.base === session.candidate.base
          ? 'Run node scripts/agent-review-session.mjs regroup --summary "<root cause and new approach>" before running prepare for a descendant HEAD (or prepare --new for rebased history).'
          : 'Run node scripts/agent-review-session.mjs prepare with the existing intent for a descendant HEAD. For rebased history use prepare --new with that intent and obtain a full review.')
        : invalidReason
          ? `Fix invalid session state (${invalidReason}) or run node scripts/agent-review-session.mjs prepare --new .context/scratch/agent-review/intent.json.`
          : missingReports > 0 || openMaterial?.length || unconfirmedDefers?.length
            ? [
                missingReports > 0
                  ? `Record ${missingReports} independent cold PASS report(s) (${coverage?.ordinaryAllowed ? `ordinary: true, delta: ${coverage.delta}` : `full tree ${session.candidate.tree}`}) with node scripts/agent-review-session.mjs record <report.json>`
                  : null,
                openMaterial?.length ? `close open material finding(s): ${openMaterial.map(finding => finding.id).join(', ')}` : null,
                deferAction,
              ].filter(Boolean).join(' and ') + '.'
            : 'Run node scripts/agent-review-session.mjs verify to confirm the local review evidence.';
  let nextAction = ordinaryAction;
  if (candidateStatus === 'stale' && campaignAdvisory?.regroupReady && session.history.at(-1)?.progress === true) {
    nextAction = PROGRESS_REPAIR;
  }
  if (!invalidReason && candidateStatus === 'clean' && openMaterial?.length && campaignAdvisory?.failedHeads.includes(session.candidate.head)) {
    nextAction = 'Finish assigned reviews. Resolve open findings together: ' + openMaterial.map(item => item.id).join(', ') + '.';
    if (deferAction) nextAction += ' Still required: ' + deferAction + '.';
  }
  if (campaignAdvisory?.regroupReady && candidateStatus === 'clean') {
    nextAction = 'Finish assigned reviews, then prepare one distinct regrouped candidate.';
  }
  if (campaignAdvisory?.stopRepairs && candidateStatus !== 'unreadable') {
    let escalation = (campaignAdvisory.progressBlocker ?? '') + ' Check for a fresh ruling from the accountable human before asking. Record it with regroup --summary "<new approach>" --decision <fresh ruling reference>. Append --ongoing only for explicit continuing repair authority.';
    if (campaignAdvisory.materialAfterRegroup && status !== 'needs_agent_review') {
      escalation = 'Reconcile the exact candidate and review evidence before deciding. Preserve history and recheck status. If the blocker remains and no continuation qualifies, obtain a fresh ruling from the accountable human.';
    } else if (campaignAdvisory.rethinkEligible) {
      escalation = 'Regroup autonomously within continuing repair authority and unchanged risk. Confirm distinct pre-existing gaps and independently challenge the new method. Use regroup --summary "<cause and verification>" --rethink "<different method>". Respect narrower limits.';
    } else if (campaignAdvisory.progressEligible) {
      const prior = session.history.filter(event => event.type === 'prepare').at(-2);
      const baseCheck = prior?.candidate.base === session.candidate.base ? '' :
        'Verify the changed base is an approved landed dependency within the grant, otherwise obtain a ruling. ';
      escalation = baseCheck + 'Check authority and independent diagnosis under Bounded continuation. Only for distinct pre-existing gaps within unchanged scope use regroup --summary "<cause and repair>" --progress for this head. Recheck after each full panel. Respect one-shot rulings. Otherwise seek a fresh human ruling.';
    } else if (status === 'needs_agent_review' && panelIncomplete) {
      escalation = 'Finish assigned reviews first and recheck status before taking an unresolved failure to the accountable human.';
    }
    nextAction = [
      campaignAdvisory.rethinkEligible || campaignAdvisory.progressEligible ? 'Pause edits for autonomous regroup.' : 'Stop automatic repairs.',
      campaignAdvisory.failedHeads.length ? 'Failed heads: ' + campaignAdvisory.failedHeads.map(sha => sha.slice(0, 8)).join(', ') + '.' : '',
      'Finish recording assigned reviews on ' + session.candidate.head.slice(0, 8) + '.',
      openMaterial.length ? 'Open: ' + openMaterial.map(item => item.id).join(', ') + '.' : '',
      deferAction ? 'Still required: ' + deferAction + '.' : '',
      campaignAdvisory.awaitingReview
        ? invalidReason && !campaignAdvisory.failedCandidates
          ? 'Restart invalid review with prepare --new on this exact candidate with the same intent and author. Obtain a full review.'
          : 'Complete review of the regrouped candidate before replacing it.'
        : campaignAdvisory.materialAfterRegroup
          ? escalation
          : 'Check campaign boundaries and rulings. Before further repairs, challenge the design and run regroup --summary "<root cause and new approach>".',
    ].filter(Boolean).join(' ');
  }
  if (campaignAdvisory?.panelPending) {
    nextAction = `Stop automatic repairs. Regroup already recorded. Finish assigned reviews on the recorded head (${panelVotes.length}/${panelFloor}${fullPanel ? ' full' : ''}) before preparing a successor.`;
  } else if (candidateStatus === 'clean' && !invalidReason && coverage?.ordinaryAllowed &&
    coverage.kind === 'repair' && !currentReports(session).length && !campaignAdvisory?.regroupReady) {
    const fullFloor = candidateFloor(session.candidate, intent.risk);
    nextAction += ` Delta review (minimum ${floor}) can qualify for PASS but rules out bounded continuation on this panel. To preserve that option if otherwise eligible, use only full reviews (minimum ${fullFloor}) on both heads.`;
  }
  return {
    version: session.version,
    status,
    verified: false,
    ...(invalidReason ? { reason: invalidReason } : {}),
    candidate: {
      status: candidateStatus,
      matchesSession: candidateStatus === 'clean',
      clean,
      stale,
      recorded: {
        base: session.candidate.base, head: session.candidate.head, tree: session.candidate.tree,
        changedPaths: session.candidate.changedPaths, modeChanged: Boolean(session.candidate.modeChanged),
      },
      observed: hasObserved ? {
        base: observed.base, head: observed.head, tree: observed.tree,
        changedPaths: observed.changedPaths, modeChanged: Boolean(observed.modeChanged), clean: Boolean(observed.clean),
      } : null,
      ...(observed?.error ? { error: observed.error } : {}),
    },
    requirements: {
      risk: effectiveRisk, declaredRisk: intent.risk, scope,
      floor, acceptedReports: reports.length, missingReports,
      reviewers: reports.map(report => report.reviewer),
      twoReviewerPaths, modeChanged,
    },
    openFindings: openMaterial,
    unconfirmedDefers,
    regroupAdvisory,
    campaignAdvisory,
    coverage,
    nextAction,
    verifyChecksPending: [
      'committed Git diff and tree against session.candidate',
      ...(session.version === 3 ? ['review rules snapshot against base and head (captureReviewRules)'] : []),
      ...(session.version === 3 && session.history.some(event => event.type === 'prepare' && event.candidate?.coverage) ? ['recorded coverage edge replay and integration/derived proof (validateEconomySession)'] : []),
    ],
    mergePreflight: { status: 'not_checked', checkedBy: 'receipt' },
  };
}
export function receiptSummary(session, pr, now, options = {}) {
  const decision = verdict(session, session.candidate, now, options); demand(decision.ok, decision.reason, decision.code);
  demand(Number.isSafeInteger(pr) && pr > 0, 'PR number is invalid');
  const reports = currentReports(session).filter(report => report.verdict === 'PASS');
  if (session.version === 3) {
    const summary = { version: 3, pr, base: session.candidate.base, head: session.candidate.head, tree: session.candidate.tree,
      risk: classifyRisk(session.candidate, latestIntent(session).risk), verdict: 'PASS', expires: reviewExpiry(session, options),
      sessionDigest: digest(session), session };
    demand(Buffer.byteLength(JSON.stringify(summary)) <= 1024 * 1024 - 128, 'receipt exceeds bounded transport'); return summary;
  }
  return { pr, base: session.candidate.base, head: session.candidate.head, tree: session.candidate.tree, risk: session.candidate.integration ? 'behavior' : legacyClassifyRisk(session.candidate, latestIntent(session).risk), reviewers: reports.map(report => report.reviewer), verdict: 'PASS', expires: reviewExpiry(session, options), sessionDigest: digest(session) };
}
const displayCell = value => String(value).slice(0, 80).replace(/[^a-zA-Z0-9.:_-]/gu, '?');
function receiptDisplay(summary, options = {}) {
  const { floor, reports, scope } = coverageRequirement(summary.session, options);
  const rows = reports.map(report => {
    const closes = report.closes.map(displayCell).join(', ').slice(0, 80);
    return `| ${displayCell(report.reviewer)} | ${displayCell(report.verdict)} | ${report.ordinary === true ? 'delta' : 'full'} | ${closes || 'none'} |`;
  });
  const open = [...openFindings(summary.session, options).keys()].map(displayCell).join(', ');
  const deferred = [...findingState(summary.session, options).deferred.values()]
    .map(item => `${displayCell(item.id)} to ${displayCell(item.target)} · ${displayCell(item.decision)}`)
    .join(', ');
  return [
    `PR #${displayCell(summary.pr)} · Head ${displayCell(summary.head.slice(0, 7))} · Tree ${displayCell(summary.tree.slice(0, 7))} · Verdict ${displayCell(summary.verdict)} · Reviewer floor ${displayCell(floor)} · Scope ${displayCell(scope)}`,
    '',
    '| Reviewer | Verdict | Scope | Cards closed |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    `Open cards: ${open || 'none'}`,
    ...(deferred ? [`Deferred cards: ${deferred}`] : []),
  ].join('\n');
}
export function receiptBody(summary, options = {}) {
  const json = JSON.stringify(summary);
  if (summary.version !== 3) return `${RECEIPT_MARKER}\n\`\`\`json\n${json}\n\`\`\``;
  const payload = gzipSync(json).toString('base64');
  const compressed = `${COMPRESSED_RECEIPT_MARKER}\n\n${receiptDisplay(summary, options)}\n\n${RECEIPT_DETAILS_HEADER}\n\n\`\`\`text\n${payload}\n\`\`\`\n\n</details>`;
  const limit = 200_000;
  demand(compressed.length <= limit, `compressed receipt is ${compressed.length} characters (limit ${limit}). The session history is too long for one comment. Split the change or start a new native session with new counted reviews.`);
  return compressed;
}
export function admit({ receipt, observed, now }) {
  if (receipt?.version === 3) {
    try {
      demand(Object.keys(receipt).sort().join(',') === 'base,expires,head,pr,risk,session,sessionDigest,tree,verdict,version', 'v3 receipt keys differ');
      demand(receipt.session?.version === 3 && digest(receipt.session) === receipt.sessionDigest, 'v3 history digest differs');
      // Risk classification and expiry are legacy summary metadata; exact source and history still bind admission.
      demand(RISKS.includes(receipt.risk) && Number.isFinite(receipt.expires), 'v3 summary metadata is invalid');
      const deferOptions = {
        ...(observed?.legacyDefer === true ? { legacyDefer: true } : {}),
        ...(observed?.legacyDeferBases ? { legacyDeferBases: observed.legacyDeferBases } : {}),
      };
      const expected = receiptSummary(receipt.session, receipt.pr, now, deferOptions);
      demand(Object.keys(expected).filter(key => !['risk', 'expires'].includes(key)).every(key => digest(expected[key]) === digest(receipt[key])), 'v3 summary differs');
      demand(observed.baseValid && ['base', 'head', 'tree', 'pr'].every(key => receipt[key] === observed[key]), 'v3 live identity differs');
      if (observed.changedPaths) demand(digest(observed.changedPaths) === digest(receipt.session.candidate.changedPaths) && observed.modeChanged === receipt.session.candidate.modeChanged, 'v3 actual diff differs');
      return result(true, 'reviewed', 'reviewed');
    } catch (error) { return result(false, 'invalid', error.message); }
  }
  if (!Number.isFinite(now) || !receipt || !Number.isSafeInteger(receipt.pr) || receipt.pr <= 0 || !['base', 'head', 'tree'].every(key => SHA.test(receipt[key])) || !RISKS.includes(receipt.risk) || receipt.verdict !== 'PASS' || !/^[a-f0-9]{64}$/u.test(receipt.sessionDigest) || !Array.isArray(receipt.reviewers) || !receipt.reviewers.every(identity) || new Set(receipt.reviewers).size !== receipt.reviewers.length || !Number.isFinite(receipt.expires)) return result(false, 'invalid', 'receipt schema is invalid');
  if (['pr', 'base', 'head', 'tree'].some(key => receipt[key] !== observed[key])) return result(false, 'stale', 'receipt differs from the live PR candidate');
  if (!observed.baseValid) return result(false, 'stale', 'review base must be the exact fork point on main');
  const legacyFloor = Math.max(legacyRequiredReviewers(receipt.risk), legacyRequiredReviewers(legacyClassifyRisk(observed)));
  const floor = observed.legacyRules === true ? legacyFloor : Math.max(legacyFloor, candidateFloor(observed, receipt.risk));
  if (receipt.reviewers.length < floor) return result(false, 'needs_agent_review', `${floor} independent reviewers required by the diff`);
  return result(true, 'reviewed', 'reviewed');
}
const TRUST_PATHS = [/^\.github\//u, /^scripts\/agent-review-/u, /^scripts\/documentation-git\.ts$/u, /^(?:packages\/[^/]+\/)?package(?:-lock)?\.json$/u, /^(?:db\/platform|supabase)\/migrations\//u, /^config\/platform-migration-manifest\.json$/u];
export function carryOver({ reviewedTree, groupTree, baseAncestor, predictedTree }) {
  if (!baseAncestor) return result(false, 'stale', 'reviewed base is not an ancestor of the queue base; merge main');
  if (reviewedTree === groupTree) return result(true, 'reviewed', 'unchanged tree');
  if (predictedTree !== groupTree) return result(false, 'stale', 'group does not merge cleanly; merge main and review the resolution');
  return result(true, 'reviewed', 'clean merge of the reviewed change');
}
