import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runRecipeCommand } from "../../src/lifecycle/recipeCli.mjs";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../../..");
const OPENLUP_BIN = resolve(REPO_ROOT, "packages/platform/src/lifecycle/openlup.mjs");
const CATALOG_DIR = resolve(REPO_ROOT, "recipes");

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
  it("lists and filters all 15 catalog recipes in both JSON (formatVersion=1) and human formats", async () => {
    const listAll = await runCli(["recipe", "list", "--json"]);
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
    expect(body.totalCount).toBe(15);
    expect(body.filteredCount).toBe(15);
    expect(Object.keys(body.domainCounts)).toHaveLength(8);

    const filtered = await runCli(["recipe", "list", "--domain", "shipping", "--status", "exemplar", "--json"]);
    expect(filtered.exitCode).toBe(0);
    const filteredBody = JSON.parse(filtered.stdout) as { recipes: readonly { id: string }[] };
    expect(filteredBody.recipes.map((r) => r.id)).toEqual(["shipping/easypost"]);

    const human = await runCli(["recipe", "list", "--domain", "channels"]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("channels/shopify");
    expect(human.stdout).toContain("openlup recipe add <id> --verify");
  });

  it("shows recipe manifests and fails cleanly on missing or invalid recipe ids", async () => {
    const shown = await runCli(["recipe", "show", "payments/adyen", "--json"]);
    expect(shown.exitCode).toBe(0);
    const body = JSON.parse(shown.stdout) as {
      formatVersion: number;
      command: string;
      installCommand: string;
      manifest: { id: string; providerKind: string; browserSurface: { kind: string } };
    };
    expect(body.formatVersion).toBe(1);
    expect(body.command).toBe("recipe show");
    expect(body.manifest.id).toBe("payments/adyen");
    expect(body.manifest.providerKind).toBe("adyen");
    expect(body.manifest.browserSurface.kind).toBe("adapter-component");
    expect(body.installCommand).toContain("openlup recipe add payments/adyen --verify");

    const missing = await runCli(["recipe", "show", "payments/nonexistent", "--json"]);
    expect(missing.exitCode).toBe(1);
    const missingBody = JSON.parse(missing.stdout) as { findings: readonly { code: string }[] };
    expect(missingBody.findings[0]?.code).toBe("OPENLUP_E_RECIPE_NOT_FOUND");

    const badId = await runCli(["recipe", "show", "../escape/hack", "--json"]);
    expect(badId.exitCode).toBe(64);
    const badIdBody = JSON.parse(badId.stdout) as { findings: readonly { code: string }[] };
    expect(badIdBody.findings[0]?.code).toBe("OPENLUP_E_CLI_INPUT");
  });

  it("installs recipes into owned/adapters/<domain>/<provider> and passes Stages 1-3 via 1-command --verify", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-app-");

    // 1. Install + verify payments/adyen (includes browser/ + csp.json!) into default owned/adapters/payments/adyen
    const adyenDest = join(appDir, "owned/adapters/payments/adyen");
    const addAdyen = await runCli([
      "recipe",
      "add",
      "payments/adyen",
      "--dest",
      adyenDest,
      "--catalog",
      CATALOG_DIR,
      "--verify",
      "--json",
    ]);
    expect(addAdyen.exitCode).toBe(0);
    const adyenBody = JSON.parse(addAdyen.stdout) as {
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
    expect(adyenBody.formatVersion).toBe(1);
    expect(adyenBody.command).toBe("recipe add");
    expect(adyenBody.state).toBe("installed-and-verified");
    expect(adyenBody.filesCopied).toBeGreaterThanOrEqual(9);
    expect(adyenBody.recipeTreeSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(adyenBody.verification.state).toBe("satisfied");
    expect(adyenBody.verification.provenanceState).toBe("pristine");
    expect(adyenBody.verification.stages.manifest.passed).toBe(true);
    expect(adyenBody.verification.stages.staticIsolation.passed).toBe(true);
    expect(adyenBody.verification.stages.stages1to3Tests.passed).toBe(true);
    expect(adyenBody.verification.stages.stages1to3Tests.numTotalTests).toBeGreaterThanOrEqual(8);
    expect(adyenBody.verification.stages.stages1to3Tests.numFailedTests).toBe(0);

    // Verify provenance ledger exists outside RECIPE_DIR so allFiles parity stays exact
    const provRaw = await fs.readFile(join(appDir, "owned/adapters/.openlup-provenance.json"), "utf8");
    const prov = JSON.parse(provRaw) as { recipes: Record<string, { recipeTreeSha256: string }> };
    expect(prov.recipes["payments/adyen"]?.recipeTreeSha256).toBe(adyenBody.recipeTreeSha256);

    // 2. Also prove a second domain (shipping/easypost) installs cleanly into the same owned/adapters container
    const easypostDest = join(appDir, "owned/adapters/shipping/easypost");
    const addEasyPost = await runCli([
      "recipe",
      "add",
      "shipping/easypost",
      "--dest",
      easypostDest,
      "--catalog",
      CATALOG_DIR,
      "--verify",
      "--json",
    ]);
    expect(addEasyPost.exitCode).toBe(0);
    const epBody = JSON.parse(addEasyPost.stdout) as { state: string; verification: { stages: { stages1to3Tests: { passed: boolean } } } };
    expect(epBody.state).toBe("installed-and-verified");
    expect(epBody.verification.stages.stages1to3Tests.passed).toBe(true);
  }, 30_000);

  it("enforces overwrite refusal, --force, symlink refusal, local-edit provenance, and recipe-contract isolation checks", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-sec-");
    const dest = join(appDir, "owned/adapters/channels/shopify");

    // Initial install without --verify
    const initial = await runCli([
      "recipe",
      "add",
      "channels/shopify",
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
      "channels/shopify",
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
      "channels/shopify",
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
      "channels/shopify",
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
    const added = await runCli(["recipe", "add", "shipping/usps", "--catalog", CATALOG_DIR, "--verify", "--json"], {
      cwd: appDir,
    });
    expect(added.exitCode).toBe(0);
    const body = JSON.parse(added.stdout) as {
      dest: string;
      state: string;
      verification: { state: string; stages: { stages1to3Tests: { passed: boolean; numTotalTests: number } } };
    };
    expect(body.dest).toBe("owned/adapters/shipping/usps");
    expect(body.state).toBe("installed-and-verified");
    expect(body.verification.state).toBe("satisfied");
    expect(body.verification.stages.stages1to3Tests.passed).toBe(true);
    expect(body.verification.stages.stages1to3Tests.numTotalTests).toBeGreaterThanOrEqual(15);

    // Owned-adapters index.json was materialized cleanly outside RECIPE_DIR
    const ownedIdx = JSON.parse(await fs.readFile(join(appDir, "owned/adapters/index.json"), "utf8")) as {
      recipes: readonly { id: string }[];
    };
    expect(ownedIdx.recipes.map((r) => r.id)).toEqual(["shipping/usps"]);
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
      ["recipe", "add", "payments/adyen", "--catalog", CATALOG_DIR, "--json"],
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
    await fs.cp(join(CATALOG_DIR, "shipping/usps"), join(tempCatalog, "shipping/usps"), { recursive: true });
    await fs.cp(join(CATALOG_DIR, "schema"), join(tempCatalog, "schema"), { recursive: true });
    await fs.copyFile(join(CATALOG_DIR, "index.json"), join(tempCatalog, "index.json"));
    const overlap = await runCli([
      "recipe",
      "add",
      "shipping/usps",
      "--catalog",
      tempCatalog,
      "--dest",
      join(tempCatalog, "shipping/usps"),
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
    const uspsDest = join(appDir, "owned/adapters/shipping/usps");
    const installUsps = await runCli(
      ["recipe", "add", "shipping/usps", "--catalog", CATALOG_DIR, "--json"],
      { cwd: appDir },
    );
    expect(installUsps.exitCode).toBe(0);
    const adapterPath = join(uspsDest, "server/adapter.ts");
    const originalAdapter = await fs.readFile(adapterPath, "utf8");
    const envDocString = `${"proc" + "ess"}["${"env"}"]`;
    await fs.writeFile(
      adapterPath,
      `${originalAdapter}\nexport function describeSource() { return \`Loaded from 'USPS' catalog without ${envDocString}\`; }\n`,
      "utf8",
    );
    const positiveVerify = await runCli(["recipe", "verify", uspsDest, "--skip-tests", "--json"]);
    expect(positiveVerify.exitCode).toBe(0);
    expect((JSON.parse(positiveVerify.stdout) as { stages: { staticIsolation: { passed: boolean } } }).stages.staticIsolation.passed).toBe(true);

    // 4. Negative control: multiline export, optional-chain env/fetch, and compound dynamic import bypasses are caught AND skip Vitest
    const optChainEnv = `${"proc" + "ess"}?.${"env"}`;
    await fs.writeFile(
      adapterPath,
      `export const ok = 1;\nimport"vendor-sdk";\nimport{x}from"vendor-sdk-2";\nconst e = ${optChainEnv};\nconst f = () => globalThis?.fetch("https://example.com");\nconst d = () => import("@openlup/core" + "/evil");\nvoid ok; void x; void e; void f; void d;\n${originalAdapter}`,
      "utf8",
    );
    const bypassVerify = await runCli(["recipe", "verify", uspsDest, "--json"]);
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
    const manifestPath = join(uspsDest, "recipe.json");
    const originalManifestRaw = await fs.readFile(manifestPath, "utf8");

    // 4b. Valid JSON `null` in recipe.json returns clean exit 1 OPENLUP_E_RECIPE_MANIFEST_INVALID (never TypeError/74)
    await fs.writeFile(manifestPath, "null\n", "utf8");
    const nullManifestVerify = await runCli(["recipe", "verify", uspsDest, "--skip-tests", "--json"]);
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
    const badRangeVerify = await runCli(["recipe", "verify", uspsDest, "--skip-tests", "--json"]);
    expect(badRangeVerify.exitCode).toBe(1);
    expect((JSON.parse(badRangeVerify.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_PLATFORM_RANGE",
    );
    await fs.writeFile(manifestPath, originalManifestRaw, "utf8");

    const extraFile = join(uspsDest, "server/undeclared.ts");
    await fs.writeFile(extraFile, "export const extra = 1;\n", "utf8");
    const driftVerify = await runCli(["recipe", "verify", uspsDest, "--skip-tests", "--json"]);
    expect(driftVerify.exitCode).toBe(1);
    expect((JSON.parse(driftVerify.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_MANIFEST_INVALID",
    );
    await fs.unlink(extraFile);

    // 5. Failing Vitest assertion fails verify with OPENLUP_E_RECIPE_TESTS_FAILED
    const mountProofPath = join(uspsDest, "tests/mount-proof.test.ts");
    const origMountProof = await fs.readFile(mountProofPath, "utf8");
    await fs.writeFile(
      mountProofPath,
      `${origMountProof}\nimport { it as _it, expect as _expect } from "vitest";\n_it("planted failure", () => { _expect(1).toBe(2); });\n`,
      "utf8",
    );
    const failingTests = await runCli(["recipe", "verify", uspsDest, "--json"]);
    expect(failingTests.exitCode).toBe(1);
    expect((JSON.parse(failingTests.stdout) as { findings: readonly { code: string }[] }).findings[0]?.code).toBe(
      "OPENLUP_E_RECIPE_TESTS_FAILED",
    );
    await fs.writeFile(mountProofPath, origMountProof, "utf8");

    // 6. Cross-subcommand invalid flags, empty verify path, --region filtering, and non-canonical --dest hint
    expect((await runCli(["recipe", "list", "--force", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "verify", uspsDest, "--catalog", CATALOG_DIR, "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "verify", "", "--json"])).exitCode).toBe(64);

    const regionFiltered = await runCli(["recipe", "list", "--region", "US", "--json"]);
    expect(regionFiltered.exitCode).toBe(0);
    expect((JSON.parse(regionFiltered.stdout) as { filteredCount: number }).filteredCount).toBeGreaterThanOrEqual(5);

    const nonCanonical = await runCli([
      "recipe",
      "add",
      "payments/adyen",
      "--dest",
      join(appDir, "custom-adyen"),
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
    const merged = await runCli(["recipe", "list", "--include-platform", "--json"]);
    expect(merged.exitCode).toBe(0);
    const mergedBody = JSON.parse(merged.stdout) as {
      includePlatform: boolean;
      totalCount: number;
      recipes: readonly { id: string; tier: number; installMethod: string; capabilityTags?: readonly string[] }[];
    };
    expect(mergedBody.includePlatform).toBe(true);
    expect(mergedBody.totalCount).toBeGreaterThan(15);
    expect(mergedBody.recipes.some((r) => r.tier === 2 && r.installMethod === "platform-subpath")).toBe(true);
    expect(mergedBody.recipes.some((r) => r.tier === 3 && r.installMethod === "recipe-add")).toBe(true);

    const byCap = await runCli([
      "recipe",
      "list",
      "--include-platform",
      "--capability",
      "recurring-unattended",
      "--json",
    ]);
    expect(byCap.exitCode).toBe(0);
    const capBody = JSON.parse(byCap.stdout) as { recipes: readonly { id: string; tier: number }[] };
    expect(capBody.recipes.some((r) => r.tier === 3 && r.id === "payments/adyen")).toBe(true);

    const byTier2Cap = await runCli([
      "recipe",
      "list",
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

    const showTier2 = await runCli(["recipe", "show", tier2PaymentId, "--include-platform", "--json"]);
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

    const notFound = await runCli(["recipe", "show", "payments/nonexistent-pay", "--json"]);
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

  it("enforces single-source Manifest v1.1 validation, isolated tsc typecheck, --skip-typecheck, and vitest stderrSnippet", async () => {
    const appDir = await makeTempDir("openlup-recipe-cli-v11-");
    const dest = join(appDir, "owned/adapters/shipping/usps");
    const installed = await runCli(["recipe", "add", "shipping/usps", "--catalog", CATALOG_DIR, "--json"], { cwd: appDir });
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
    // 1. Happy path multi-domain plan with browser CSP (payments/adyen + shipping/easypost + tax/avalara)
    const okPlan = await runCli([
      "recipe",
      "plan",
      "payments/adyen",
      "shipping/easypost",
      "tax/avalara",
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
    expect(okBody.webhookRoutes.some((r) => r.recipeId === "payments/adyen")).toBe(true);
    expect(okBody.starterSeams.length).toBe(3);

    // 2. Multi-provider allowed for payments
    const multiPay = await runCli(["recipe", "plan", "payments/adyen", "payments/mollie", "--json"]);
    expect(multiPay.exitCode).toBe(0);

    // 3. Duplicate singleton domain conflict (accounting)
    const dupDomain = await runCli(["recipe", "plan", "accounting/quickbooks-online", "accounting/xero", "--json"]);
    expect(dupDomain.exitCode).toBe(1);
    const dupDomainBody = JSON.parse(dupDomain.stdout) as {
      state: string;
      conflicts: readonly { code: string }[];
    };
    expect(dupDomainBody.state).toBe("conflict");
    expect(dupDomainBody.conflicts.some((c) => c.code === "OPENLUP_E_RECIPE_PLAN_DOMAIN_CONFLICT")).toBe(true);

    // 4. Duplicate envSuggestion + colliding webhookRoute.suggestedPath + incompatible openlupPlatformRange via temp catalog
    const tempDir = await makeTempDir("openlup-recipe-plan-conflicts-");
    await fs.cp(join(CATALOG_DIR, "payments/adyen"), join(tempDir, "payments/adyen"), { recursive: true });
    await fs.cp(join(CATALOG_DIR, "payments/mollie"), join(tempDir, "payments/mollie"), { recursive: true });
    await fs.copyFile(join(CATALOG_DIR, "index.json"), join(tempDir, "index.json"));
    const mollieManifestPath = join(tempDir, "payments/mollie/recipe.json");
    const mollieManifest = JSON.parse(await fs.readFile(mollieManifestPath, "utf8")) as {
      openlupPlatformRange: string;
      wiring: { webhookRoute?: { method: string; suggestedPath: string; ackStatus: number } };
      credentials: Array<{ envSuggestion: string }>;
    };
    mollieManifest.openlupPlatformRange = "^9.0.0";
    mollieManifest.wiring.webhookRoute = {
      method: "POST",
      suggestedPath: "/api/bff/payment/webhooks/adyen",
      ackStatus: 200,
    };
    if (mollieManifest.credentials[0]) {
      mollieManifest.credentials[0].envSuggestion = "ADYEN_API_KEY";
    }
    await fs.writeFile(mollieManifestPath, `${JSON.stringify(mollieManifest, null, 2)}\n`, "utf8");

    const webhookAndRangeConflict = await runCli([
      "recipe",
      "plan",
      "payments/adyen",
      "payments/mollie",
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
    expect((await runCli(["recipe", "plan", "payments/adyen", "--env", "staging", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "plan", "payments/adyen", "payments/adyen", "--json"])).exitCode).toBe(64);
    expect((await runCli(["recipe", "plan", "payments/adyen", "--catalog", join(tempDir, "missing"), "--json"])).exitCode).toBe(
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

    // Build an in-memory copy of shipping/usps + index.json with sha256:-prefixed digests
    const uspsDir = join(CATALOG_DIR, "shipping/usps");
    const uspsManifestRaw = await fs.readFile(join(uspsDir, "recipe.json"), "utf8");
    const uspsManifest = JSON.parse(uspsManifestRaw) as { files: { allFiles: readonly string[] } };
    const fileMap = new Map<string, Buffer>();
    const digests: Record<string, string> = {};
    for (const rel of uspsManifest.files.allFiles) {
      const bytes = await fs.readFile(join(uspsDir, ...rel.split("/")));
      fileMap.set(`shipping/usps/${rel}`, bytes);
      const hex = createHash("sha256").update(bytes).digest("hex");
      // Mix "sha256:<hex>" and bare "<hex>" to prove both formats are accepted
      digests[rel] = rel === "recipe.json" ? `sha256:${hex}` : hex;
    }

    const indexJson = JSON.stringify({
      schemaVersion: 1,
      platformVersion: "1.6.0",
      recipes: [
        {
          id: "shipping/usps",
          domain: "shipping",
          providerKind: "usps",
          displayName: "USPS Shipping",
          summary: "USPS shipping rate adapter recipe.",
          status: "verified",
          regions: ["US"],
          capabilityTags: ["live-rates"],
          openlupPlatformRange: "^1.4.0",
          testedAgainstPlatformVersion: "1.6.0",
          manifestPath: "shipping/usps/recipe.json",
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
                "shipping/usps": {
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
        if (mode === "tamper" && normalizedPath === "shipping/usps/server/index.ts") {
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
      const tamperDest = join(appDir, "owned/adapters/shipping/usps");
      const tamperRes = await invokeInProcess(
        ["add", "shipping/usps", "--registry", baseUrl, "--dest", tamperDest, "--json"],
        appDir,
      );
      expect(tamperRes.exitCode).toBe(1);
      expect((tamperRes.findings as readonly { code: string }[])[0]?.code).toBe("OPENLUP_E_RECIPE_DIGEST_MISMATCH");
      await expect(fs.access(tamperDest)).rejects.toThrow();

      // 4. compatibility-matrix.json unverified-for-<installedVersion> refused without --allow-unverified, reports verifiedCommitSha
      mode = "unverified";
      const unverifiedRes = await invokeInProcess(
        ["add", "shipping/usps", "--registry", baseUrl, "--dest", tamperDest, "--json"],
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
        ["add", "shipping/usps", "--registry", baseUrl, "--ref", verifiedSha, "--dest", tamperDest, "--json"],
        appDir,
      );
      expect(pinnedRes.exitCode).toBe(0);
      expect(pinnedRes.sourceKind).toBe("remote");

      // 4c. --allow-unverified also succeeds on unverified ref
      const allowUnvDest = join(appDir, "owned/adapters-allow/shipping/usps");
      const allowUnvRes = await invokeInProcess(
        ["add", "shipping/usps", "--registry", baseUrl, "--allow-unverified", "--dest", allowUnvDest, "--json"],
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
});
