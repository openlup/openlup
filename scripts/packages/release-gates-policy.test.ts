import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// eslint-disable-next-line no-restricted-imports -- witness that the package api-contract copies follow the core mapping
import { compatibilityByMaturity } from "../../packages/core/scripts/public-api-config.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Runs a copy of the package's api-contract.ts against one surface entry; dist is absent, so an admitted entry stops at the build step.
function runApiContract(name: string, maturity: string, compatibilityPolicy: string): { status: number | null; stderr: string } {
  const base = join(root, ".context/scratch/release-gates-policy");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, `${name}-`));
  scratch.push(dir);
  const entry = { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" };
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", exports: { ".": entry, "./package.json": "./package.json" } }));
  writeFileSync(join(dir, "release-gates.json"), JSON.stringify({
    kind: "rail",
    compatibilityPolicies: { stable: "Stable.", experimental: "Experimental.", testing: "Testing." },
    packageSurface: { ".": { role: "rail", maturity, compatibilityPolicy, entrypoint: "dist/index.d.ts", snapshot: "api/index.api.md" } },
  }));
  mkdirSync(join(dir, "scripts"));
  cpSync(join(root, "packages", name, "scripts/api-contract.ts"), join(dir, "scripts/api-contract.ts"));
  const result = spawnSync(process.execPath, ["--experimental-strip-types", join(dir, "scripts/api-contract.ts")], { cwd: dir, encoding: "utf8", timeout: 15_000 });
  return { status: result.status, stderr: result.stderr };
}

type PolicyRow = { name: string; maturity: string; compatibilityPolicy: string; refusal: string | null };

// Rows come from the core mapping, so each package copy must admit exactly what core admits.
const maturities = Object.keys(compatibilityByMaturity);
const rows: PolicyRow[] = ["platform", "outbox"].flatMap((name): PolicyRow[] => [
  ...maturities.map((maturity): PolicyRow => ({ name, maturity, compatibilityPolicy: compatibilityByMaturity[maturity], refusal: null })),
  ...maturities.map((maturity): PolicyRow => {
    const other = maturities.find((candidate) => compatibilityByMaturity[candidate] !== compatibilityByMaturity[maturity]) as string;
    const mismatched = compatibilityByMaturity[other];
    return {
      name, maturity, compatibilityPolicy: mismatched,
      refusal: `packages/${name}/release-gates.json: . declares maturity ${maturity} with compatibilityPolicy "${mismatched}"; set compatibilityPolicy to "${compatibilityByMaturity[maturity]}" or change maturity to match`,
    };
  }),
  {
    name, maturity: "candidate", compatibilityPolicy: "stable",
    refusal: `packages/${name}/release-gates.json: . declares unknown maturity "candidate"; use one of ${maturities.join(", ")}`,
  },
]);

describe("release-gates compatibility policy follows maturity", () => {
  it("pins the core mapping the package copies follow", () => {
    expect(compatibilityByMaturity).toEqual({ stable: "stable", experimental: "experimental", testing: "testing" });
  });

  it.each(rows)("$name: maturity $maturity with policy $compatibilityPolicy", ({ name, maturity, compatibilityPolicy, refusal }: PolicyRow) => {
    const { status, stderr } = runApiContract(name, maturity, compatibilityPolicy);
    expect(status).not.toBe(0);
    if (refusal === null) {
      expect(stderr).not.toContain("release-gates.json:");
      expect(stderr).toContain("missing declaration entrypoint dist/index.d.ts");
    } else {
      expect(stderr).toContain(refusal);
    }
  });
});
