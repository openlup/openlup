import { readFileSync } from "node:fs";

import { isChangelogFragment, isChangelogFragmentArea } from "../packages/changelog-fragments.ts";
import { checkSettingsCandidates, isSettingsCandidateSourcePath } from "../settings-candidate-guard.ts";
import { execute, executeAsync, git } from "./exec.ts";
import { findingNotes, tail, type AddedLine, type Change, type CheckResult, type Finding } from "./types.ts";

const SQL_TREE = /^(?:db\/.+|packages\/[^/]+\/sql\/.+)\.sql$/u;

/** Migration and package SQL paths whose change makes the installation inventory stale. */
export function sqlTreeChanges(changes: readonly Change[]): string[] {
  return changes.map(({ path }) => path).filter((path) => SQL_TREE.test(path));
}

/** The package directory of a released package's source path: one that takes changelog fragments. */
export function releasedPackageSource(path: string): string | undefined {
  const name = /^packages\/([^/]+)\/src\//u.exec(path)?.[1];
  return name && isChangelogFragmentArea(`packages/${name}/changes`) ? `packages/${name}` : undefined;
}

/** Package directories whose `src/` changed without a new or changed `changes/*.md` fragment. */
export function missingFragments(changes: readonly Change[]): string[] {
  const touched = new Set(changes.flatMap(({ path }) => releasedPackageSource(path) ?? []));
  const fragmented = new Set(changes.filter(({ path, deleted }) => !deleted && isChangelogFragment(path))
    .map(({ path }) => path.slice(0, path.indexOf("/changes/"))));
  return [...touched].filter((directory) => !fragmented.has(directory)).sort();
}

const TEST_ENTRY = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
export const SCRIPT = /\.[cm]?[jt]sx?$/u;
/** A Vitest-style test entry. */
export const isTestEntry = (path: string): boolean => TEST_ENTRY.test(path);
/** A test entry, or a script under a test directory (fixtures, cases and helpers). */
export const isTestFile = (path: string): boolean => isTestEntry(path) || (SCRIPT.test(path) && /(?:^|\/)(?:tests?|__tests__)\//u.test(path));

/** The added lines of one file's `git diff -U0` output, with their new line numbers. */
export function addedLines(path: string, diff: string): AddedLine[] {
  const lines: AddedLine[] = [];
  let next: number | undefined;
  for (const raw of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(raw);
    if (hunk) next = Number(hunk[1]);
    else if (next === undefined) continue;
    else if (raw.startsWith("+")) lines.push({ path, line: next++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) next++;
  }
  return lines;
}

const DAY_MS = 86_400_000;
export const DATE_WINDOW_DAYS = 400;
// ISO calendar dates, alone or starting a timestamp: 2001-02-03, 2001-02-03T04:05Z.
const ISO_DATE = /(?<![\w.-])(\d{4})-(\d{2})-(\d{2})(?=T\d|[^\w-]|$)/gu;

/**
 * Literal calendar dates within DATE_WINDOW_DAYS of `now`. Such a fixture soon
 * crosses the real clock: a "future" date becomes past and the test changes
 * meaning. Far past or far future dates, and injected clocks, stay stable.
 */
export function nearDates(lines: readonly AddedLine[], now: Date): Finding[] {
  return lines.flatMap((entry) => {
    const hits = [...entry.text.matchAll(ISO_DATE)].filter(([, year, month, day]) => {
      const time = Date.UTC(Number(year), Number(month) - 1, Number(day));
      const date = new Date(time);
      if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return false;
      return Math.abs(time - now.getTime()) <= DATE_WINDOW_DAYS * DAY_MS;
    }).map(([literal]) => literal);
    return hits.length > 0 ? [{ ...entry, reason: `${hits.join(", ")} within ${DATE_WINDOW_DAYS} days of now` }] : [];
  });
}

export const SHORT_EXPIRY_SECONDS = 600;
// A ttl, expir* or maxAge name part: ttl, cacheTtlMs, TTL_SECONDS, expiresIn,
// setExpirationTime, token_expiry, maxAge, max_age. Not "settle" or "subtitle".
const EXPIRY_NAME = /(?:^ttl|_ttl|Ttl|TTL)(?![a-z])|(?:^|_)expir|Expir|EXPIR|(?:^|_)max_?[aA]ge|MaxAge|MAX_AGE/u;
// `name: value`, `name = value` or `name(value)`; the value is a quoted duration
// such as '5m' or "60 seconds", or a literal number or product such as 15 * 60 * 1000.
const EXPIRY_VALUE = /(?<![\w$])([A-Za-z_$][\w$]*)['"]?\s*(?:[:=]|\()\s*(?:(['"`])\s*(\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*\2|(\d[\d_]*(?:\.\d+)?(?:\s*\*\s*\d[\d_]*(?:\.\d+)?)*)(?=\s*(?:[,;)}\]]|$)))/gu;
const DURATION_UNITS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:ms|msecs?|milliseconds?)$/iu, 0.001], [/^(?:s|secs?|seconds?)$/iu, 1], [/^(?:m|mins?|minutes?)$/iu, 60],
  [/^(?:h|hrs?|hours?)$/iu, 3600], [/^(?:d|days?)$/iu, 86_400],
];
// A bare number takes its unit from the name's suffix, and is seconds otherwise.
const NAME_UNITS: ReadonlyArray<readonly [RegExp, number]> = [
  [/(?:ms|millis(?:econds?)?)$/iu, 0.001], [/(?:secs?|seconds?|_s)$/iu, 1], [/(?:mins?|minutes?)$/iu, 60],
  [/(?:hours?|hrs?)$/iu, 3600], [/days?$/iu, 86_400],
];

/**
 * Expiries and TTLs under SHORT_EXPIRY_SECONDS. A short lifetime can lapse
 * between setup and assertion on a slow hosted runner. Simple patterns only:
 * values built from constants or expressions are not evaluated.
 */
export function shortExpiries(lines: readonly AddedLine[]): Finding[] {
  return lines.flatMap((entry) => {
    const hits: string[] = [];
    for (const [, name, , amount, unit, product] of entry.text.matchAll(EXPIRY_VALUE)) {
      if (!EXPIRY_NAME.test(name)) continue;
      const scale = amount === undefined
        ? NAME_UNITS.find(([pattern]) => pattern.test(name))?.[1] ?? 1
        : DURATION_UNITS.find(([pattern]) => pattern.test(unit))?.[1];
      if (scale === undefined) continue;
      const value = amount === undefined ? product.split("*").reduce((total, factor) => total * Number(factor.replaceAll("_", "").trim()), 1) : Number(amount);
      const seconds = value * scale;
      if (seconds > 0 && seconds < SHORT_EXPIRY_SECONDS) hits.push(`${name} ${Number(seconds.toFixed(3))} s`);
    }
    return hits.length > 0 ? [{ ...entry, reason: `${hits.join(", ")} under ${SHORT_EXPIRY_SECONDS} s` }] : [];
  });
}

// One line per raised category, as scripts/public-ci-neutrality.mjs reports it.
export const NEUTRALITY_INCREASE = /^".+": [\w-]+ increased \d+ -> \d+$/u;

/** The verdict of `node scripts/public-ci-neutrality.mjs`, from its exit code and output. */
export function neutralityVerdict(code: number | null, output: string, seconds: number): CheckResult {
  if (code === 0) return { check: "neutrality", status: "PASS", detail: `no neutrality count increase against the fork point (${seconds} s)` };
  const increases = [...new Set(output.split("\n").map((line) => line.trim()).filter((line) => NEUTRALITY_INCREASE.test(line)))];
  return increases.length > 0
    ? { check: "neutrality", status: "FAIL", detail: `${increases.length} neutrality count increase(s) against the fork point; the required self-check job refuses them (${seconds} s)`, notes: increases }
    : { check: "neutrality", status: "FAIL", detail: `the neutrality ratchet failed (${seconds} s)`, notes: tail(output) };
}

export async function neutrality(base: string): Promise<CheckResult> {
  // The required self-check job's tree-wide ratchet; it scans the working tree, untracked files included.
  const result = await executeAsync(process.execPath, ["scripts/public-ci-neutrality.mjs", "--base-commit", base]);
  return neutralityVerdict(result.code, result.output, result.seconds);
}

export function fragments(changes: readonly Change[]): CheckResult {
  const missing = missingFragments(changes);
  if (missing.length > 0) return { check: "fragments", status: "WARN", detail: `source changed without a changes/*.md fragment in ${missing.join(", ")}` };
  const touched = changes.some(({ path }) => releasedPackageSource(path) !== undefined);
  return touched ? { check: "fragments", status: "PASS", detail: "every changed released package source has a fragment" } : { check: "fragments", status: "SKIP", detail: "no released package source changed" };
}

export function settingsCandidateGuard(
  base: string,
  changes: readonly Change[],
  untracked: ReadonlySet<string>,
  target?: string,
): CheckResult {
  const eligible = changes.filter(({ path, deleted }) => !deleted && isSettingsCandidateSourcePath(path));
  if (eligible.length === 0) {
    return { check: "settings-candidates", status: "SKIP", detail: "no packages/platform/src/**/*.ts files changed" };
  }
  const findings = checkSettingsCandidates(process.cwd(), base, changes, {
    target,
    untracked,
    runDiff: (args, cwd) => {
      const result = execute("git", args, { cwd });
      return { status: result.code, stdout: result.stdout, stderr: result.output };
    },
  });
  if (findings.length === 0) {
    return { check: "settings-candidates", status: "PASS", detail: `no unaccounted settings candidates in ${eligible.length} changed platform source file(s)` };
  }
  return {
    check: "settings-candidates",
    status: "FAIL",
    detail: `${findings.length} unaccounted settings candidate(s); evaluate against CONTRIBUTING.md#add-a-setting`,
    notes: findings.map(({ path, line, symbol, remediation }) => `${path}:${line}: ${symbol}: ${remediation}`),
  };
}

/** The removed lines of one file's `git diff -U0` output, with their old line numbers. */
export function removedLines(path: string, diff: string): AddedLine[] {
  const lines: AddedLine[] = [];
  let next: number | undefined;
  for (const raw of diff.split("\n")) {
    const hunk = /^@@ -(\d+)/u.exec(raw);
    if (hunk) next = Number(hunk[1]);
    else if (next === undefined) continue;
    else if (raw.startsWith("-")) lines.push({ path, line: next++, text: raw.slice(1) });
  }
  return lines;
}

const SKIP_MARKER = /\b(?:it|test|describe|suite)\.(?:skip|skipIf|runIf|todo)\b|\b(?:xit|xtest|xdescribe)\(|\b(?:ctx|context|t)\.skip\(/u;
const TEST_CASE = /^\s*(?:it|test)(?:\.[A-Za-z]+)*\s*[(`]/u;
const ASSERTION = /\bexpect(?:\.[A-Za-z]+)?\(/u;

/** Added markers that turn a case off or make it conditional. A skipped case proves nothing. */
export const skipMarkers = (lines: readonly AddedLine[]): Finding[] =>
  lines.filter(({ text }) => SKIP_MARKER.test(text)).map((line) => ({ ...line, reason: "skip or todo marker" }));

/**
 * Test cases and assertion lines that the change removes or rewrites. A line that
 * reappears verbatim anywhere in the change (a move or re-indent) is not reported.
 */
export function testRemovals(removed: readonly AddedLine[], added: readonly AddedLine[]): Finding[] {
  const kept = new Map<string, number>();
  for (const { text } of added) kept.set(text.trim(), (kept.get(text.trim()) ?? 0) + 1);
  return removed.flatMap((line): Finding[] => {
    const reason = TEST_CASE.test(line.text) ? "removed test case" : ASSERTION.test(line.text) ? "removed or changed assertion" : undefined;
    if (!reason) return [];
    const left = kept.get(line.text.trim()) ?? 0;
    if (left > 0) { kept.set(line.text.trim(), left - 1); return []; }
    return [{ ...line, reason }];
  });
}

export function testChangeCheck(removed: readonly AddedLine[] | null, added: readonly AddedLine[] | null): CheckResult {
  if (removed === null) return { check: "test removals", status: "SKIP", detail: "no new, changed or deleted test files" };
  const findings = testRemovals(removed, added ?? []);
  return findings.length > 0
    ? { check: "test removals", status: "WARN", detail: `${findings.length} test case(s) or assertion line(s) removed or changed; name each surviving assertion or retired requirement in the task record`, notes: findingNotes(findings) }
    : { check: "test removals", status: "PASS", detail: "no test case or assertion line removed" };
}

export function testLineChecks(lines: readonly AddedLine[] | null, now: Date): CheckResult[] {
  if (lines === null) return ["test dates", "test expiries", "test skips"].map((check): CheckResult => ({ check, status: "SKIP", detail: "no new or changed test files" }));
  const dates = nearDates(lines, now);
  const expiries = shortExpiries(lines);
  const skips = skipMarkers(lines);
  return [
    dates.length > 0
      ? { check: "test dates", status: "WARN", detail: `${dates.length} added line(s) with a calendar date within ${DATE_WINDOW_DAYS} days of now; prefer an injected clock or a far date`, notes: findingNotes(dates) }
      : { check: "test dates", status: "PASS", detail: `no added calendar date within ${DATE_WINDOW_DAYS} days of now` },
    expiries.length > 0
      ? { check: "test expiries", status: "WARN", detail: `${expiries.length} added line(s) with an expiry or TTL under ${SHORT_EXPIRY_SECONDS} s; prefer an injected clock or a longer lifetime`, notes: findingNotes(expiries) }
      : { check: "test expiries", status: "PASS", detail: `no added expiry or TTL under ${SHORT_EXPIRY_SECONDS} s` },
    skips.length > 0
      ? { check: "test skips", status: "WARN", detail: `${skips.length} added skip or todo marker(s); a skipped case proves nothing, so explain each one or retire the scenario`, notes: findingNotes(skips) }
      : { check: "test skips", status: "PASS", detail: "no added skip or todo marker" },
  ];
}

export function changedTestLines(base: string, changes: readonly Change[], untracked: ReadonlySet<string>, target?: string): AddedLine[] | null {
  const files = changes.filter(({ path, deleted }) => !deleted && isTestFile(path)).map(({ path }) => path);
  if (files.length === 0) return null;
  const range = target ? [base, target] : [base];
  return files.flatMap((path) => untracked.has(path)
    ? readFileSync(path, "utf8").split("\n").map((text, index) => ({ path, line: index + 1, text }))
    : addedLines(path, git(["diff", "-U0", "--no-color", "--no-ext-diff", ...range, "--", path], "stdout")));
}

/** Removed lines of changed and deleted test files; null when no test file changed. */
export function removedTestLines(base: string, changes: readonly Change[], untracked: ReadonlySet<string>, target?: string): AddedLine[] | null {
  const files = changes.filter(({ path }) => isTestFile(path)).map(({ path }) => path);
  if (files.length === 0) return null;
  const range = target ? [base, target] : [base];
  return files.filter((path) => !untracked.has(path))
    .flatMap((path) => removedLines(path, git(["diff", "-U0", "--no-color", "--no-ext-diff", ...range, "--", path], "stdout")));
}

export async function gitleaks(base: string, untracked: readonly string[]): Promise<CheckResult> {
  if ((await executeAsync("gitleaks", ["version"])).missing) return { check: "gitleaks", status: "SKIP", detail: "gitleaks is not on PATH; the required gitleaks job still scans the pull request" };
  const options = ["--config", "config/gitleaks.toml", "--gitleaks-ignore-path", ".gitleaksignore", "--redact", "--no-banner", "--no-color"];
  const scans: string[][] = [];
  if (Number(git(["rev-list", "--count", `${base}..HEAD`], "stdout").trim()) > 0) scans.push(["git", ".", ...options, "--log-opts", `${base}..HEAD`]);
  scans.push(["git", ".", ...options, "--pre-commit", "--staged"], ["git", ".", ...options, "--pre-commit"]);
  for (const path of untracked) scans.push(["dir", path, ...options]);
  let seconds = 0;
  for (const scan of scans) {
    const result = await executeAsync("gitleaks", scan);
    seconds += result.seconds;
    if (result.code !== 0) return { check: "gitleaks", status: "FAIL", detail: `gitleaks ${scan[0]} reported findings or failed`, notes: tail(result.output) };
  }
  return { check: "gitleaks", status: "PASS", detail: `no leaks in commits since the fork point, staged, unstaged or untracked files (${seconds} s)` };
}
