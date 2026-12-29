import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runRecipeCommand } from "../../src/lifecycle/recipeCli.mjs";
import { runRecipeNativeLoad } from "../../src/lifecycle/recipe-cli/vitestRunner.mjs";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../../..");
const OPENLUP_BIN = resolve(REPO_ROOT, "packages/platform/src/lifecycle/openlup.mjs");
const CATALOG_DIR = resolve(THIS_DIR, "fixtures/recipe-catalog");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  args: readonly string[],
  options: { readonly cwd?: string } = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [OPENLUP_BIN, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("openlup recipe CLI (Agent-DX list|show|add|verify)", () => {
  it("lists and filters synthetic catalog recipes in both JSON (formatVersion=1) and human formats", async () => {
    const listAll = await runCli(["recipe", "list", "--catalog", CATALOG_DIR, "--json"]);
    expect(listAll.exitCode).toBe(0);
    const body = JSON.parse(listAll.stdout) as {
      formatVersion: number;
      command: string;
      state: string;
      totalCount: number;
      filteredCount: number;
      domainCounts: Record<string, number>;
      recipes: readonly { id: string; domain: string; status: string }[];
    };
    expect(body.formatVersion).toBe(1);
    expect(body.command).toBe("recipe list");
    expect(body.state).toBe("complete");
    expect(body.totalCount).toBe(2);
    expect(body.filteredCount).toBe(2);
    expect(Object.keys(body.domainCounts)).toHaveLength(2);

    const filtered = await runCli([
      "recipe",
      "list",
      "--catalog",
      CATALOG_DIR,
      "--domain",
      "shipping",
      "--status",
      "exemplar",
      "--json",
    ]);
    expect(filtered.exitCode).toBe(0);
    const filteredBody = JSON.parse(filtered.stdout) as { recipes: readonly { id: string }[] };
    expect(filteredBody.recipes.map((r) => r.id)).toEqual(["shipping/fixture-ship"]);

    const human = await runCli(["recipe", "list", "--catalog", CATALOG_DIR, "--domain", "payments"]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("payments/fixture-pay");
    expect(human.stdout).toContain("openlup recipe add <id>");
  });

  it("shows recipe manifests and fails cleanly on missing or invalid recipe ids", async () => {
    const shown = await runCli(["recipe", "show", "payments/fixture-pay", "--catalog", CATALOG_DIR, "--json"]);
    expect(shown.exitCode).toBe(0);
    const body = JSON.parse(shown.stdout) as {
      formatVersion: number;
      command: string;
      installCommand: string;
      manifest: { id: string; providerKind: string; browserSurface: { kind: string } };
    };
    expect(body.formatVersion).toBe(1);
    expect(body.command).toBe("recipe show");
    expect(body.manifest.id).toBe("payments/fixture-pay");
    expect(body.manifest.providerKind).toBe("fixture_pay");
    expect(body.manifest.browserSurface.kind).toBe("adapter-component");
    expect(body.installCommand).toContain("openlup recipe add payments/fixture-pay");

    const missing = await runCli(["recipe", "show", "payments/nonexistent", "--catalog", CATALOG_DIR, "--json"]);
    expect(missing.exitCode).toBe(1);
    const missingBody = JSON.parse(missing.stdout) as { findings: readonly { code: string }[] };
    expect(missingBody.findings[0]?.code).toBe("OPENLUP_E_RECIPE_NOT_FOUND");

    const badId = await runCli(["recipe", "show", "../escape/hack", "--catalog", CATALOG_DIR, "--json"]);
    expect(badId.exitCode).toBe(64);
    const badIdBody = JSON.parse(badId.stdout) as { findings: readonly { code: string }[] };
    expect(badIdBody.findings[0]?.code).toBe("OPENLUP_E_CLI_INPUT");
  });

  it("installs recipes into owned/adapters/<domain>/<provider> and passes Stages 1-3 via 1-command --verify", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-app-");

    // 1. Install + verify payments/fixture-pay (includes browser/ + csp.json!) into default owned/adapters/payments/fixture-pay
    const payDest = join(appDir, "owned/adapters/payments/fixture-pay");
    const addPay = await runCli([
      "recipe",
      "add",
      "payments/fixture-pay",
      "--dest",
      payDest,
      "--catalog",
      CATALOG_DIR,
      "--verify",
      "--json",
    ]);
    expect(addPay.exitCode).toBe(0);
    const payBody = JSON.parse(addPay.stdout) as {
      formatVersion: number;
      command: string;
      state: string;
      filesCopied: number;
      recipeTreeSha256: string;
      verification: {
        state: string;
        provenanceState: string;
        stages: {
          manifest: { passed: boolean };
          staticIsolation: { passed: boolean; filesScanned: number };
          stages1to3Tests: { passed: boolean; numTotalTests: number; numFailedTests: number };
        };
      };
    };
    expect(payBody.formatVersion).toBe(1);
    expect(payBody.command).toBe("recipe add");
    expect(payBody.state).toBe("installed-and-verified");
    expect(payBody.filesCopied).toBeGreaterThanOrEqual(9);
    expect(payBody.recipeTreeSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(payBody.verification.state).toBe("satisfied");
    expect(payBody.verification.provenanceState).toBe("pristine");
    expect(payBody.verification.stages.manifest.passed).toBe(true);
    expect(payBody.verification.stages.staticIsolation.passed).toBe(true);
    expect(payBody.verification.stages.stages1to3Tests.passed).toBe(true);
    expect(payBody.verification.stages.stages1to3Tests.numTotalTests).toBeGreaterThanOrEqual(2);
    expect(payBody.verification.stages.stages1to3Tests.numFailedTests).toBe(0);

    // Verify provenance ledger exists outside RECIPE_DIR so allFiles parity stays exact
    const provRaw = await fs.readFile(join(appDir, "owned/adapters/.openlup-provenance.json"), "utf8");
    const prov = JSON.parse(provRaw) as { recipes: Record<string, { recipeTreeSha256: string }> };
    expect(prov.recipes["payments/fixture-pay"]?.recipeTreeSha256).toBe(payBody.recipeTreeSha256);

    // 2. Also prove a second domain (shipping/fixture-ship) installs cleanly into the same owned/adapters container
    const shipDest = join(appDir, "owned/adapters/shipping/fixture-ship");
    const addShip = await runCli([
      "recipe",
      "add",
      "shipping/fixture-ship",
      "--dest",
      shipDest,
      "--catalog",
      CATALOG_DIR,
      "--verify",
      "--json",
    ]);
    expect(addShip.exitCode).toBe(0);
    const shipBody = JSON.parse(addShip.stdout) as { state: string; verification: { stages: { stages1to3Tests: { passed: boolean } } } };
    expect(shipBody.state).toBe("installed-and-verified");
    expect(shipBody.verification.stages.stages1to3Tests.passed).toBe(true);
  }, 30_000);

  it("enforces overwrite refusal, --force, symlink refusal, local-edit provenance, and recipe-contract isolation checks", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-sec-");
    const dest = join(appDir, "owned/adapters/shipping/fixture-ship");

    // Initial install without --verify
    const initial = await runCli([
      "recipe",
      "add",
      "shipping/fixture-ship",
      "--dest",
      dest,
      "--catalog",
      CATALOG_DIR,
      "--json",
    ]);
    expect(initial.exitCode).toBe(0);

    // Re-add without --force refuses cleanly (exit 1)
    const conflict = await runCli([
      "recipe",
      "add",
      "shipping/fixture-ship",
      "--dest",
      dest,
      "--catalog",
      CATALOG_DIR,
      "--json",
    ]);
    expect(conflict.exitCode).toBe(1);
    const conflictBody = JSON.parse(conflict.stdout) as { findings: readonly { code: string }[] };
    expect(conflictBody.findings[0]?.code).toBe("OPENLUP_E_RECIPE_DEST_EXISTS");

    // Legitimate local edit preserves verify pass while marking provenance locally-modified
    const adapterPath = join(dest, "server/adapter.ts");
    const originalAdapter = await fs.readFile(adapterPath, "utf8");
    await fs.writeFile(adapterPath, `// local store ownership note\n${originalAdapter}`, "utf8");

    const verifyModified = await runCli(["recipe", "verify", dest, "--skip-tests", "--json"]);
    expect(verifyModified.exitCode).toBe(0);
    const modBody = JSON.parse(verifyModified.stdout) as { state: string; provenanceState: string };
    expect(modBody.state).toBe("satisfied");
    expect(modBody.provenanceState).toBe("locally-modified");

    // Planted recipe-contract violation (ambient env read + vendor SDK import) fails verify (exit 1)
    const envExpr = `${"proc" + "ess"}.${"env"}.LEAKED_KEY`;
    await fs.writeFile(
      adapterPath,
      `import fakeSdk from "vendor-sdk-package";\nconst bad = ${envExpr};\nvoid fakeSdk;\nvoid bad;\n${originalAdapter}`,
      "utf8",
    );
    const verifyViolation = await runCli(["recipe", "verify", dest, "--skip-tests", "--json"]);
    expect(verifyViolation.exitCode).toBe(1);
    const violBody = JSON.parse(verifyViolation.stdout) as {
      findings: readonly { code: string }[];
      stages: { staticIsolation: { passed: boolean; violations: readonly string[] } };
    };
    expect(violBody.findings.some((f) => f.code === "OPENLUP_E_RECIPE_ISOLATION_VIOLATION")).toBe(true);
    expect(violBody.stages.staticIsolation.passed).toBe(false);
    expect(violBody.stages.staticIsolation.violations.length).toBeGreaterThanOrEqual(2);

    // --force cleanly restores pristine recipe files
    const forced = await runCli([
      "recipe",
      "add",
      "shipping/fixture-ship",
      "--dest",
      dest,
      "--catalog",
      CATALOG_DIR,
      "--force",
      "--json",
    ]);
    expect(forced.exitCode).toBe(0);
    const verifyRestored = await runCli(["recipe", "verify", dest, "--skip-tests", "--json"]);
    expect(verifyRestored.exitCode).toBe(0);
    expect((JSON.parse(verifyRestored.stdout) as { provenanceState: string }).provenanceState).toBe("pristine");

    // Symlinked destination is refused (exit 74) without writing into target
    const outsideTarget = join(appDir, "outside-target");
    await fs.mkdir(outsideTarget, { recursive: true });
    const symlinkDest = join(appDir, "linked-dest");
    await fs.symlink(outsideTarget, symlinkDest, "dir");
    const symlinkAdd = await runCli([
      "recipe",
      "add",
      "shipping/fixture-ship",
      "--dest",
      symlinkDest,
      "--catalog",
      CATALOG_DIR,
      "--json",
    ]);
    expect(symlinkAdd.exitCode).toBe(74);
    expect((await fs.readdir(outsideTarget)).length).toBe(0);

    // Invalid invocation and missing catalog exit 64 and 74 respectively
    const badCmd = await runCli(["recipe", "unknown-subcommand", "--json"]);
    expect(badCmd.exitCode).toBe(64);
    const missingCatalog = await runCli(["recipe", "list", "--catalog", join(appDir, "does-not-exist"), "--json"]);
    expect(missingCatalog.exitCode).toBe(74);
  });

  it("installs into default owned/adapters/<domain>/<provider> from an external app cwd and prints --help", async () => {
    const helpRes = await runCli(["recipe", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("openlup recipe add <id>");

    const appDir = await makeTempDir("openlup-recipe-cli-default-dest-");
    const added = await runCli(["recipe", "add", "shipping/fixture-ship", "--catalog", CATALOG_DIR, "--verify", "--json"], {
      cwd: appDir,
    });
    expect(added.exitCode).toBe(0);
    const body = JSON.parse(added.stdout) as {
      dest: string;
      state: string;
      verification: { state: string; stages: { stages1to3Tests: { passed: boolean; numTotalTests: number } } };
    };
    expect(body.dest).toBe("owned/adapters/shipping/fixture-ship");
    expect(body.state).toBe("installed-and-verified");
    expect(body.verification.state).toBe("satisfied");
    expect(body.verification.stages.stages1to3Tests.passed).toBe(true);
    expect(body.verification.stages.stages1to3Tests.numTotalTests).toBeGreaterThanOrEqual(2);

    // Owned-adapters index.json was materialized cleanly outside RECIPE_DIR
    const ownedIdx = JSON.parse(await fs.readFile(join(appDir, "owned/adapters/index.json"), "utf8")) as {
      recipes: readonly { id: string }[];
    };
    expect(ownedIdx.recipes.map((r) => r.id)).toEqual(["shipping/fixture-ship"]);
  }, 30_000);

  it("blocks schema/ symlink escape, catalog overlap under tmpdir, recipe-contract bypasses, manifest drift, and test failures", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-regressions-");

    // 1. Symlinked owned/adapters/index.json must be refused (exit 74) with zero writes to outside file OR dest,
    // and the retired ../../schema/ copy hack must never create owned/adapters/schema.
    const outsideIndex = join(appDir, "outside-index.json");
    await fs.writeFile(outsideIndex, "untouched\n", "utf8");
    await fs.mkdir(join(appDir, "owned/adapters"), { recursive: true });
    await fs.symlink(outsideIndex, join(appDir, "owned/adapters/index.json"));
    const indexEscape = await runCli(
      ["recipe", "add", "payments/fixture-pay", "--catalog", CATALOG_DIR, "--json"],
      { cwd: appDir },
    );
    expect(indexEscape.exitCode).toBe(74);
    expect((JSON.parse(indexEscape.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_UNSAFE_PATH",
    );
    expect(await fs.readFile(outsideIndex, "utf8")).toBe("untouched\n");
    await fs.unlink(join(appDir, "owned/adapters/index.json"));

    // 2. Source-dest overlap under tmpdir (even with --force) is refused with OPENLUP_E_RECIPE_DEST_CONFLICT
    const tempCatalog = join(appDir, "temp-catalog");
    await fs.cp(join(CATALOG_DIR, "shipping/fixture-ship"), join(tempCatalog, "shipping/fixture-ship"), { recursive: true });
    await fs.copyFile(join(CATALOG_DIR, "index.json"), join(tempCatalog, "index.json"));
    const overlap = await runCli([
      "recipe",
      "add",
      "shipping/fixture-ship",
      "--catalog",
      tempCatalog,
      "--dest",
      join(tempCatalog, "shipping/fixture-ship"),
      "--force",
      "--json",
    ]);
    expect(overlap.exitCode).toBe(1);
    const overlapBody = JSON.parse(overlap.stdout) as {
      command: string;
      state: string;
      findings: readonly { code: string }[];
    };
    expect(overlapBody.command).toBe("recipe add");
    expect(overlapBody.state).toBe("refused");
    expect(overlapBody.findings[0]?.code).toBe("OPENLUP_E_RECIPE_DEST_CONFLICT");

    // 3. Positive control: valid export containing "from '...'" and bracket-env text inside string literals must NOT false-positive
    const shipDest = join(appDir, "owned/adapters/shipping/fixture-ship");
    const installShip = await runCli(
      ["recipe", "add", "shipping/fixture-ship", "--catalog", CATALOG_DIR, "--json"],
      { cwd: appDir },
    );
    expect(installShip.exitCode).toBe(0);
    const adapterPath = join(shipDest, "server/adapter.ts");
    const originalAdapter = await fs.readFile(adapterPath, "utf8");
    const envDocString = `${"proc" + "ess"}["${"env"}"]`;
    await fs.writeFile(
      adapterPath,
      `${originalAdapter}\nexport function describeSource() { return \`Loaded from 'FixtureShip' catalog without ${envDocString}\`; }\n`,
      "utf8",
    );
    const positiveVerify = await runCli(["recipe", "verify", shipDest, "--skip-tests", "--json"]);
    expect(positiveVerify.exitCode).toBe(0);
    expect((JSON.parse(positiveVerify.stdout) as { stages: { staticIsolation: { passed: boolean } } }).stages.staticIsolation.passed).toBe(true);

    // 4. Negative control: multiline export, optional-chain env/fetch, and compound dynamic import bypasses are caught AND skip Vitest
    const optChainEnv = `${"proc" + "ess"}?.${"env"}`;
    await fs.writeFile(
      adapterPath,
      `export const ok = 1;\nimport"vendor-sdk";\nimport{x}from"vendor-sdk-2";\nconst e = ${optChainEnv};\nconst f = () => globalThis?.fetch("https://example.com");\nconst d = () => import("@openlup/core" + "/evil");\nvoid ok; void x; void e; void f; void d;\n${originalAdapter}`,
      "utf8",
    );
    const bypassVerify = await runCli(["recipe", "verify", shipDest, "--json"]);
    expect(bypassVerify.exitCode).toBe(1);
    const bypassBody = JSON.parse(bypassVerify.stdout) as {
      stages: {
        staticIsolation: { passed: boolean; violations: readonly string[] };
        stages1to3Tests: { state: string; passed: boolean };
      };
    };
    expect(bypassBody.stages.staticIsolation.passed).toBe(false);
    expect(bypassBody.stages.staticIsolation.violations.some((v) => v.includes("vendor-sdk"))).toBe(true);
    expect(bypassBody.stages.staticIsolation.violations.some((v) => v.includes("vendor-sdk-2"))).toBe(true);
    expect(bypassBody.stages.staticIsolation.violations.some((v) => v.includes("ambient runtime environment read"))).toBe(true);
    expect(bypassBody.stages.staticIsolation.violations.some((v) => v.includes("ambient global fetch()"))).toBe(true);
    expect(bypassBody.stages.staticIsolation.violations.some((v) => v.includes("non-literal dynamic import"))).toBe(true);
    expect(bypassBody.stages.stages1to3Tests.state).toBe("skipped");
    expect(bypassBody.stages.stages1to3Tests.passed).toBe(false);

    // Restore clean adapter, then verify manifest/disk inventory drift, JSON null manifest, and incompatible platform range
    await fs.writeFile(adapterPath, originalAdapter, "utf8");
    const manifestPath = join(shipDest, "recipe.json");
    const originalManifestRaw = await fs.readFile(manifestPath, "utf8");

    // 4b. Valid JSON `null` in recipe.json returns clean exit 1 OPENLUP_E_RECIPE_MANIFEST_INVALID (never TypeError/74)
    await fs.writeFile(manifestPath, "null\n", "utf8");
    const nullManifestVerify = await runCli(["recipe", "verify", shipDest, "--skip-tests", "--json"]);
    expect(nullManifestVerify.exitCode).toBe(1);
    expect((JSON.parse(nullManifestVerify.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_MANIFEST_INVALID",
    );

    // 4c. Incompatible openlupPlatformRange returns exit 1 OPENLUP_E_RECIPE_PLATFORM_RANGE
    const parsedManifest = JSON.parse(originalManifestRaw) as Record<string, unknown>;
    await fs.writeFile(
      manifestPath,
      `${JSON.stringify({ ...parsedManifest, openlupPlatformRange: "^9.0.0" }, null, 2)}\n`,
      "utf8",
    );
    const badRangeVerify = await runCli(["recipe", "verify", shipDest, "--skip-tests", "--json"]);
    expect(badRangeVerify.exitCode).toBe(1);
    expect((JSON.parse(badRangeVerify.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_PLATFORM_RANGE",
    );
    await fs.writeFile(manifestPath, originalManifestRaw, "utf8");

    // 4d. Older installed @openlup/platform refuses plan, add (including --verify/--force/--allow-unverified), and verify before mutating the store
    const olderStore = await makeTempDir("openlup-recipe-older-store-");
    const olderPlatformPkgDir = join(olderStore, "node_modules/@openlup/platform");
    await fs.mkdir(olderPlatformPkgDir, { recursive: true });
    await fs.writeFile(join(olderPlatformPkgDir, "package.json"), JSON.stringify({ name: "@openlup/platform", version: "1.16.0" }));
    const floorCatalog = await makeTempDir("openlup-recipe-floor-catalog-");
    const floorRecipeDir = join(floorCatalog, "shipping/fixture-ship");
    await fs.cp(join(CATALOG_DIR, "shipping/fixture-ship"), floorRecipeDir, { recursive: true });
    const floorManifestRaw = await fs.readFile(join(floorRecipeDir, "recipe.json"), "utf8");
    const floorManifest = JSON.parse(floorManifestRaw) as Record<string, unknown>;
    await fs.writeFile(
      join(floorRecipeDir, "recipe.json"),
      `${JSON.stringify({ ...floorManifest, openlupPlatformRange: "^1.17.0", testedAgainstPlatformVersion: "1.17.0" }, null, 2)}\n`,
      "utf8",
    );
    const baseIndex = JSON.parse(await fs.readFile(join(CATALOG_DIR, "index.json"), "utf8")) as {
      schemaVersion: number;
      recipes: { id: string; openlupPlatformRange: string; testedAgainstPlatformVersion: string }[];
    };
    const shipIndexEntry = baseIndex.recipes.find((r) => r.id === "shipping/fixture-ship")!;
    await fs.writeFile(
      join(floorCatalog, "index.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        recipes: [{ ...shipIndexEntry, openlupPlatformRange: "^1.17.0", testedAgainstPlatformVersion: "1.17.0" }],
      }, null, 2)}\n`,
      "utf8",
    );
    const olderPlan = await runCli(["recipe", "plan", "shipping/fixture-ship", "--catalog", floorCatalog, "--json"], { cwd: olderStore });
    expect(olderPlan.exitCode).toBe(1);
    expect((JSON.parse(olderPlan.stdout) as { conflicts: readonly { code: string }[] }).conflicts.map((c) => c.code)).toContain(
      "OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT",
    );
    for (const extra of [[], ["--verify"], ["--force"], ["--allow-unverified"]] as const) {
      const targetDest = join(olderStore, "owned/adapters/shipping/fixture-ship");
      const olderAdd = await runCli(
        ["recipe", "add", "shipping/fixture-ship", "--dest", targetDest, "--catalog", floorCatalog, ...extra, "--json"],
        { cwd: olderStore },
      );
      expect(olderAdd.exitCode).toBe(1);
      const body = JSON.parse(olderAdd.stdout) as {
        state: string;
        installedPlatformVersion: string;
        requiredPlatformRange: string;
        findings: readonly { code: string }[];
      };
      expect(body.state).toBe("refused");
      expect(body.installedPlatformVersion).toBe("1.16.0");
      expect(body.requiredPlatformRange).toBe("^1.17.0");
      expect(body.findings[0]?.code).toBe("OPENLUP_E_RECIPE_PLATFORM_RANGE");
      await expect(fs.access(join(olderStore, "owned"))).rejects.toThrow();
    }
    const olderVerify = await runCli(["recipe", "verify", floorRecipeDir, "--skip-tests", "--skip-typecheck", "--json"], { cwd: olderStore });
    expect(olderVerify.exitCode).toBe(1);
    expect((JSON.parse(olderVerify.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_PLATFORM_RANGE",
    );
    // Compatible store version (1.17.0) passes plan and add without refusal
    await fs.writeFile(join(olderPlatformPkgDir, "package.json"), JSON.stringify({ name: "@openlup/platform", version: "1.17.0" }));
    const compatPlan = await runCli(["recipe", "plan", "shipping/fixture-ship", "--catalog", floorCatalog, "--json"], { cwd: olderStore });
    expect(compatPlan.exitCode).toBe(0);
    expect((JSON.parse(compatPlan.stdout) as { state: string }).state).toBe("complete");
    const compatAdd = await runCli(["recipe", "add", "shipping/fixture-ship", "--catalog", floorCatalog, "--json"], { cwd: olderStore });
    expect(compatAdd.exitCode).toBe(0);
    expect((JSON.parse(compatAdd.stdout) as { state: string }).state).toBe("installed");

    const extraFile = join(shipDest, "server/undeclared.ts");
    await fs.writeFile(extraFile, "export const extra = 1;\n", "utf8");
    const driftVerify = await runCli(["recipe", "verify", shipDest, "--skip-tests", "--json"]);
    expect(driftVerify.exitCode).toBe(1);
    expect((JSON.parse(driftVerify.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_MANIFEST_INVALID",
    );
    await fs.unlink(extraFile);

    // 5. Failing Vitest assertion fails verify with OPENLUP_E_RECIPE_TESTS_FAILED
    const mountProofPath = join(shipDest, "tests/mount-proof.test.ts");
    const origMountProof = await fs.readFile(mountProofPath, "utf8");
    await fs.writeFile(
      mountProofPath,
      `${origMountProof}\nimport { it as _it, expect as _expect } from "vitest";\n_it("planted failure", () => { _expect(1).toBe(2); });\n`,
      "utf8",
    );
    const failingTests = await runCli(["recipe", "verify", shipDest, "--json"]);
    expect(failingTests.exitCode).toBe(1);
    expect((JSON.parse(failingTests.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_TESTS_FAILED",
    );
    await fs.writeFile(mountProofPath, origMountProof, "utf8");

    // 6. Cross-subcommand invalid flags, empty verify path, --region filtering, and non-canonical --dest hint
    expect((await runCli(["recipe", "list", "--catalog", CATALOG_DIR, "--force", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "verify", shipDest, "--catalog", CATALOG_DIR, "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "verify", "", "--json"])).exitCode).toBe(64);

    const regionFiltered = await runCli(["recipe", "list", "--catalog", CATALOG_DIR, "--region", "US", "--json"]);
    expect(regionFiltered.exitCode).toBe(0);
    expect((JSON.parse(regionFiltered.stdout) as { filteredCount: number }).filteredCount).toBe(2);

    const nonCanonical = await runCli([
      "recipe",
      "add",
      "payments/fixture-pay",
      "--dest",
      join(appDir, "custom-fixture-pay"),
      "--catalog",
      CATALOG_DIR,
      "--verify",
      "--json",
    ]);
    expect(nonCanonical.exitCode).toBe(1);
    const ncBody = JSON.parse(nonCanonical.stdout) as { verification: { findings: readonly { code: string }[] } };
    expect(ncBody.verification.findings.some((f) => f.code === "OPENLUP_E_RECIPE_NONCANONICAL_DEST")).toBe(true);
  }, 30_000);

  it("scaffolds recipe-contract-compliant recipes across domains with --verify, overwrite/symlink refusal, and flag validation", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-scaffold-");

    // 1. Scaffold payments/acme-pay into default owned/adapters/payments/acme-pay and verify offline Stages 1-3
    const scaffoldPay = await runCli(
      ["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--verify", "--json"],
      { cwd: appDir },
    );
    expect(scaffoldPay.exitCode).toBe(0);
    const payBody = JSON.parse(scaffoldPay.stdout) as {
      formatVersion: number;
      command: string;
      state: string;
      recipeId: string;
      providerKind: string;
      dest: string;
      filesCreated: number;
      exemplarRef: string;
      verification: {
        state: string;
        provenanceState: string;
        stages: {
          manifest: { passed: boolean };
          staticIsolation: { passed: boolean; filesScanned: number };
          stages1to3Tests: { passed: boolean; numPassedTests: number; numTotalTests: number };
        };
      };
    };
    expect(payBody.formatVersion).toBe(1);
    expect(payBody.command).toBe("recipe scaffold");
    expect(payBody.state).toBe("scaffold-only");
    expect(payBody.recipeId).toBe("payments/acme-pay");
    expect(payBody.providerKind).toBe("acme_pay");
    expect(payBody.dest).toBe("owned/adapters/payments/acme-pay");
    expect(payBody.filesCreated).toBe(9);
    expect(payBody.exemplarRef).toBe("payments/adyen");
    expect(payBody.verification.state).toBe("scaffold-only");
    expect(payBody.verification.provenanceState).toBe("pristine");
    expect(payBody.verification.stages.manifest.passed).toBe(true);
    expect(payBody.verification.stages.staticIsolation.passed).toBe(true);
    expect(payBody.verification.stages.staticIsolation.filesScanned).toBe(4);
    expect(payBody.verification.stages.stages1to3Tests.passed).toBe(true);
    expect(payBody.verification.stages.stages1to3Tests.numPassedTests).toBe(
      payBody.verification.stages.stages1to3Tests.numTotalTests,
    );

    // Standalone verify on a scaffold skeleton exits 1 with OPENLUP_E_RECIPE_SCAFFOLD_UNIMPLEMENTED unless --allow-scaffold
    const standaloneVerify = await runCli(["recipe", "verify", join(appDir, "owned/adapters/payments/acme-pay"), "--json"]);
    expect(standaloneVerify.exitCode).toBe(1);
    expect(
      (JSON.parse(standaloneVerify.stdout) as { findings: readonly { code: string }[] }).findings.some(
        (f) => f.code === "OPENLUP_E_RECIPE_SCAFFOLD_UNIMPLEMENTED",
      ),
    ).toBe(true);
    const allowedVerify = await runCli([
      "recipe",
      "verify",
      join(appDir, "owned/adapters/payments/acme-pay"),
      "--allow-scaffold",
      "--json",
    ]);
    expect(allowedVerify.exitCode).toBe(0);
    expect((JSON.parse(allowedVerify.stdout) as { state: string }).state).toBe("scaffold-only");

    // Verify scaffold uses @openlup/platform/adapter-kit and dynamic platform version (zero 1.4.0-dev)
    const scaffoldClient = await fs.readFile(join(appDir, "owned/adapters/payments/acme-pay/server/client.ts"), "utf8");
    expect(scaffoldClient).toContain("@openlup/platform/adapter-kit");
    expect(scaffoldClient).toContain("createHardenedFetch");
    const scaffoldManifest = JSON.parse(
      await fs.readFile(join(appDir, "owned/adapters/payments/acme-pay/recipe.json"), "utf8"),
    ) as { testedAgainstPlatformVersion: string };
    expect(scaffoldManifest.testedAgainstPlatformVersion).not.toContain("1.4.0-dev");

    // 2. Verify every one of the 8 supported domains scaffolds cleanly and emits an exportName that actually exists on @openlup/platform
    for (const domain of [
      "payments",
      "fulfillment",
      "shipping",
      "tax",
      "communications",
      "accounting",
      "observability",
      "channels",
    ]) {
      const slug = `sample-${domain}`;
      const res = await runCli(
        [
          "recipe",
          "scaffold",
          "--domain",
          domain,
          "--provider",
          slug,
          ...(domain === "shipping" ? ["--verify"] : []),
          "--json",
        ],
        { cwd: appDir },
      );
      expect(res.exitCode, `scaffold failed for domain ${domain}`).toBe(0);
      const body = JSON.parse(res.stdout) as {
        state: string;
        recipeId: string;
        conformanceRunner: { importPath: string; exportName: string };
      };
      expect(body.recipeId).toBe(`${domain}/${slug}`);
      if (domain === "shipping") expect(body.state).toBe("scaffold-only");
      const runnerMod = (await import(body.conformanceRunner.importPath)) as Record<string, unknown>;
      expect(
        typeof runnerMod[body.conformanceRunner.exportName],
        `${body.conformanceRunner.importPath}#${body.conformanceRunner.exportName}`,
      ).toBe("function");
    }

    // 3. Re-scaffolding over existing directory refuses without --force (exit 1) and succeeds with --force (exit 0)
    const conflict = await runCli(
      ["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--json"],
      { cwd: appDir },
    );
    expect(conflict.exitCode).toBe(1);
    expect((JSON.parse(conflict.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_DEST_EXISTS",
    );
    const forced = await runCli(
      ["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--force", "--json"],
      { cwd: appDir },
    );
    expect(forced.exitCode).toBe(0);

    // 4. Symlinked destination and symlinked provenance target are refused (exit 74) without writing outside
    const outsideDir = join(appDir, "outside-scaffold");
    await fs.mkdir(outsideDir, { recursive: true });
    const symlinkDest = join(appDir, "linked-scaffold");
    await fs.symlink(outsideDir, symlinkDest, "dir");
    const symlinkRes = await runCli(
      ["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--dest", symlinkDest, "--json"],
      { cwd: appDir },
    );
    expect(symlinkRes.exitCode).toBe(74);
    expect(await fs.readdir(outsideDir)).toEqual([]);

    const outsideProv = join(appDir, "outside-prov.json");
    const provContainer = join(appDir, "prov-symlink-test");
    await fs.mkdir(provContainer, { recursive: true });
    await fs.symlink(outsideProv, join(provContainer, ".openlup-provenance.json"));
    const provSymlinkRes = await runCli(
      [
        "recipe",
        "scaffold",
        "--domain",
        "payments",
        "--provider",
        "prov-test",
        "--dest",
        join(provContainer, "payments/prov-test"),
        "--json",
      ],
      { cwd: appDir },
    );
    expect(provSymlinkRes.exitCode).toBe(74);

    // 5. Invalid domain, invalid provider slug, empty --dest, and cross-subcommand --provider flags exit 64
    expect((await runCli(["recipe", "scaffold", "--domain", "unknown", "--provider", "acme-pay", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "scaffold", "--domain", "payments", "--provider", "Bad_Slug!", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--dest", "", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--catalog", CATALOG_DIR, "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "list", "--provider", "acme-pay", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "show", "payments/adyen", "--provider", "acme-pay", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "add", "payments/adyen", "--provider", "acme-pay", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "verify", join(appDir, "owned/adapters/payments/acme-pay"), "--provider", "acme-pay", "--json"])).exitCode).toBe(64);
  }, 30_000);

  it("supports unified Tier 2 + Tier 3 discovery (--include-platform, --capability, show Tier 2) and enriched NOT_FOUND hints", async () => {
    const merged = await runCli(["recipe", "list", "--catalog", CATALOG_DIR, "--include-platform", "--json"]);
    expect(merged.exitCode).toBe(0);
    const mergedBody = JSON.parse(merged.stdout) as {
      includePlatform: boolean;
      totalCount: number;
      recipes: readonly { id: string; tier: number; installMethod: string; capabilityTags?: readonly string[] }[];
    };
    expect(mergedBody.includePlatform).toBe(true);
    expect(mergedBody.totalCount).toBeGreaterThan(2);
    expect(mergedBody.recipes.some((r) => r.tier === 2 && r.installMethod === "platform-subpath")).toBe(true);
    expect(mergedBody.recipes.some((r) => r.tier === 3 && r.installMethod === "recipe-add")).toBe(true);

    const byCap = await runCli([
      "recipe",
      "list",
      "--catalog",
      CATALOG_DIR,
      "--include-platform",
      "--capability",
      "recurring-unattended",
      "--json",
    ]);
    expect(byCap.exitCode).toBe(0);
    const capBody = JSON.parse(byCap.stdout) as { recipes: readonly { id: string; tier: number }[] };
    expect(capBody.recipes.some((r) => r.tier === 3 && r.id === "payments/fixture-pay")).toBe(true);

    const byTier2Cap = await runCli([
      "recipe",
      "list",
      "--catalog",
      CATALOG_DIR,
      "--include-platform",
      "--capability",
      "tier-2-builtin",
      "--json",
    ]);
    expect(byTier2Cap.exitCode).toBe(0);
    const tier2CapBody = JSON.parse(byTier2Cap.stdout) as {
      recipes: readonly { id: string; tier: number }[];
    };
    const tier2Payment = tier2CapBody.recipes.find(
      (r) => r.tier === 2 && r.id.startsWith("payments/"),
    );
    expect(tier2Payment).toBeDefined();
    const tier2PaymentId = tier2Payment!.id;

    const showTier2 = await runCli([
      "recipe",
      "show",
      tier2PaymentId,
      "--catalog",
      CATALOG_DIR,
      "--include-platform",
      "--json",
    ]);
    expect(showTier2.exitCode).toBe(0);
    const showBody = JSON.parse(showTier2.stdout) as {
      tier: number;
      installMethod: string;
      importPath: string;
      installCommand: string;
    };
    expect(showBody.tier).toBe(2);
    expect(showBody.installMethod).toBe("platform-subpath");
    expect(showBody.importPath).toBe(`@openlup/platform/${tier2PaymentId}`);
    expect(showBody.installCommand).toContain(`@openlup/platform/${tier2PaymentId}`);

    const notFound = await runCli(["recipe", "show", "payments/nonexistent-pay", "--catalog", CATALOG_DIR, "--json"]);
    expect(notFound.exitCode).toBe(1);
    const nfBody = JSON.parse(notFound.stdout) as {
      tier2Alternatives: readonly { id: string; tier: number }[];
      suggestedScaffoldCommand: string | null;
      findings: readonly { code: string }[];
    };
    expect(nfBody.findings[0]?.code).toBe("OPENLUP_E_RECIPE_NOT_FOUND");
    expect(nfBody.tier2Alternatives.some((a) => a.id === tier2PaymentId && a.tier === 2)).toBe(true);
    expect(nfBody.suggestedScaffoldCommand).toContain("recipe scaffold --domain payments --provider nonexistent-pay");
  });

  it("installs and scaffolds recipes that Node loads from source without a bundler", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-native-load-");
    await fs.writeFile(join(appDir, "package.json"), '{"type":"module"}\n', "utf8");
    // The fixture recipe and the scaffold import @openlup/* packages, so expose this workspace's install.
    await fs.symlink(join(REPO_ROOT, "node_modules"), join(appDir, "node_modules"));
    const added = await runCli(["recipe", "add", "payments/fixture-pay", "--catalog", CATALOG_DIR, "--json"], { cwd: appDir });
    expect(added.exitCode).toBe(0);
    const scaffolded = await runCli(["recipe", "scaffold", "--domain", "payments", "--provider", "acme-pay", "--json"], { cwd: appDir });
    expect(scaffolded.exitCode).toBe(0);
    const { dest } = JSON.parse(scaffolded.stdout) as { dest: string };
    for (const recipe of ["owned/adapters/payments/fixture-pay", dest]) {
      const loaded = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval",
        `await import(${JSON.stringify(pathToFileURL(join(appDir, recipe, "server/index.ts")).href)})`], { cwd: appDir, encoding: "utf8" });
      expect(loaded.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
      expect(loaded.status).toBe(0);
    }
  });

  it("reports a recipe that passes its suites but needs a bundler to load", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-native-load-");
    const dest = join(appDir, "owned/adapters/shipping/fixture-ship");
    await runCli(["recipe", "add", "shipping/fixture-ship", "--catalog", CATALOG_DIR], { cwd: appDir });
    const nativeLoad = async (cwd = appDir, ...flags: string[]) => {
      const verified = await runCli(["recipe", "verify", dest, "--json", ...flags], { cwd });
      expect(verified.exitCode).toBe(0);
      return (JSON.parse(verified.stdout) as { stages: { nativeLoad: { state: string; output?: string } } }).stages.nativeLoad;
    };
    expect(await nativeLoad()).toMatchObject({ state: "failed", output: expect.stringContaining("@openlup/platform") });
    await fs.symlink(join(REPO_ROOT, "node_modules"), join(appDir, "node_modules"));
    expect(await nativeLoad()).toMatchObject({ state: "loads" });
    // The check starts where the command runs, even when the dependencies are hoisted above it.
    const nested = join(appDir, "apps/store");
    await fs.mkdir(nested, { recursive: true });
    const adapter = join(dest, "server/adapter.ts");
    const source = await fs.readFile(adapter, "utf8");
    await fs.writeFile(adapter, `${source}\nif (!process.cwd().endsWith("store")) throw new Error("started elsewhere");\n`, "utf8");
    const skip = ["--skip-tests", "--skip-typecheck"];
    expect(await nativeLoad(appDir, ...skip)).toMatchObject({ state: "failed", output: expect.stringContaining("started elsewhere") });
    expect(await nativeLoad(nested, ...skip)).toMatchObject({ state: "loads" });
    await fs.writeFile(adapter, source, "utf8");
    const index = join(dest, "server/index.ts");
    await fs.writeFile(index, (await fs.readFile(index, "utf8")).replace("./adapter.ts", "./adapter.js"), "utf8");
    expect(await nativeLoad()).toMatchObject({ state: "failed", output: expect.stringContaining("adapter.js"), fix: expect.stringContaining("`.ts` name on disk") });
    const human = await runCli(["recipe", "verify", dest]);
    expect(human.stdout).toContain("Native Node load: WARN");
    expect(human.stdout).toMatch(/Cannot find module .*adapter\.js[\s\S]*`\.ts` name on disk/u);
    // Verification loads the entry that the manifest names, not the default one, which is still broken here.
    const manifestPath = join(dest, "recipe.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { files: Record<string, unknown> };
    manifest.files.serverEntry = "server/client-contract.ts";
    await fs.writeFile(manifestPath, JSON.stringify(manifest), "utf8");
    expect(await nativeLoad(appDir, ...skip)).toMatchObject({ state: "loads", serverEntry: "server/client-contract.ts" });
  });

  it("passes on what Node printed for a server entry that does not load, and trusts neither its exit code nor the caller's loader", async () => {
    const applicationRoot = await makeTempDir("openlup-recipe-native-load-");
    const recipeDir = join(applicationRoot, "owned/adapters/shipping/acme");
    await fs.mkdir(join(recipeDir, "server"), { recursive: true });
    const load = async (source: string, { serverEntry, ...options }: { serverEntry?: string; timeoutMs?: number } = {}) => {
      await fs.writeFile(join(recipeDir, "server/index.ts"), source, "utf8");
      return runRecipeNativeLoad(recipeDir, { files: { serverEntry } }, { applicationRoot, ...options });
    };
    expect(await load("export const ready = true; setInterval(() => {}, 1000);\n")).toMatchObject({ state: "loads" });
    // The manifest names the entry, so a broken default entry does not matter.
    await fs.writeFile(join(recipeDir, "server/declared.ts"), "export {};\n", "utf8");
    expect(await load('import "./missing.js";\n', { serverEntry: "server/declared.ts" })).toMatchObject({ state: "loads", serverEntry: "server/declared.ts" });
    for (const [source, output] of [
      ['import "./missing.js";', "missing.js"],
      ['throw new Error("\\nMissing file: folder  name");', "Error: \nMissing file: folder  name"],
      ['console.warn("starting adapter"); throw "initialization failure";', "initialization failure"],
      ["await new Promise(() => {});", "unsettled top-level await"],
    ]) {
      expect(await load(`${source}\n`)).toMatchObject({ state: "failed", output: expect.stringContaining(output!) });
    }
    const long = await load('process.stderr.write("\\n\\n  start" + "x".repeat(20_000) + "tail"); process.exit(1);\n');
    // The cap counts the four leading bytes that trimming removes.
    expect(long).toMatchObject({ state: "failed", output: `start${"x".repeat(16_384 - 4 - 5)}\n... [truncated]` });
    expect(await load('process.stderr.write("\\n  short text  \\n"); process.exit(1);\n')).toMatchObject({ state: "failed", output: "short text" });
    for (const code of [0, 13]) {
      expect(await load(`process.exit(${code});\n`)).toMatchObject({
        state: "failed", output: "", reason: `Node stopped with exit code ${code} before the import finished.`,
      });
    }
    expect(await load("setInterval(() => {}, 1000); await new Promise(() => {});\n", { timeoutMs: 1500 })).toMatchObject({
      state: "failed", reason: "Loading did not finish within 1.5 seconds.",
    });
    const hook = join(applicationRoot, "hook.mjs");
    await fs.writeFile(hook, `import { registerHooks } from "node:module";
registerHooks({ resolve: (specifier, context, next) => next(specifier.replace(/adapter\\.js$/u, "adapter.ts"), context) });\n`, "utf8");
    await fs.writeFile(join(recipeDir, "server/adapter.ts"), "export {};\n", "utf8");
    vi.stubEnv("NODE_OPTIONS", `--import=${pathToFileURL(hook).href}`);
    try {
      expect(await load('import "./adapter.js";\n')).toMatchObject({ state: "failed", output: expect.stringContaining("adapter.js") });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses add --verify before writing when Vitest is missing", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-no-vitest-");
    await fs.writeFile(join(appDir, "package.json"), '{"type":"module"}\n', "utf8");
    await fs.mkdir(join(appDir, "node_modules/@openlup"), { recursive: true });
    await fs.symlink(join(REPO_ROOT, "node_modules/@openlup/platform"), join(appDir, "node_modules/@openlup/platform"));
    const refused = await runCli(["recipe", "add", "payments/fixture-pay", "--catalog", CATALOG_DIR, "--verify", "--json"], { cwd: appDir });
    expect(refused.exitCode).toBe(74);
    expect(refused.stdout + refused.stderr).toContain("OPENLUP_E_RECIPE_VITEST_MISSING");
    expect(refused.stdout + refused.stderr).toContain("npm install --save-dev vitest");
    await expect(fs.access(join(appDir, "owned"))).rejects.toThrow();

    // The destination decides, even when the calling directory has Vitest.
    const dest = join(appDir, "owned/adapters/payments/fixture-pay");
    const elsewhere = await runCli(["recipe", "add", "payments/fixture-pay", "--catalog", CATALOG_DIR, "--dest", dest, "--verify", "--json"], { cwd: REPO_ROOT });
    expect(elsewhere.exitCode).toBe(74);
    expect(elsewhere.stdout + elsewhere.stderr).toContain("OPENLUP_E_RECIPE_VITEST_MISSING");
    await expect(fs.access(join(appDir, "owned"))).rejects.toThrow();
  });

  it("enforces single-source Manifest v1.1 validation, isolated tsc typecheck, --skip-typecheck, and vitest stderrSnippet", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-v11-");
    const dest = join(appDir, "owned/adapters/shipping/fixture-ship");
    const installed = await runCli(["recipe", "add", "shipping/fixture-ship", "--catalog", CATALOG_DIR, "--json"], { cwd: appDir });
    expect(installed.exitCode).toBe(0);

    // Confirm ../../schema/ copy hack is retired
    await expect(fs.access(join(appDir, "owned/adapters/schema"))).rejects.toThrow();

    const manifestPath = join(dest, "recipe.json");
    const originalManifestRaw = await fs.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(originalManifestRaw) as Record<string, unknown>;

    // x-* forward-tolerant extension key is allowed
    await fs.writeFile(manifestPath, `${JSON.stringify({ ...parsed, "x-custom-note": "ok" }, null, 2)}\n`, "utf8");
    const extOk = await runCli(["recipe", "verify", dest, "--skip-tests", "--json"]);
    expect(extOk.exitCode).toBe(0);

    // Unknown core key is rejected by RECIPE_SCHEMA_V1
    await fs.writeFile(manifestPath, `${JSON.stringify({ ...parsed, unknownCoreKey: true }, null, 2)}\n`, "utf8");
    const unknownBad = await runCli(["recipe", "verify", dest, "--skip-tests", "--json"]);
    expect(unknownBad.exitCode).toBe(1);
    expect((JSON.parse(unknownBad.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_MANIFEST_INVALID",
    );

    // Restore clean manifest, then plant a TypeScript type error -> caught by isolated tsc, bypassed by --skip-typecheck
    await fs.writeFile(manifestPath, originalManifestRaw, "utf8");
    const adapterPath = join(dest, "server/adapter.ts");
    const originalAdapter = await fs.readFile(adapterPath, "utf8");
    await fs.writeFile(adapterPath, `${originalAdapter}\nexport const brokenType: number = "not-a-number";\n`, "utf8");

    const tscFail = await runCli(["recipe", "verify", dest, "--skip-tests", "--json"]);
    expect(tscFail.exitCode).toBe(1);
    const tscFailBody = JSON.parse(tscFail.stdout) as {
      stages: { typecheck: { state: string; passed: boolean; diagnostics: readonly string[] } };
      findings: readonly { code: string }[];
    };
    expect(tscFailBody.stages.typecheck.state).toBe("failed");
    expect(tscFailBody.stages.typecheck.passed).toBe(false);
    expect(tscFailBody.stages.typecheck.diagnostics.length).toBeGreaterThan(0);
    expect(tscFailBody.findings.some((f) => f.code === "OPENLUP_E_RECIPE_TYPECHECK_FAILED")).toBe(true);

    const tscSkipped = await runCli(["recipe", "verify", dest, "--skip-tests", "--skip-typecheck", "--json"]);
    expect(tscSkipped.exitCode).toBe(0);
    expect((JSON.parse(tscSkipped.stdout) as { stages: { typecheck: { state: string } } }).stages.typecheck.state).toBe(
      "skipped",
    );
    await fs.writeFile(adapterPath, originalAdapter, "utf8");

    // Vitest stderrSnippet capture on runtime failure writing to stderr
    const mountProofPath = join(dest, "tests/mount-proof.test.ts");
    const originalMount = await fs.readFile(mountProofPath, "utf8");
    await fs.writeFile(
      mountProofPath,
      `import { describe, it, expect } from "vitest";\ndescribe("stderr", () => { it("fails with stderr", () => { process.stderr.write("VITEST_STDERR_CANARY\\n"); expect(1).toBe(2); }); });\n`,
      "utf8",
    );
    const stderrCheck = await runCli(["recipe", "verify", dest, "--skip-typecheck", "--json"]);
    expect(stderrCheck.exitCode).toBe(1);
    const stderrBody = JSON.parse(stderrCheck.stdout) as {
      stages: { stages1to3Tests: { passed: boolean; stderrSnippet?: string } };
    };
    expect(stderrBody.stages.stages1to3Tests.passed).toBe(false);
    expect(stderrBody.stages.stages1to3Tests.stderrSnippet).toContain("VITEST_STDERR_CANARY");
    await fs.writeFile(mountProofPath, originalMount, "utf8");
  }, 30_000);

  it("plans merged Store Wiring Plans and enforces all conflict rules in `openlup recipe plan`", async () => {
    // 1. Happy path multi-domain plan with browser CSP (payments/fixture-pay + shipping/fixture-ship)
    const okPlan = await runCli([
      "recipe",
      "plan",
      "payments/fixture-pay",
      "shipping/fixture-ship",
      "--catalog",
      CATALOG_DIR,
      "--env",
      "test",
      "--json",
    ]);
    expect(okPlan.exitCode).toBe(0);
    const okBody = JSON.parse(okPlan.stdout) as {
      command: string;
      state: string;
      env: string;
      envVars: {
        adapter: readonly { envSuggestion: string; target: string }[];
        webhook: readonly { envSuggestion: string; target: string }[];
        browser: readonly { envSuggestion: string; target: string; secret: boolean }[];
      };
      egressOrigins: readonly string[];
      csp: Record<string, readonly string[]>;
      webhookRoutes: readonly { suggestedPath: string; recipeId: string }[];
      starterSeams: readonly { starterSeam: string; recipeId: string }[];
      conflicts: readonly unknown[];
    };
    expect(okBody.command).toBe("recipe plan");
    expect(okBody.state).toBe("complete");
    expect(okBody.env).toBe("test");
    expect(okBody.conflicts).toEqual([]);
    expect(okBody.envVars.adapter.length).toBeGreaterThan(0);
    expect(okBody.envVars.browser.every((v) => v.secret === false)).toBe(true);
    expect(okBody.egressOrigins.length).toBeGreaterThan(0);
    expect(Object.keys(okBody.csp).length).toBeGreaterThan(0);
    expect(okBody.webhookRoutes.some((r) => r.recipeId === "payments/fixture-pay")).toBe(true);
    expect(okBody.starterSeams.length).toBe(2);

    // Build a temp catalog with a second payment recipe + two singleton-domain (tax) recipes
    const tempDir = await makeTempDir("openlup-recipe-plan-conflicts-");
    await fs.cp(join(CATALOG_DIR, "payments/fixture-pay"), join(tempDir, "payments/fixture-pay"), { recursive: true });
    await fs.cp(join(CATALOG_DIR, "payments/fixture-pay"), join(tempDir, "payments/fixture-pay-two"), { recursive: true });
    await fs.cp(join(CATALOG_DIR, "shipping/fixture-ship"), join(tempDir, "tax/fixture-tax-a"), { recursive: true });
    await fs.cp(join(CATALOG_DIR, "shipping/fixture-ship"), join(tempDir, "tax/fixture-tax-b"), { recursive: true });

    const payTwoManifestPath = join(tempDir, "payments/fixture-pay-two/recipe.json");
    const payTwoManifest = JSON.parse(await fs.readFile(payTwoManifestPath, "utf8")) as Record<string, unknown> & {
      id: string;
      providerKind: string;
      openlupPlatformRange: string;
      wiring: { webhookRoute?: { method: string; suggestedPath: string; ackStatus: number } };
      credentials: Array<{ envSuggestion: string }>;
    };
    payTwoManifest.id = "payments/fixture-pay-two";
    payTwoManifest.providerKind = "fixture_pay_two";
    payTwoManifest.wiring.webhookRoute = {
      method: "POST",
      suggestedPath: "/api/bff/payment/webhooks/fixture-pay-two",
      ackStatus: 200,
    };
    payTwoManifest.credentials = payTwoManifest.credentials.map((c) => ({
      ...c,
      envSuggestion: `${c.envSuggestion}_TWO`,
    }));
    await fs.writeFile(payTwoManifestPath, `${JSON.stringify(payTwoManifest, null, 2)}\n`, "utf8");

    const taxAManifestPath = join(tempDir, "tax/fixture-tax-a/recipe.json");
    const taxAManifest = JSON.parse(await fs.readFile(taxAManifestPath, "utf8")) as Record<string, unknown> & {
      id: string;
      domain: string;
      providerKind: string;
      credentials: Array<{ envSuggestion: string }>;
    };
    taxAManifest.id = "tax/fixture-tax-a";
    taxAManifest.domain = "tax";
    taxAManifest.providerKind = "fixture_tax_a";
    taxAManifest.credentials = taxAManifest.credentials.map((c) => ({ ...c, envSuggestion: "FIXTURE_TAX_A_KEY" }));
    await fs.writeFile(taxAManifestPath, `${JSON.stringify(taxAManifest, null, 2)}\n`, "utf8");

    const taxBManifestPath = join(tempDir, "tax/fixture-tax-b/recipe.json");
    const taxBManifest = JSON.parse(await fs.readFile(taxBManifestPath, "utf8")) as Record<string, unknown> & {
      id: string;
      domain: string;
      providerKind: string;
      credentials: Array<{ envSuggestion: string }>;
    };
    taxBManifest.id = "tax/fixture-tax-b";
    taxBManifest.domain = "tax";
    taxBManifest.providerKind = "fixture_tax_b";
    taxBManifest.credentials = taxBManifest.credentials.map((c) => ({ ...c, envSuggestion: "FIXTURE_TAX_B_KEY" }));
    await fs.writeFile(taxBManifestPath, `${JSON.stringify(taxBManifest, null, 2)}\n`, "utf8");

    const baseIndex = JSON.parse(await fs.readFile(join(CATALOG_DIR, "index.json"), "utf8")) as {
      schemaVersion: number;
      platformVersion: string;
      recipes: Array<Record<string, unknown>>;
    };
    const payEntry = baseIndex.recipes.find((r) => r.id === "payments/fixture-pay")!;
    const shipEntry = baseIndex.recipes.find((r) => r.id === "shipping/fixture-ship")!;
    await fs.writeFile(
      join(tempDir, "index.json"),
      `${JSON.stringify(
        {
          ...baseIndex,
          recipes: [
            payEntry,
            {
              ...payEntry,
              id: "payments/fixture-pay-two",
              providerKind: "fixture_pay_two",
              manifestPath: "payments/fixture-pay-two/recipe.json",
            },
            {
              ...shipEntry,
              id: "tax/fixture-tax-a",
              domain: "tax",
              providerKind: "fixture_tax_a",
              manifestPath: "tax/fixture-tax-a/recipe.json",
            },
            {
              ...shipEntry,
              id: "tax/fixture-tax-b",
              domain: "tax",
              providerKind: "fixture_tax_b",
              manifestPath: "tax/fixture-tax-b/recipe.json",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    // 2. Multi-provider allowed for payments
    const multiPay = await runCli([
      "recipe",
      "plan",
      "payments/fixture-pay",
      "payments/fixture-pay-two",
      "--catalog",
      tempDir,
      "--json",
    ]);
    expect(multiPay.exitCode).toBe(0);

    // 3. Duplicate singleton domain conflict (tax)
    const dupDomain = await runCli([
      "recipe",
      "plan",
      "tax/fixture-tax-a",
      "tax/fixture-tax-b",
      "--catalog",
      tempDir,
      "--json",
    ]);
    expect(dupDomain.exitCode).toBe(1);
    const dupDomainBody = JSON.parse(dupDomain.stdout) as {
      state: string;
      conflicts: readonly { code: string }[];
    };
    expect(dupDomainBody.state).toBe("conflict");
    expect(dupDomainBody.conflicts.some((c) => c.code === "OPENLUP_E_RECIPE_PLAN_DOMAIN_CONFLICT")).toBe(true);

    // 4. Duplicate envSuggestion + colliding webhookRoute.suggestedPath + incompatible openlupPlatformRange
    payTwoManifest.openlupPlatformRange = "^9.0.0";
    payTwoManifest.wiring.webhookRoute = {
      method: "POST",
      suggestedPath: "/api/bff/payment/webhooks/fixture-pay",
      ackStatus: 200,
    };
    if (payTwoManifest.credentials[0]) {
      payTwoManifest.credentials[0].envSuggestion = "FIXTURE_PAY_API_KEY";
    }
    await fs.writeFile(payTwoManifestPath, `${JSON.stringify(payTwoManifest, null, 2)}\n`, "utf8");

    const webhookAndRangeConflict = await runCli([
      "recipe",
      "plan",
      "payments/fixture-pay",
      "payments/fixture-pay-two",
      "--catalog",
      tempDir,
      "--json",
    ]);
    expect(webhookAndRangeConflict.exitCode).toBe(1);
    const conflictCodes = (
      JSON.parse(webhookAndRangeConflict.stdout) as { conflicts: readonly { code: string }[] }
    ).conflicts.map((c) => c.code);
    expect(conflictCodes).toContain("OPENLUP_E_RECIPE_PLAN_ENV_CONFLICT");
    expect(conflictCodes).toContain("OPENLUP_E_RECIPE_PLAN_WEBHOOK_CONFLICT");
    expect(conflictCodes).toContain("OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT");

    // 6. Bad args (64) and missing catalog (74)
    expect((await runCli(["recipe", "plan", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "plan", "payments/fixture-pay", "--env", "staging", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "plan", "payments/fixture-pay", "payments/fixture-pay", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "plan", "payments/fixture-pay", "--catalog", join(tempDir, "missing"), "--json"])).exitCode).toBe(
      74,
    );
  });

  it("supports remote --registry over local ephemeral HTTPS server with SHA-256 verification, redirect refusal, and compatibility-matrix gating", async () => {
    const tlsDir = await makeTempDir("openlup-recipe-https-");
    const keyPath = join(tlsDir, "key.pem");
    const certPath = join(tlsDir, "cert.pem");
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ]);
    const [key, cert] = await Promise.all([fs.readFile(keyPath), fs.readFile(certPath)]);

    // Build an in-memory copy of shipping/fixture-ship + index.json with sha256:-prefixed digests
    const shipDir = join(CATALOG_DIR, "shipping/fixture-ship");
    const shipManifestRaw = await fs.readFile(join(shipDir, "recipe.json"), "utf8");
    const shipManifest = JSON.parse(shipManifestRaw) as { files: { allFiles: readonly string[] } };
    const fileMap = new Map<string, Buffer>();
    const digests: Record<string, string> = {};
    for (const rel of shipManifest.files.allFiles) {
      const bytes = await fs.readFile(join(shipDir, ...rel.split("/")));
      fileMap.set(`shipping/fixture-ship/${rel}`, bytes);
      const hex = createHash("sha256").update(bytes).digest("hex");
      // Mix "sha256:<hex>" and bare "<hex>" to prove both formats are accepted
      digests[rel] = rel === "recipe.json" ? `sha256:${hex}` : hex;
    }

    const indexJson = JSON.stringify({
      schemaVersion: 1,
      platformVersion: "1.7.0",
      recipes: [
        {
          id: "shipping/fixture-ship",
          domain: "shipping",
          providerKind: "fixture_ship",
          displayName: "Fixture Ship (Synthetic Test Recipe)",
          summary: "Minimal synthetic shipping rate recipe fixture.",
          status: "exemplar",
          regions: ["US", "EU"],
          capabilityTags: ["live-rates", "courier"],
          openlupPlatformRange: "^1.6.0",
          testedAgainstPlatformVersion: "1.7.0",
          manifestPath: "shipping/fixture-ship/recipe.json",
          fileDigests: digests,
        },
      ],
    });

    const platformPkg = JSON.parse(
      await fs.readFile(join(REPO_ROOT, "packages/platform/package.json"), "utf8"),
    ) as { version: string };
    const installedVer = platformPkg.version;
    const verifiedSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

    let mode: "ok" | "redirect" | "tamper" | "unverified" = "ok";
    const server = https.createServer({ key, cert }, (req, res) => {
      const urlPath = (req.url ?? "/").replace(/^\/+/u, "");
      if (mode === "redirect") {
        res.writeHead(302, { location: "https://evil.example.com/index.json" });
        res.end();
        return;
      }
      // Strip optional verifiedSha prefix when testing --ref <verifiedSha>
      const normalizedPath = urlPath.startsWith(`${verifiedSha}/`)
        ? urlPath.slice(verifiedSha.length + 1)
        : urlPath;

      if (normalizedPath === "index.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(indexJson);
        return;
      }
      if (normalizedPath === "compatibility-matrix.json") {
        if (mode === "unverified" && !urlPath.startsWith(`${verifiedSha}/`)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              recipes: {
                "shipping/fixture-ship": {
                  status: `unverified-for-${installedVer}`,
                  verifiedCommitSha: verifiedSha,
                },
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }
      const bytes = fileMap.get(normalizedPath);
      if (bytes) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        if (mode === "tamper" && normalizedPath === "shipping/fixture-ship/server/index.ts") {
          res.end(Buffer.concat([bytes, Buffer.from("\n// tampered\n")]));
        } else {
          res.end(bytes);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `https://127.0.0.1:${port}`;

    // Real HTTPS fetchImpl talking to our ephemeral self-signed https.createServer
    const localHttpsFetch: typeof fetch = (input, init) =>
      new Promise((resolveResp, rejectResp) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const req = https.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: `${url.pathname}${url.search}`,
            method: init?.method ?? "GET",
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              const status = res.statusCode ?? 500;
              if (status >= 300 && status < 400 && init?.redirect === "error") {
                rejectResp(new TypeError("fetch failed: redirect mode is error"));
                return;
              }
              const body = Buffer.concat(chunks);
              resolveResp(
                new Response(body, {
                  status,
                  headers: { "content-type": String(res.headers["content-type"] ?? "application/octet-stream") },
                }),
              );
            });
          },
        );
        req.on("error", rejectResp);
        req.end();
      });

    async function invokeInProcess(args: readonly string[], cwd: string, fetchImpl: typeof fetch = localHttpsFetch) {
      let emitted: Record<string, unknown> | null = null;
      await runRecipeCommand([...args], {
        cwd,
        fetchImpl,
        setJson: () => undefined,
        renderFinding: (f: { code: string; observed: string }) => `${f.code}: ${f.observed}`,
        emit: (value: Record<string, unknown>) => {
          emitted = value;
        },
        refuse: (exitCode: number, code: string, observed: string) => {
          emitted = { exitCode, state: exitCode === 64 ? "refused" : "failed", findings: [{ code, observed }] };
        },
      });
      return emitted as Record<string, unknown>;
    }

    try {
      const appDir = await makeTempDir("openlup-recipe-remote-app-");

      // 1. Non-HTTPS registry URL refused (exit 64)
      const httpRefused = await invokeInProcess(["list", "--registry", "http://127.0.0.1:8080", "--json"], appDir);
      expect(httpRefused.exitCode).toBe(64);

      // 2. Redirect refused (exit 74)
      mode = "redirect";
      const redirRefused = await invokeInProcess(["list", "--registry", baseUrl, "--json"], appDir);
      expect(redirRefused.exitCode).toBe(74);
      expect((redirRefused.findings as readonly { code: string }[])[0]?.code).toBe("OPENLUP_E_RECIPE_REGISTRY_REDIRECT");

      // 3. Tampered file SHA-256 mismatch refused (exit 1) with ZERO bytes written to disk
      mode = "tamper";
      const tamperDest = join(appDir, "owned/adapters/shipping/fixture-ship");
      const tamperRes = await invokeInProcess(
        ["add", "shipping/fixture-ship", "--registry", baseUrl, "--dest", tamperDest, "--json"],
        appDir,
      );
      expect(tamperRes.exitCode).toBe(1);
      expect((tamperRes.findings as readonly { code: string }[])[0]?.code).toBe("OPENLUP_E_RECIPE_DIGEST_MISMATCH");
      await expect(fs.access(tamperDest)).rejects.toThrow();

      // 4. compatibility-matrix.json unverified-for-<installedVersion> refused without --allow-unverified, reports verifiedCommitSha
      mode = "unverified";
      const unverifiedRes = await invokeInProcess(
        ["add", "shipping/fixture-ship", "--registry", baseUrl, "--dest", tamperDest, "--json"],
        appDir,
      );
      expect(unverifiedRes.exitCode).toBe(1);
      expect(unverifiedRes.verifiedCommitSha).toBe(verifiedSha);
      expect((unverifiedRes.findings as readonly { code: string }[])[0]?.code).toBe(
        "OPENLUP_E_RECIPE_UNVERIFIED_FOR_VERSION",
      );
      await expect(fs.access(tamperDest)).rejects.toThrow();

      // 4b. Pinning --ref <verifiedCommitSha> succeeds cleanly!
      const pinnedRes = await invokeInProcess(
        ["add", "shipping/fixture-ship", "--registry", baseUrl, "--ref", verifiedSha, "--dest", tamperDest, "--json"],
        appDir,
      );
      expect(pinnedRes.exitCode).toBe(0);
      expect(pinnedRes.sourceKind).toBe("remote");

      // 4c. --allow-unverified also succeeds on unverified ref
      const allowUnvDest = join(appDir, "owned/adapters-allow/shipping/fixture-ship");
      const allowUnvRes = await invokeInProcess(
        ["add", "shipping/fixture-ship", "--registry", baseUrl, "--allow-unverified", "--dest", allowUnvDest, "--json"],
        appDir,
      );
      expect(allowUnvRes.exitCode).toBe(0);

      // 5. Happy path remote list + show + official URL resolution check
      mode = "ok";
      const remoteList = await invokeInProcess(["list", "--registry", baseUrl, "--json"], appDir);
      expect(remoteList.exitCode).toBe(0);
      expect(remoteList.filteredCount).toBe(1);

      const seenUrls: string[] = [];
      const officialSpyFetch: typeof fetch = async (input, init) => {
        seenUrls.push(String(input));
        expect(init?.redirect).toBe("error");
        return new Response(indexJson, { status: 200, headers: { "content-type": "application/json" } });
      };
      const officialDefault = await invokeInProcess(["list", "--registry", "official", "--json"], appDir, officialSpyFetch);
      expect(officialDefault.exitCode).toBe(0);
      expect(seenUrls[0]).toBe("https://raw.githubusercontent.com/openlup/recipes/main/index.json");

      const officialRef = await invokeInProcess(
        ["list", "--registry", "official", "--ref", "v1.0.0", "--json"],
        appDir,
        officialSpyFetch,
      );
      expect(officialRef.exitCode).toBe(0);
      expect(seenUrls[1]).toBe("https://raw.githubusercontent.com/openlup/recipes/v1.0.0/index.json");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 30_000);

  it("audits installed recipes with `openlup recipe doctor` (wiring, CSP, tree integrity, --strict-stage4, adjacent provenance)", async () => {
    const appDir = await makeTempDir("openlup-recipe-doctor-");

    // 1. Missing adapters directory exits 74; bad flags exit 64.
    const missingWs = await runCli(["recipe", "doctor", "--json"], { cwd: appDir });
    expect(missingWs.exitCode).toBe(74);
    expect((JSON.parse(missingWs.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_WORKSPACE_MISSING",
    );

    const badFlag = await runCli(["recipe", "doctor", "--domain", "payments", "--json"], { cwd: appDir });
    expect(badFlag.exitCode).toBe(64);
    expect((JSON.parse(badFlag.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_CLI_INPUT",
    );

    // 2. Install canonical payments/fixture-pay (adapter-component) + adjacent custom-dest shipping/fixture-ship.
    const addPay = await runCli(["recipe", "add", "payments/fixture-pay", "--catalog", CATALOG_DIR, "--json"], {
      cwd: appDir,
    });
    expect(addPay.exitCode).toBe(0);

    const addCustomShip = await runCli(
      ["recipe", "add", "shipping/fixture-ship", "--catalog", CATALOG_DIR, "--dest", "owned/custom-ship", "--json"],
      { cwd: appDir },
    );
    expect(addCustomShip.exitCode).toBe(0);

    // 3. Commented-out import must NOT fool sourceLexer wiring check!
    await fs.writeFile(
      join(appDir, "owned/payment-rail.ts"),
      `// import { createFixturePayAdapter } from "./adapters/payments/fixture-pay/server/index.js";\n/* recipeCspToPaymentElementCsp */\nexport const stub = true;\n`,
      "utf8",
    );

    const unwired = await runCli(["recipe", "doctor", "--json"], { cwd: appDir });
    expect(unwired.exitCode).toBe(1);
    const unwiredBody = JSON.parse(unwired.stdout) as {
      formatVersion: number;
      command: string;
      state: string;
      installedCount: number;
      wiredCount: number;
      recipes: readonly {
        recipeId: string;
        provenanceKind: string;
        wired: boolean;
        cspRequired: boolean;
        cspWired: boolean | null;
        treeIntegrity: string;
        liveQualificationStatus: string;
      }[];
      warnings: readonly { code: string; recipeId: string }[];
      findings: readonly { code: string }[];
    };
    expect(unwiredBody.formatVersion).toBe(1);
    expect(unwiredBody.command).toBe("recipe doctor");
    expect(unwiredBody.state).toBe("unsatisfied");
    expect(unwiredBody.installedCount).toBe(2);
    expect(unwiredBody.wiredCount).toBe(0);

    const payUnwired = unwiredBody.recipes.find((r) => r.recipeId === "payments/fixture-pay");
    const shipUnwired = unwiredBody.recipes.find((r) => r.recipeId === "shipping/fixture-ship");
    expect(payUnwired?.provenanceKind).toBe("canonical");
    expect(payUnwired?.wired).toBe(false);
    expect(payUnwired?.cspRequired).toBe(true);
    expect(payUnwired?.cspWired).toBe(false);
    expect(payUnwired?.treeIntegrity).toBe("pristine");
    expect(shipUnwired?.provenanceKind).toBe("adjacent");
    expect(shipUnwired?.wired).toBe(false);
    expect(shipUnwired?.cspRequired).toBe(false);
    expect(shipUnwired?.cspWired).toBeNull();
    expect(shipUnwired?.treeIntegrity).toBe("pristine");

    const unwiredCodes = unwiredBody.findings.map((f) => f.code);
    expect(unwiredCodes).toContain("OPENLUP_E_RECIPE_UNWIRED");
    expect(unwiredCodes).toContain("OPENLUP_E_RECIPE_CSP_UNWIRED");

    // 4. Wire both recipes in seams, but WITHOUT CSP coverage for payments/fixture-pay.
    await fs.writeFile(
      join(appDir, "owned/payment-rail.ts"),
      `import { createFixturePayAdapter } from "./adapters/payments/fixture-pay/server/index.js";\nexport const rail = createFixturePayAdapter;\n`,
      "utf8",
    );
    await fs.writeFile(
      join(appDir, "owned/quote-shipping.ts"),
      `import { createFixtureShipAdapter } from "./custom-ship/server/index.js";\nexport const ship = createFixtureShipAdapter;\n`,
      "utf8",
    );

    const missingCsp = await runCli(["recipe", "doctor", "--json"], { cwd: appDir });
    expect(missingCsp.exitCode).toBe(1);
    const missingCspBody = JSON.parse(missingCsp.stdout) as {
      wiredCount: number;
      findings: readonly { code: string }[];
      recipes: readonly { recipeId: string; wired: boolean; matchedSeamFiles: readonly string[]; cspWired: boolean | null }[];
    };
    expect(missingCspBody.wiredCount).toBe(2);
    expect(missingCspBody.recipes.find((r) => r.recipeId === "payments/fixture-pay")?.matchedSeamFiles).toEqual([
      "owned/payment-rail.ts",
    ]);
    expect(missingCspBody.recipes.find((r) => r.recipeId === "shipping/fixture-ship")?.matchedSeamFiles).toEqual([
      "owned/quote-shipping.ts",
    ]);
    expect(missingCspBody.findings.map((f) => f.code)).toEqual(["OPENLUP_E_RECIPE_CSP_UNWIRED"]);

    // 5. Add CSP wiring in an owned seam -> healthy-with-warnings at exit 0 (offline-protocol-only warning).
    await fs.writeFile(
      join(appDir, "owned/csp.ts"),
      `import { recipeCspToPaymentElementCsp } from "@openlup/platform/recipe-guardrails";\nexport const mergeCsp = recipeCspToPaymentElementCsp;\n`,
      "utf8",
    );

    const healthyWarn = await runCli(["recipe", "doctor", "--json"], { cwd: appDir });
    expect(healthyWarn.exitCode).toBe(0);
    const healthyWarnBody = JSON.parse(healthyWarn.stdout) as {
      state: string;
      pristineCount: number;
      locallyModifiedCount: number;
      warnings: readonly { code: string; recipeId: string }[];
      recipes: readonly { recipeId: string; cspWired: boolean | null; cspMatchedFiles: readonly string[] }[];
    };
    expect(healthyWarnBody.state).toBe("healthy-with-warnings");
    expect(healthyWarnBody.pristineCount).toBe(2);
    expect(healthyWarnBody.locallyModifiedCount).toBe(0);
    expect(healthyWarnBody.warnings.map((w) => w.code)).toEqual([
      "OPENLUP_W_RECIPE_STAGE4_OFFLINE_ONLY",
      "OPENLUP_W_RECIPE_STAGE4_OFFLINE_ONLY",
    ]);
    expect(healthyWarnBody.recipes.find((r) => r.recipeId === "payments/fixture-pay")?.cspMatchedFiles).toEqual([
      "owned/csp.ts",
    ]);

    // 6. --strict-stage4 refuses offline-protocol-only at exit 1.
    const strictFail = await runCli(["recipe", "doctor", "--strict-stage4", "--json"], { cwd: appDir });
    expect(strictFail.exitCode).toBe(1);
    const strictFailBody = JSON.parse(strictFail.stdout) as { findings: readonly { code: string }[] };
    expect(strictFailBody.findings.every((f) => f.code === "OPENLUP_E_RECIPE_STAGE4_UNQUALIFIED")).toBe(true);
    expect(strictFailBody.findings).toHaveLength(2);

    // 7. Locally modify both recipes to liveQualification.status = "dated-sandbox-receipt" -> locally-modified + live-qualified + strict-stage4 exit 0.
    for (const relManifest of ["owned/adapters/payments/fixture-pay/recipe.json", "owned/custom-ship/recipe.json"]) {
      const absManifest = join(appDir, relManifest);
      const doc = JSON.parse(await fs.readFile(absManifest, "utf8")) as {
        liveQualification: { status: string; checklist: string };
      };
      doc.liveQualification.status = "dated-sandbox-receipt";
      await fs.writeFile(absManifest, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    }

    const strictPass = await runCli(["recipe", "doctor", "--strict-stage4", "--json"], { cwd: appDir });
    expect(strictPass.exitCode).toBe(0);
    const strictPassBody = JSON.parse(strictPass.stdout) as {
      state: string;
      pristineCount: number;
      locallyModifiedCount: number;
      liveQualifiedCount: number;
      warnings: readonly unknown[];
      recipes: readonly { treeIntegrity: string; liveQualificationStatus: string }[];
    };
    expect(strictPassBody.state).toBe("healthy");
    expect(strictPassBody.pristineCount).toBe(0);
    expect(strictPassBody.locallyModifiedCount).toBe(2);
    expect(strictPassBody.liveQualifiedCount).toBe(2);
    expect(strictPassBody.warnings).toHaveLength(0);
    expect(strictPassBody.recipes.every((r) => r.treeIntegrity === "locally-modified")).toBe(true);

    // 8. Human-readable output smoke check.
    const humanDoctor = await runCli(["recipe", "doctor"], { cwd: appDir });
    expect(humanDoctor.exitCode).toBe(0);
    expect(humanDoctor.stdout).toContain("recipe doctor: healthy");
    expect(humanDoctor.stdout).toContain("payments/fixture-pay");
    expect(humanDoctor.stdout).toContain("shipping/fixture-ship");

    // 9. Malformed provenance ledger exits 74.
    await fs.writeFile(join(appDir, "owned/adapters/.openlup-provenance.json"), "{ not-json", "utf8");
    const badProv = await runCli(["recipe", "doctor", "--json"], { cwd: appDir });
    expect(badProv.exitCode).toBe(74);
    expect((JSON.parse(badProv.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
    );
  });

  it("serves read-only JSON-RPC 2.0 MCP tools in `openlup recipe mcp` with strict validation and zero stdout pollution", async () => {
    const appDir = await makeTempDir("openlup-recipe-mcp-");

    // 1. Startup flag validation refuses invalid options cleanly with exit 64.
    let refusedCode: number | null = null;
    await runRecipeCommand(["mcp", "--json", "--catalog", CATALOG_DIR], {
      cwd: appDir,
      setJson: () => undefined,
      renderFinding: (f: { code: string; observed: string }) => `${f.code}: ${f.observed}`,
      emit: () => undefined,
      refuse: (exitCode: number) => {
        refusedCode = exitCode;
      },
    });
    expect(refusedCode).toBe(64);

    // 2. Full MCP session over injectable stdin/stdout streams.
    const messages = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_openlup_providers", arguments: { domain: "payments", includePlatform: true } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "inspect_openlup_recipe", arguments: { id: "payments/fixture-pay" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "plan_openlup_recipes",
          arguments: { ids: ["payments/fixture-pay", "shipping/fixture-ship"], env: "live" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "unknown_tool", arguments: {} },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "inspect_openlup_recipe", arguments: {} },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "plan_openlup_recipes", arguments: { ids: [] } },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "resources/list" }),
      "{ malformed-json",
    ];

    async function* mockStdin() {
      yield Buffer.from(`${messages.join("\n")}\n`, "utf8");
    }

    const outLines: string[] = [];
    await runRecipeCommand(["mcp", "--catalog", CATALOG_DIR], {
      cwd: appDir,
      stdin: mockStdin(),
      stdout: (line: string) => {
        outLines.push(line);
      },
      setJson: () => undefined,
      renderFinding: (f: { code: string; observed: string }) => `${f.code}: ${f.observed}`,
      emit: () => undefined,
      refuse: () => {
        throw new Error("Unexpected refuse during valid MCP session");
      },
    });

    // 11 responses (notifications/initialized produces no response).
    expect(outLines).toHaveLength(11);
    const responses = outLines.map((line) => JSON.parse(line) as Record<string, unknown>);

    // id 1: initialize
    const initRes = responses[0] as { id: number; result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(initRes.id).toBe(1);
    expect(initRes.result.protocolVersion).toBe("2025-06-18");
    expect(initRes.result.serverInfo.name).toBe("openlup-recipes");

    // id 2: ping
    expect(responses[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    // id 3: tools/list
    const listToolsRes = responses[2] as {
      id: number;
      result: { tools: readonly { name: string; annotations: { readOnlyHint: boolean } }[] };
    };
    expect(listToolsRes.id).toBe(3);
    expect(listToolsRes.result.tools.map((t) => t.name)).toEqual([
      "list_openlup_providers",
      "inspect_openlup_recipe",
      "plan_openlup_recipes",
    ]);
    expect(listToolsRes.result.tools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);

    // id 4: list_openlup_providers
    const listCall = responses[3] as {
      id: number;
      result: { isError: boolean; structuredContent: { recipes: readonly { id: string; tier: number }[] } };
    };
    expect(listCall.id).toBe(4);
    expect(listCall.result.isError).toBe(false);
    expect(listCall.result.structuredContent.recipes.some((r) => r.id === "payments/fixture-pay" && r.tier === 3)).toBe(
      true,
    );
    expect(listCall.result.structuredContent.recipes.some((r) => r.tier === 2)).toBe(true);

    // id 5: inspect_openlup_recipe
    const inspectCall = responses[4] as {
      id: number;
      result: { isError: boolean; structuredContent: { manifest: { id: string; providerKind: string } } };
    };
    expect(inspectCall.id).toBe(5);
    expect(inspectCall.result.isError).toBe(false);
    expect(inspectCall.result.structuredContent.manifest.id).toBe("payments/fixture-pay");
    expect(inspectCall.result.structuredContent.manifest.providerKind).toBe("fixture_pay");

    // id 6: plan_openlup_recipes
    const planCall = responses[5] as {
      id: number;
      result: {
        isError: boolean;
        structuredContent: {
          env: string;
          conflicts: readonly unknown[];
          egressOrigins: readonly string[];
          webhookRoutes: readonly { suggestedPath: string }[];
        };
      };
    };
    expect(planCall.id).toBe(6);
    expect(planCall.result.isError).toBe(false);
    expect(planCall.result.structuredContent.env).toBe("live");
    expect(planCall.result.structuredContent.conflicts).toHaveLength(0);
    expect(planCall.result.structuredContent.egressOrigins).toContain("https://api-live.fixture-pay.example.test");
    expect(planCall.result.structuredContent.webhookRoutes.map((w) => w.suggestedPath)).toContain(
      "/api/bff/payment/webhooks/fixture-pay",
    );

    // id 7, 8, 9: invalid tool / missing required arg / empty ids -> -32602
    expect((responses[6] as { error: { code: number } }).error.code).toBe(-32602);
    expect((responses[7] as { error: { code: number; message: string } }).error.code).toBe(-32602);
    expect((responses[7] as { error: { message: string } }).error.message).toContain("id is required");
    expect((responses[8] as { error: { code: number } }).error.code).toBe(-32602);

    // id 10: unknown method -> -32601
    expect((responses[9] as { error: { code: number } }).error.code).toBe(-32601);

    // malformed JSON -> -32700
    expect((responses[10] as { id: null; error: { code: number } }).id).toBeNull();
    expect((responses[10] as { error: { code: number } }).error.code).toBe(-32700);
  });

  it("enforces an explicit safe node:* allowlist in recipe server/ code (MED-03)", async () => {
    const { runStaticIsolationScan } = await import("../../src/lifecycle/recipe-cli/staticIsolation.mjs");
    const scratch = await fs.mkdtemp(join(tmpdir(), "recipe-node-allowlist-"));
    try {
      await fs.mkdir(join(scratch, "server"), { recursive: true });
      await fs.writeFile(
        join(scratch, "server/safe.ts"),
        [
          'import { createHmac } from "node:crypto";',
          'import { Buffer } from "node:buffer";',
          'import { URL } from "node:url";',
          'import { format } from "node:util";',
          "export { createHmac, Buffer, URL, format };",
        ].join("\n"),
        "utf8",
      );
      const okScan = await runStaticIsolationScan(scratch, ["server/safe.ts"]);
      expect(okScan.passed).toBe(true);

      for (const forbidden of [
        "node:https",
        "node:http",
        "node:net",
        "node:child_process",
        "node:fs",
        "node:module",
        "node:process",
      ]) {
        await fs.writeFile(
          join(scratch, "server/bad.ts"),
          `import mod from "${forbidden}";\nexport default mod;\n`,
          "utf8",
        );
        const badScan = await runStaticIsolationScan(scratch, ["server/bad.ts"]);
        expect(badScan.passed, forbidden).toBe(false);
        expect(badScan.violations.some((v) => v.includes(forbidden))).toBe(true);
      }
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });
});
