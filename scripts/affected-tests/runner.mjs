import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { partitionByRunner } from "./matcher.mjs";
import {
  DEFAULT_MAX_DEPTH,
  REPOSITORY_ROOT,
  compareCodeUnits,
} from "./shared.mjs";

const USAGE = "Usage: node scripts/affected-tests.mjs [--base <ref>] [--files <p1,p2,...>] [--max-depth <n>] [--json] [--run] [--dry-run] [--hosted] [--no-postgres] [-- <vitest-args>]";

function parseNonNegativeInt(raw, flagName) {
  if (!/^\d+$/u.test(raw)) {
    throw new Error(`${flagName} requires a non-negative integer`);
  }
  return Number.parseInt(raw, 10);
}

export function parseAffectedArgs(argv) {
  let base = null;
  let files = null;
  let json = false;
  let run = false;
  let dryRun = false;
  let hosted = false;
  let noPostgres = false;
  let maxDepth = DEFAULT_MAX_DEPTH;
  const vitestArgs = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      vitestArgs.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--base") {
      base = argv[++index] ?? "";
      if (!base) {
        throw new Error("--base requires a non-empty git ref");
      }
    } else if (arg.startsWith("--base=")) {
      base = arg.slice("--base=".length);
      if (!base) {
        throw new Error("--base requires a non-empty git ref");
      }
    } else if (arg === "--files") {
      const raw = argv[++index] ?? "";
      if (!raw) {
        throw new Error("--files requires a comma-separated list of file paths");
      }
      files = [...(files ?? []), ...raw.split(",").map((item) => item.trim()).filter(Boolean)];
    } else if (arg.startsWith("--files=")) {
      const raw = arg.slice("--files=".length);
      if (!raw) {
        throw new Error("--files requires a comma-separated list of file paths");
      }
      files = [...(files ?? []), ...raw.split(",").map((item) => item.trim()).filter(Boolean)];
    } else if (arg === "--max-depth") {
      const raw = argv[++index] ?? "";
      maxDepth = parseNonNegativeInt(raw, "--max-depth");
    } else if (arg.startsWith("--max-depth=")) {
      maxDepth = parseNonNegativeInt(arg.slice("--max-depth=".length), "--max-depth");
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--run") {
      run = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--hosted") {
      hosted = true;
    } else if (arg === "--no-postgres") {
      noPostgres = true;
    } else {
      throw new Error(`Unknown option: ${arg}\n${USAGE}`);
    }
  }

  return { base, files, json, run, dryRun, hosted, noPostgres, maxDepth, vitestArgs };
}

const FIXED_GIT_PATHS = [
  "/usr/bin/git",
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
];

function resolveFixedGitBinary() {
  for (const candidate of FIXED_GIT_PATHS) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Unable to locate git binary in fixed system directories.");
}

export function resolveDefaultBaseRef(rootDir = REPOSITORY_ROOT) {
  const gitBin = resolveFixedGitBinary();
  const mergeBase = spawnSync(gitBin, ["merge-base", "HEAD", "origin/main"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (mergeBase.status === 0) {
    const sha = mergeBase.stdout.trim();
    if (/^[0-9a-f]{40}$/u.test(sha)) {
      return sha;
    }
  }
  return "HEAD";
}

export function collectChangedFilesFromGit(baseRef, rootDir = REPOSITORY_ROOT) {
  const gitBin = resolveFixedGitBinary();
  const diffOutput = execFileSync(gitBin, ["diff", "--name-only", baseRef], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const untrackedOutput = execFileSync(gitBin, ["ls-files", "--others", "--exclude-standard"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return [...new Set([
    ...diffOutput.split(/\r?\n/u),
    ...untrackedOutput.split(/\r?\n/u),
  ].map((line) => line.trim()).filter(Boolean))].sort(compareCodeUnits);
}

export function formatAffectedTestsText({
  base,
  changedFiles,
  affectedTests,
  runners = partitionByRunner(affectedTests),
  hosted = false,
  vitestArgs = [],
}) {
  const lines = [];
  if (base) {
    lines.push(`Base ref: ${base}`);
  }
  lines.push(`Changed files (${changedFiles.length}):`);
  for (const filePath of changedFiles) {
    lines.push(`  - ${filePath}`);
  }
  lines.push(`Affected tests (${affectedTests.length}):`);
  for (const item of affectedTests) {
    lines.push(`  - ${item.path} [${item.reasons.join(", ")}]`);
  }
  if (runners.rootVitest.length > 0) {
    const suffix = vitestArgs.length > 0 ? ` ${vitestArgs.join(" ")}` : "";
    lines.push("");
    lines.push("Run command:");
    lines.push(
      hosted
        ? `npm run test:hosted -- ${runners.rootVitest.join(" ")}${suffix}`
        : `npx --no -- vitest run ${runners.rootVitest.join(" ")}${suffix}`,
    );
  }
  if (runners.coreVitest.length > 0) {
    lines.push("");
    lines.push(`Core package tests (${runners.coreVitest.length}, separate runner):`);
    for (const filePath of runners.coreVitest) {
      lines.push(`  - ${filePath}`);
    }
    lines.push("npm --workspace @openlup/core run ci");
  }
  if (runners.separate.length > 0) {
    lines.push("");
    lines.push(`Separate-runner tests (${runners.separate.length}, not passed to root Vitest):`);
    for (const filePath of runners.separate) {
      lines.push(`  - ${filePath}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function executeAffectedRootVitest({
  rootVitest,
  hosted = false,
  vitestArgs = [],
  rootDir = REPOSITORY_ROOT,
  spawnImpl = spawnSync,
}) {
  if (rootVitest.length === 0) {
    return 0;
  }
  if (hosted) {
    const result = spawnImpl(
      process.execPath,
      [resolve(rootDir, "scripts/test-hosted.mjs"), ...rootVitest, ...vitestArgs],
      { cwd: rootDir, stdio: "inherit" },
    );
    return result.status ?? 1;
  }
  const buildResult = spawnImpl(
    process.execPath,
    [resolve(rootDir, "scripts/build-packages-incremental.mjs")],
    { cwd: rootDir, stdio: "inherit" },
  );
  if ((buildResult.status ?? 1) !== 0) {
    return buildResult.status ?? 1;
  }
  const testResult = spawnImpl(
    process.execPath,
    [resolve(rootDir, "scripts/run-vitest.mjs"), "run", ...rootVitest, ...vitestArgs],
    { cwd: rootDir, stdio: "inherit" },
  );
  return testResult.status ?? 1;
}
