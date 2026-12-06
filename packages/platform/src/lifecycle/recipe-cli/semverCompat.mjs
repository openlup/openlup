// SemVer range matching and workspace @openlup/platform compatibility evaluation.
import { promises as fs, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asciiCompare, statOrNull } from "./fsUtils.mjs";

const OWN_PLATFORM_PACKAGE_JSON = resolve(dirname(fileURLToPath(import.meta.url)), "../../../package.json");

export function readOwnPlatformPackageJson() {
  try {
    const pkg = JSON.parse(readFileSync(OWN_PLATFORM_PACKAGE_JSON, "utf8"));
    return pkg && typeof pkg === "object" ? pkg : null;
  } catch {
    return null;
  }
}

export function readOwnPlatformVersion() {
  const pkg = readOwnPlatformPackageJson();
  if (typeof pkg?.version === "string" && pkg.version.trim()) {
    return pkg.version.trim();
  }
  return "1.6.0";
}

export function parseSemverTuple(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(String(version ?? "").trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : null,
  };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.prerelease.length) return -1;
    if (i >= b.prerelease.length) return 1;
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/u.test(ai);
    const bNum = /^\d+$/u.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return asciiCompare(ai, bi);
  }
  return 0;
}

function parseSingleComparator(comparator) {
  const trimmed = comparator.trim();
  if (!trimmed) return null;
  const opMatch = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/u.exec(trimmed);
  if (!opMatch) return null;
  const op = opMatch[1] ?? "=";
  const base = parseSemverTuple(opMatch[2]);
  if (!base) return null;
  return { op, base };
}

function matchesComparator(installed, { op, base }) {
  if (op === "^") {
    if (compareSemver(installed, base) < 0) return false;
    if (base.major > 0) return installed.major === base.major;
    if (base.minor > 0) return installed.major === 0 && installed.minor === base.minor;
    return installed.major === 0 && installed.minor === 0 && installed.patch === base.patch;
  }
  if (op === "~") {
    return installed.major === base.major && installed.minor === base.minor && compareSemver(installed, base) >= 0;
  }
  if (op === ">=") return compareSemver(installed, base) >= 0;
  if (op === "<=") return compareSemver(installed, base) <= 0;
  if (op === ">") return compareSemver(installed, base) > 0;
  if (op === "<") return compareSemver(installed, base) < 0;
  return compareSemver(installed, base) === 0;
}

export function satisfiesSimpleRange(installedStr, rangeStr) {
  const installed = parseSemverTuple(installedStr);
  if (!installed) return null;
  const raw = String(rangeStr ?? "").trim();
  if (!raw) return null;

  const orGroups = raw.split("||");
  let sawValidGroup = false;
  for (const group of orGroups) {
    const parts = group.trim().split(/\s+/u).filter(Boolean);
    if (parts.length === 0) return null;
    // Rejoin operator tokens separated from version by space (e.g. ">= 1.3.0")
    const rawComparators = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (/^(?:\^|~|>=|<=|>|<|=)$/u.test(parts[i]) && i + 1 < parts.length) {
        rawComparators.push(`${parts[i]}${parts[i + 1]}`);
        i += 1;
      } else {
        rawComparators.push(parts[i]);
      }
    }
    const parsedComparators = [];
    for (const comp of rawComparators) {
      const parsed = parseSingleComparator(comp);
      if (!parsed) return null;
      parsedComparators.push(parsed);
    }
    sawValidGroup = true;

    // Per SemVer / npm semver: an installed prerelease matches an AND group only if at least one comparator
    // in that group explicitly specifies a prerelease on the same [major, minor, patch] tuple.
    if (installed.prerelease) {
      const hasMatchingPrereleaseTuple = parsedComparators.some(
        ({ base }) =>
          Boolean(base.prerelease) &&
          base.major === installed.major &&
          base.minor === installed.minor &&
          base.patch === installed.patch,
      );
      if (!hasMatchingPrereleaseTuple) continue;
    }

    if (parsedComparators.every((parsed) => matchesComparator(installed, parsed))) {
      return true;
    }
  }
  return sawValidGroup ? false : null;
}

export function areRangesMutuallyCompatible(ranges, referenceVersion = null) {
  const uniqueRanges = [...new Set(ranges.filter((r) => typeof r === "string" && r.trim()))];
  if (uniqueRanges.length <= 1) return true;
  const candidates = new Set();
  if (referenceVersion) candidates.add(referenceVersion);
  for (const range of uniqueRanges) {
    const matches = range.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/gu) ?? [];
    for (const version of matches) {
      candidates.add(version);
      const tuple = parseSemverTuple(version);
      if (tuple) {
        candidates.add(`${tuple.major}.${tuple.minor}.${tuple.patch + 1}`);
        candidates.add(`${tuple.major}.${tuple.minor + 1}.0`);
      }
    }
  }
  for (const candidate of candidates) {
    if (uniqueRanges.every((range) => satisfiesSimpleRange(candidate, range) === true)) {
      return true;
    }
  }
  return false;
}

export async function resolveWorkspaceContext(startDir, cwd) {
  const roots = [startDir, cwd, dirname(fileURLToPath(import.meta.url))];
  for (const seed of roots) {
    let dir = await fs.realpath(seed);
    for (;;) {
      const monoPkg = join(dir, "packages", "platform", "package.json");
      const nodeModPkg = join(dir, "node_modules", "@openlup", "platform", "package.json");
      const vitestEntry = join(dir, "node_modules", "vitest", "vitest.mjs");
      const tscEntry = join(dir, "node_modules", "typescript", "bin", "tsc");
      const hasVitest = Boolean(await statOrNull(vitestEntry));
      const hasTsc = Boolean(await statOrNull(tscEntry));

      if (await statOrNull(monoPkg)) {
        const pkg = JSON.parse(await fs.readFile(monoPkg, "utf8"));
        const changesDir = join(dir, "packages", "platform", "changes");
        const hasChanges = Boolean(await statOrNull(changesDir));
        return {
          workspaceRoot: dir,
          platformVersion: typeof pkg.version === "string" ? pkg.version : null,
          isMonorepoSource: true,
          hasUnreleasedChanges: hasChanges,
          vitestEntry: hasVitest ? vitestEntry : null,
          tscEntry: hasTsc ? tscEntry : null,
        };
      }
      if (await statOrNull(nodeModPkg)) {
        const pkg = JSON.parse(await fs.readFile(nodeModPkg, "utf8"));
        return {
          workspaceRoot: dir,
          platformVersion: typeof pkg.version === "string" ? pkg.version : null,
          isMonorepoSource: false,
          hasUnreleasedChanges: false,
          vitestEntry: hasVitest ? vitestEntry : null,
          tscEntry: hasTsc ? tscEntry : null,
        };
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return {
    workspaceRoot: await fs.realpath(cwd),
    platformVersion: null,
    isMonorepoSource: false,
    hasUnreleasedChanges: false,
    vitestEntry: null,
    tscEntry: null,
  };
}

export function evaluatePlatformCompatibility(workspace, manifest) {
  if (!workspace.platformVersion) {
    return {
      state: "unknown",
      compatible: true,
      installedVersion: null,
      requiredRange: manifest.openlupPlatformRange,
      note: "Installed @openlup/platform version could not be located from this directory.",
    };
  }
  const directMatch = satisfiesSimpleRange(workspace.platformVersion, manifest.openlupPlatformRange);
  if (directMatch === true) {
    return {
      state: "compatible",
      compatible: true,
      installedVersion: workspace.platformVersion,
      requiredRange: manifest.openlupPlatformRange,
      note: `Installed @openlup/platform@${workspace.platformVersion} satisfies ${manifest.openlupPlatformRange}.`,
    };
  }
  if (directMatch === null) {
    return {
      state: "unsupported-range",
      compatible: false,
      installedVersion: workspace.platformVersion,
      requiredRange: manifest.openlupPlatformRange,
      note: `Unsupported openlupPlatformRange syntax: ${manifest.openlupPlatformRange}.`,
    };
  }
  const installedTuple = parseSemverTuple(workspace.platformVersion);
  const testedTuple = parseSemverTuple(manifest.testedAgainstPlatformVersion);
  const isMonorepoDevTag =
    Array.isArray(testedTuple?.prerelease) && testedTuple.prerelease.length === 1 && testedTuple.prerelease[0] === "dev";
  if (
    workspace.isMonorepoSource &&
    workspace.hasUnreleasedChanges &&
    installedTuple &&
    testedTuple &&
    isMonorepoDevTag &&
    installedTuple.major === testedTuple.major &&
    installedTuple.minor + 1 === testedTuple.minor &&
    satisfiesSimpleRange(`${testedTuple.major}.${testedTuple.minor}.${testedTuple.patch}`, manifest.openlupPlatformRange) === true
  ) {
    return {
      state: "monorepo-next-minor",
      compatible: true,
      installedVersion: workspace.platformVersion,
      requiredRange: manifest.openlupPlatformRange,
      note: `Monorepo @openlup/platform@${workspace.platformVersion} includes unreleased ${manifest.testedAgainstPlatformVersion} worktree exports; Stages 1-3 verify the actual runtime surface.`,
    };
  }
  return {
    state: "incompatible",
    compatible: false,
    installedVersion: workspace.platformVersion,
    requiredRange: manifest.openlupPlatformRange,
    note: `Installed @openlup/platform@${workspace.platformVersion} does not satisfy ${manifest.openlupPlatformRange}.`,
  };
}
