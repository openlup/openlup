import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { assertReleaseSbomIdentity } from "./release-bundle.ts";

// The registry intermittently answers `npm audit --json` with a document that
// parses but carries no `metadata.vulnerabilities`. One such answer is not a
// verdict, so the check re-asks; a report WITH totals is never retried, which
// is what keeps a real vulnerability count from being retried away.
const AUDIT_ATTEMPTS = 3;
const AUDIT_RETRY_DELAYS_MS = [2000, 4000];
const AUDIT_REPORT_HEAD_CHARACTERS = 400;
// The second shape of the same fault: no answer at all. A retry loop cannot help
// a hang - it never gets control back - so each attempt is bounded, and a killed
// attempt is retried like an empty one. Three fit inside the 15-minute job cap.
const AUDIT_ATTEMPT_TIMEOUT_MS = 120_000;
const AUDIT_TIMED_OUT = `did not answer within ${AUDIT_ATTEMPT_TIMEOUT_MS / 1000} s`;
const AUDIT_NO_TOTALS = "returned no vulnerability totals";

type Manifest = {
  name?: string;
  version?: string;
  exports?: Record<string, Record<string, unknown>>;
};
type ClassBudget = { maxPackedBytes: number; maxFiles: number };
type Gates = {
  audit: { maximumVulnerabilities: Record<string, number> };
  pack: {
    code: ClassBudget;
    docs: ClassBudget;
    guide: ClassBudget;
    // maxPageBytes caps one page's raw bytes; the release documentation pass enforces it.
    upgrade?: ClassBudget & { maxPageBytes: number };
    maxPackedBytes: number;
    maxUnpackedBytes: number;
    maxFiles: number;
    requiredFiles: string[];
  };
};
type LockEntry = { dev?: boolean; name?: string };
type Lock = { packages: Record<string, LockEntry> };
type Sbom = {
  bomFormat?: string;
  metadata?: {
    component?: {
      "bom-ref"?: string;
      name?: string;
      purl?: string;
      version?: string;
    };
  };
  components?: Array<{ name?: string }>;
};
type AuditReport = { metadata?: { vulnerabilities?: Record<string, number> } };
type CommandResult = Pick<
  SpawnSyncReturns<string>,
  "status" | "stdout" | "stderr"
> & {
  error?: Error & { code?: string };
  signal?: NodeJS.Signals | null;
};
export type NpmRunner = (
  packageRoot: string,
  args: string[],
  timeoutMs?: number,
) => CommandResult;
export type PackReport = {
  size: number;
  unpackedSize: number;
  entryCount: number;
  files?: Array<{ path: string }>;
};

/** Audit only the committed lock; callers select existing workspaces without installing or resolving. */
export function auditProductionDependencies(input: {
  packageRoot: string;
  maximumVulnerabilities: Record<string, number>;
  workspaces?: readonly string[];
  run?: NpmRunner;
  sleep?: (milliseconds: number) => void;
}): void {
  const { packageRoot, maximumVulnerabilities, workspaces } = input;
  if (workspaces !== undefined && workspaces.length === 0) throw new Error("production audit needs a nonempty workspace selection");
  const run = input.run ?? runNpm;
  const sleep = input.sleep ?? sleepSync;
  // Both retryable shapes log and back off identically; only the reason differs.
  const retryAudit = (attempt: number, reason: string): void => {
    const retrying = attempt < AUDIT_ATTEMPTS;
    console.log(
      `npm audit ${reason} (attempt ${attempt} of ${AUDIT_ATTEMPTS})${retrying ? "; retrying" : ""}`,
    );
    if (retrying) sleep(AUDIT_RETRY_DELAYS_MS[attempt - 1] ?? 0);
  };
  const auditArgs = [
    "audit",
    "--omit=dev",
    "--package-lock-only",
    "--json",
    ...(workspaces === undefined ? ["--workspaces=false"] : ["--include-workspace-root=false", ...workspaces.map((workspace) => `--workspace=${workspace}`)]),
  ];
  let lastReport = "";
  let lastAttemptTimedOut = false;
  for (let attempt = 1; attempt <= AUDIT_ATTEMPTS; attempt += 1) {
    const result = run(packageRoot, auditArgs, AUDIT_ATTEMPT_TIMEOUT_MS);
    // `spawnSync` reports a timeout as ETIMEDOUT and its own kill as a
    // signal. Checked before parsing, because a killed child's empty stdout
    // would otherwise be reported as "no JSON output" - the wrong fault.
    lastAttemptTimedOut =
      result.error?.code === "ETIMEDOUT" || Boolean(result.signal);
    if (lastAttemptTimedOut) {
      retryAudit(attempt, AUDIT_TIMED_OUT);
      continue;
    }
    lastReport = result.stdout ?? "";
    const report = parseCommandJson<AuditReport>(result, "npm audit");
    const actual = report.metadata?.vulnerabilities;
    if (!actual) {
      retryAudit(attempt, AUDIT_NO_TOTALS);
      continue;
    }
    const violations = [];
    for (const [severity, maximum] of Object.entries(
      maximumVulnerabilities,
    )) {
      const count = actual[severity] ?? 0;
      if (count > maximum)
        violations.push(`${severity}: ${count} > ${maximum}`);
    }
    assert(
      violations.length === 0,
      `production audit budget exceeded:\n${violations.join("\n")}`,
    );
    console.log("production dependency audit ok");
    return;
  }
  // The empty-report wording is #3455's, kept verbatim.
  if (lastAttemptTimedOut)
    throw new Error(
      `npm audit ${AUDIT_TIMED_OUT} on the last of ${AUDIT_ATTEMPTS} attempts`,
    );
  throw new Error(
    `npm audit report is missing vulnerability totals after ${AUDIT_ATTEMPTS} attempts; first ${AUDIT_REPORT_HEAD_CHARACTERS} characters of the last report:\n${lastReport.slice(0, AUDIT_REPORT_HEAD_CHARACTERS)}`,
  );
}

export function createNpmReleaseChecks(input: {
  packageRoot: string;
  manifest: Manifest;
  gates: Gates;
  lock: Lock;
  run?: NpmRunner;
  sleep?: (milliseconds: number) => void;
  readPackedFile?: (path: string) => Buffer;
}): { sbom: () => void; audit: () => void; pack: () => void } {
  const { packageRoot, manifest, gates, lock } = input;
  const run = input.run ?? runNpm;
  const sleep = input.sleep ?? sleepSync;
  const readPackedFile =
    input.readPackedFile ?? ((path: string) => readFileSync(join(packageRoot, path)));

  return {
    sbom: () => {
      const result = run(packageRoot, [
        "sbom",
        "--omit=dev",
        "--package-lock-only",
        "--sbom-format=cyclonedx",
        "--sbom-type=library",
        "--workspaces=false",
      ]);
      assert(result.status === 0, `npm sbom failed:\n${result.stderr}`);
      const sbom = parseCommandJson<Sbom>(result, "npm sbom");
      assert(manifest.name, "package manifest must declare a name");
      assert(manifest.version, "package manifest must declare a version");
      assertReleaseSbomIdentity(
        sbom,
        { name: manifest.name, version: manifest.version },
        basename(packageRoot),
      );
      const componentNames = new Set(
        (sbom.components ?? []).map((component) => component.name),
      );
      for (const [path, entry] of productionLockEntries(lock)) {
        if (path === "") continue;
        const name = lockPackageName(path, entry);
        assert(
          componentNames.has(name),
          `SBOM omitted production dependency ${name}`,
        );
      }
      for (const [path, entry] of Object.entries(lock.packages)) {
        if (path !== "" && entry.dev === true) {
          const name = lockPackageName(path, entry);
          assert(
            !componentNames.has(name),
            `SBOM included dev-only dependency ${name}`,
          );
        }
      }
      console.log(
        `production CycloneDX SBOM ok (${componentNames.size} components)`,
      );
    },
    audit: () => auditProductionDependencies({ packageRoot, maximumVulnerabilities: gates.audit.maximumVulnerabilities, run, sleep }),
    pack: () => {
      const report = packDryRun(packageRoot, run);
      const paths = (report.files ?? []).map((file) => file.path).sort();
      const files = new Set(paths);
      const classSummaries = [];
      for (const budgetClass of ["code", "docs", "guide", "upgrade"] as const) {
        const budget = gates.pack[budgetClass];
        const members = paths.filter((path) => packFileClass(path) === budgetClass);
        if (!budget) {
          assert(
            members.length === 0,
            `pack.upgrade is missing; the tarball packs ${members.length} versioned upgrade pages. Fix: add pack.upgrade to release-gates.json`,
          );
          continue;
        }
        const remedy = budgetClass === "upgrade" ? "; raise pack.upgrade in a reviewed PR" : "";
        // A class's packed share: its files gzipped together, in path order.
        const packed = gzipSync(Buffer.concat(members.map(readPackedFile))).length;
        assert(
          members.length <= budget.maxFiles,
          `${budgetClass} files ${members.length} exceed ${budget.maxFiles}${remedy}`,
        );
        assert(
          packed <= budget.maxPackedBytes,
          `${budgetClass} packed bytes ${packed} exceed ${budget.maxPackedBytes}${remedy}`,
        );
        classSummaries.push(`${budgetClass} ${packed} packed bytes in ${members.length} files`);
      }
      // The backstop: also counts files outside the classes.
      assert(
        report.size <= gates.pack.maxPackedBytes,
        `packed bytes ${report.size} exceed ${gates.pack.maxPackedBytes}`,
      );
      assert(
        report.unpackedSize <= gates.pack.maxUnpackedBytes,
        `unpacked bytes ${report.unpackedSize} exceed ${gates.pack.maxUnpackedBytes}`,
      );
      assert(
        report.entryCount <= gates.pack.maxFiles,
        `pack files ${report.entryCount} exceed ${gates.pack.maxFiles}`,
      );
      for (const required of gates.pack.requiredFiles)
        assert(files.has(required), `packed artifact is missing ${required}`);
      assert(manifest.exports, "package manifest must declare exports");
      for (const [subpath, conditions] of Object.entries(manifest.exports)) {
        for (const [condition, target] of Object.entries(typeof conditions === "string" ? { default: conditions } : conditions)) {
          if (typeof target !== "string" || !target.startsWith("./")) continue;
          assert(
            files.has(target.slice(2)),
            `packed ${subpath} ${condition} target is missing: ${target.slice(2)}`,
          );
        }
      }
      console.log(
        `pack budget ok (${report.size} packed bytes, ${report.unpackedSize} unpacked bytes, ${report.entryCount} files; ${classSummaries.join("; ")})`,
      );
    },
  };
}

// The code budget counts dist JavaScript, declarations and shipped TypeScript
// sources; the docs budget counts files at the package root (documentation and
// metadata). The guide has its own budget, and so do the versioned upgrade
// pages that each release adds to it; `meta/release-index.json`,
// `skills/<name>/SKILL.md`, and anything else outside the root count only
// toward the tarball total.
export const UPGRADE_VERSION_PAGE = /^docs\/guide\/upgrade\/v\d+-\d+-\d+(?:-[A-Za-z0-9-]+)?\.md$/u;

export function packFileClass(path: string): "code" | "docs" | "guide" | "upgrade" | "other" {
  if (/^dist\/.+\.(?:js|d\.ts(?:\.map)?)$/.test(path) || /^src\/.+\.ts$/.test(path))
    return "code";
  if (UPGRADE_VERSION_PAGE.test(path)) return "upgrade";
  if (/^docs\/guide\/.+$/.test(path)) return "guide";
  if (/^meta\/release-index\.json$/.test(path)) return "other";
  if (/^skills\/[a-z0-9-]+\/SKILL\.md$/.test(path)) return "other";
  return path.includes("/") ? "other" : "docs";
}

export function packDryRun(
  packageRoot: string,
  run: NpmRunner = runNpm,
): PackReport {
  const result = run(packageRoot, [
    "pack",
    "--dry-run",
    "--json",
    "--ignore-scripts",
    "--workspaces=false",
  ]);
  assert(result.status === 0, `npm pack --dry-run failed:\n${result.stderr}`);
  const reports = parseCommandJson<PackReport[]>(result, "npm pack --dry-run");
  assert(
    Array.isArray(reports) && reports.length === 1,
    "npm pack emitted an unexpected report",
  );
  return reports[0];
}

function productionLockEntries(lock: Lock): Array<[string, LockEntry]> {
  return Object.entries(lock.packages).filter(
    ([, entry]) => entry.dev !== true,
  );
}

function lockPackageName(path: string, entry: LockEntry): string {
  return (
    entry.name ??
    path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length)
  );
}

function sleepSync(milliseconds: number): void {
  if (milliseconds <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function runNpm(
  packageRoot: string,
  args: string[],
  timeoutMs?: number,
): CommandResult {
  const cache = mkdtempSync(join(tmpdir(), "core-package-npm-cache-"));
  try {
    return spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      [...args, "--cache", cache],
      {
        cwd: packageRoot,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        // Undefined for the sbom and pack callers: their options are unchanged.
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
    );
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

function parseCommandJson<Parsed>(
  result: CommandResult,
  command: string,
): Parsed {
  assert(
    result.stdout,
    `${command} produced no JSON output:\n${result.stderr}`,
  );
  try {
    return JSON.parse(result.stdout) as Parsed;
  } catch (error) {
    throw new Error(
      `${command} emitted invalid JSON: ${(error as Error).message}\n${result.stdout}`,
    );
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Repository publication invokes this existing owner tooling as a process, without importing package internals.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [phase, ...workspaces] = process.argv.slice(2);
  assert(phase === "audit" && workspaces.every((workspace) => /^\.\/packages\/[a-z0-9][a-z0-9-]*$/u.test(workspace)), "use audit [./packages/<workspace> ...]");
  const gates = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../release-gates.json"), "utf8")) as Gates;
  assert(JSON.stringify(Object.entries(gates.audit.maximumVulnerabilities).sort()) === JSON.stringify(Object.entries({ critical: 0, high: 0, moderate: 0, low: 0, info: 0 }).sort()), "publication audit requires the existing zero-vulnerability release budget");
  auditProductionDependencies({ packageRoot: process.cwd(), maximumVulnerabilities: gates.audit.maximumVulnerabilities, ...(workspaces.length ? { workspaces } : {}) });
}
