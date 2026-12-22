// Offline Stages 1-3 Vitest runner and isolated TypeScript typecheck runner for `openlup recipe verify`.
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_VITEST_STDERR_BYTES, NATIVE_LOAD_TIMEOUT_MS, TSC_TIMEOUT_MS, VITEST_TIMEOUT_MS } from "./constants.mjs";
import { isContained, statOrNull } from "./fsUtils.mjs";

export const VITEST_MISSING_MESSAGE = "Local vitest binary (node_modules/vitest/vitest.mjs) was not found in the workspace.";
export const VITEST_MISSING_FIX = "Run `npm install --save-dev vitest` in the application, then retry.";

function appendCappedBuffer(state, chunk, maxBytes) {
  if (state.truncated) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  const remaining = maxBytes - state.total;
  if (remaining <= 0) {
    state.truncated = true;
    return;
  }
  if (buf.byteLength > remaining) {
    state.chunks.push(buf.subarray(0, remaining));
    state.total += remaining;
    state.truncated = true;
  } else {
    state.chunks.push(buf);
    state.total += buf.byteLength;
  }
}

function finalizeCappedText(state) {
  if (state.total === 0) return "";
  const text = Buffer.concat(state.chunks).toString("utf8").trim();
  if (!text) return "";
  return state.truncated ? `${text}\n... [truncated]` : text;
}

async function buildExternalTsPaths(workspace, scratchDir) {
  const paths = {};
  const pkgNames = ["core", "outbox", "platform"];
  for (const shortName of pkgNames) {
    const candidates = [
      join(workspace.workspaceRoot, "packages", shortName),
      join(workspace.workspaceRoot, "node_modules", "@openlup", shortName),
    ];
    for (const pkgDir of candidates) {
      const pkgJsonPath = join(pkgDir, "package.json");
      if (!(await statOrNull(pkgJsonPath))) continue;
      try {
        const pkg = JSON.parse(await fs.readFile(pkgJsonPath, "utf8"));
        const exportsMap = pkg?.exports;
        if (exportsMap && typeof exportsMap === "object") {
          for (const [subpath, target] of Object.entries(exportsMap)) {
            const typesRel = typeof target === "object" && target !== null ? target.types : null;
            if (typeof typesRel !== "string") continue;
            const specifier =
              subpath === "." ? `@openlup/${shortName}` : `@openlup/${shortName}/${subpath.replace(/^\.\//u, "")}`;
            const absDts = resolve(pkgDir, typesRel);
            paths[specifier] = [relative(scratchDir, absDts)];
          }
        }
      } catch {
        // Ignore unreadable package.json.
      }
      break;
    }
  }

  const vitestDtsCandidates = [
    join(workspace.workspaceRoot, "node_modules", "vitest", "dist", "index.d.mts"),
    join(workspace.workspaceRoot, "node_modules", "vitest", "dist", "index.d.ts"),
  ];
  for (const vitestDts of vitestDtsCandidates) {
    if (await statOrNull(vitestDts)) {
      paths.vitest = [relative(scratchDir, vitestDts)];
      break;
    }
  }
  return paths;
}

async function hasEsmPackageJsonAncestor(startDir) {
  let dir = startDir;
  for (;;) {
    const pkgPath = join(dir, "package.json");
    if (await statOrNull(pkgPath)) {
      try {
        const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
        return pkg?.type === "module";
      } catch {
        return false;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export async function runRecipeTypecheck(recipeDir, manifest, workspace) {
  if (!workspace.tscEntry) {
    return {
      state: "unavailable",
      passed: false,
      filesChecked: 0,
      durationMs: 0,
      diagnostics: [],
      errorCode: "OPENLUP_E_RECIPE_TSC_MISSING",
      message: "Local TypeScript compiler (node_modules/typescript/bin/tsc) was not found in the workspace.",
    };
  }

  const tsRelFiles = manifest.files.allFiles.filter((rel) => /\.(?:[cm]?tsx?)$/u.test(rel) && !rel.endsWith(".d.ts"));
  if (tsRelFiles.length === 0) {
    return {
      state: "passed",
      passed: true,
      filesChecked: 0,
      durationMs: 0,
      diagnostics: [],
    };
  }

  const absTsFiles = tsRelFiles.map((rel) => join(recipeDir, ...rel.split("/")));
  const scratchDir = await fs.mkdtemp(join(tmpdir(), "openlup-recipe-tsc-"));
  const tsconfigPath = join(scratchDir, "tsconfig.json");
  const isExternalRecipe = !isContained(workspace.workspaceRoot, recipeDir);
  const externalPaths = isExternalRecipe ? await buildExternalTsPaths(workspace, scratchDir) : null;
  const hasEsmPkg = await hasEsmPackageJsonAncestor(recipeDir);

  const tsconfig = {
    compilerOptions: {
      target: "ES2023",
      module: hasEsmPkg ? "NodeNext" : "ESNext",
      moduleResolution: hasEsmPkg ? "NodeNext" : "Bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      isolatedModules: true,
      // Recipes import sibling files as `.ts` so Node can load them without a bundler.
      allowImportingTsExtensions: true,
      jsx: "react-jsx",
      types: ["node"],
      typeRoots: [join(workspace.workspaceRoot, "node_modules", "@types")],
      ...(externalPaths && Object.keys(externalPaths).length > 0 ? { paths: externalPaths } : {}),
    },
    files: absTsFiles,
  };

  try {
    await fs.writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    const started = performance.now();
    let timedOut = false;
    const outputState = { chunks: [], total: 0, truncated: false };

    const exitCode = await new Promise((resolveCode) => {
      const child = spawn(process.execPath, [workspace.tscEntry, "-p", tsconfigPath, "--pretty", "false"], {
        cwd: workspace.workspaceRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (chunk) => appendCappedBuffer(outputState, chunk, MAX_VITEST_STDERR_BYTES));
      child.stderr?.on("data", (chunk) => appendCappedBuffer(outputState, chunk, MAX_VITEST_STDERR_BYTES));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, TSC_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        resolveCode(74);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveCode(code ?? 1);
      });
    });

    const durationMs = Math.round(performance.now() - started);
    if (timedOut) {
      return {
        state: "failed",
        passed: false,
        filesChecked: absTsFiles.length,
        durationMs,
        diagnostics: [],
        errorCode: "OPENLUP_E_RECIPE_TYPECHECK_FAILED",
        message: `TypeScript typecheck timed out after ${TSC_TIMEOUT_MS}ms.`,
      };
    }

    const rawOutput = finalizeCappedText(outputState);
    if (exitCode === 0) {
      return {
        state: "passed",
        passed: true,
        filesChecked: absTsFiles.length,
        durationMs,
        diagnostics: [],
      };
    }

    const diagnostics = rawOutput
      ? rawOutput
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 20)
      : [];

    return {
      state: "failed",
      passed: false,
      filesChecked: absTsFiles.length,
      durationMs,
      diagnostics,
      ...(rawOutput ? { outputSnippet: rawOutput } : {}),
      errorCode: "OPENLUP_E_RECIPE_TYPECHECK_FAILED",
      message: `Isolated TypeScript typecheck failed with exit code ${exitCode} (${diagnostics.length} diagnostic line(s)).`,
    };
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runRecipeVitest(recipeDir, manifest, workspace) {
  if (!workspace.vitestEntry) {
    return {
      state: "unavailable",
      passed: false,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      durationMs: 0,
      failedTests: [],
      errorCode: "OPENLUP_E_RECIPE_VITEST_MISSING",
      message: VITEST_MISSING_MESSAGE,
      fix: VITEST_MISSING_FIX,
    };
  }

  const conformanceFile = join(recipeDir, ...manifest.files.conformanceTest.split("/"));
  const mountProofFile = join(recipeDir, ...manifest.files.mountProofTest.split("/"));
  const expectedSuites = new Set([await fs.realpath(conformanceFile), await fs.realpath(mountProofFile)]);
  const includeList = [...new Set([manifest.files.conformanceTest, manifest.files.mountProofTest])];
  const scratchDir = await fs.mkdtemp(join(tmpdir(), "openlup-recipe-verify-"));
  const configPath = join(scratchDir, "vitest.config.mjs");
  const reportPath = join(scratchDir, "report.json");

  const configSource = `import { createRequire } from "node:module";
const req = createRequire(${JSON.stringify(join(workspace.workspaceRoot, "package.json"))});
export default {
  cacheDir: ${JSON.stringify(join(scratchDir, "vite-cache"))},
  plugins: [
    {
      name: "openlup-workspace-resolve",
      resolveId(source) {
        if (source.startsWith("@openlup/")) {
          try { return req.resolve(source); } catch { return null; }
        }
        return null;
      },
    },
  ],
  test: {
    environment: "node",
    include: ${JSON.stringify(includeList)},
  },
};
`;

  try {
    await fs.writeFile(configPath, configSource, { mode: 0o600, flag: "wx" });
    const started = performance.now();
    let timedOut = false;
    const stderrState = { chunks: [], total: 0, truncated: false };

    const exitCode = await new Promise((resolveCode) => {
      const child = spawn(
        process.execPath,
        [
          workspace.vitestEntry,
          "run",
          "--config",
          configPath,
          "--root",
          recipeDir,
          "--reporter=json",
          `--outputFile=${reportPath}`,
          conformanceFile,
          mountProofFile,
        ],
        {
          cwd: workspace.workspaceRoot,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      child.stderr?.on("data", (chunk) => appendCappedBuffer(stderrState, chunk, MAX_VITEST_STDERR_BYTES));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, VITEST_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        resolveCode(74);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveCode(code ?? 1);
      });
    });
    const durationMs = Math.round(performance.now() - started);
    const stderrSnippet = finalizeCappedText(stderrState);

    if (timedOut) {
      return {
        state: "failed",
        passed: false,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        durationMs,
        failedTests: [],
        ...(stderrSnippet ? { stderrSnippet } : {}),
        errorCode: "OPENLUP_E_RECIPE_TESTS_FAILED",
        message: `Vitest timed out after ${VITEST_TIMEOUT_MS}ms while running Stages 1-3 suites.`,
      };
    }

    let report = null;
    try {
      report = JSON.parse(await fs.readFile(reportPath, "utf8"));
    } catch {
      report = null;
    }

    if (!report || typeof report !== "object") {
      return {
        state: "failed",
        passed: false,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        durationMs,
        failedTests: [],
        ...(stderrSnippet ? { stderrSnippet } : {}),
        errorCode: "OPENLUP_E_RECIPE_TESTS_FAILED",
        message: `Vitest exited with code ${exitCode} without producing a JSON test report.`,
      };
    }

    const failedTests = [];
    const passedSuites = new Set();
    for (const suite of Array.isArray(report.testResults) ? report.testResults : []) {
      const suiteName = typeof suite.name === "string" ? suite.name : "";
      if (suite.status === "passed" && suiteName) {
        try {
          passedSuites.add(await fs.realpath(suiteName));
        } catch {
          passedSuites.add(resolve(suiteName));
        }
      }
      for (const assertion of Array.isArray(suite.assertionResults) ? suite.assertionResults : []) {
        if (assertion.status === "failed") {
          failedTests.push(String(assertion.fullName ?? assertion.title ?? "unnamed test"));
        } else if (assertion.status === "pending" || assertion.status === "skipped" || assertion.status === "todo") {
          failedTests.push(`skipped: ${String(assertion.fullName ?? assertion.title ?? "unnamed test")}`);
        }
      }
      if (suite.status === "failed" && (!Array.isArray(suite.assertionResults) || suite.assertionResults.length === 0)) {
        failedTests.push(relative(recipeDir, suiteName || "suite"));
      }
    }

    for (const expectedSuite of expectedSuites) {
      if (!passedSuites.has(expectedSuite)) {
        failedTests.push(`missing or unpassed declared suite: ${relative(recipeDir, expectedSuite)}`);
      }
    }

    const numTotalTests = Number(report.numTotalTests ?? 0);
    const numPassedTests = Number(report.numPassedTests ?? 0);
    const numFailedTests = Number(report.numFailedTests ?? 0);
    const allDeclaredSuitesPassed = [...expectedSuites].every((s) => passedSuites.has(s));
    const passed =
      exitCode === 0 &&
      report.success === true &&
      numTotalTests > 0 &&
      numPassedTests > 0 &&
      numPassedTests === numTotalTests &&
      numFailedTests === 0 &&
      failedTests.length === 0 &&
      allDeclaredSuitesPassed;

    return {
      state: passed ? "passed" : "failed",
      passed,
      numTotalTests,
      numPassedTests,
      numFailedTests,
      durationMs,
      failedTests,
      ...(exitCode !== 0 && stderrSnippet ? { stderrSnippet } : {}),
      ...(passed
        ? {}
        : {
            errorCode: "OPENLUP_E_RECIPE_TESTS_FAILED",
            message: `${numFailedTests || failedTests.length || 1} Stages 1-3 test(s) failed or were skipped.`,
          }),
    };
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Load the server entry in plain Node, as the starter host does. Vitest maps `.js` imports to `.ts`, so its
 * suites pass even when Node cannot resolve them. The result is advisory: a bundled application can still use the recipe.
 */
export async function runRecipeNativeLoad(recipeDir, manifest, { timeoutMs = NATIVE_LOAD_TIMEOUT_MS } = {}) {
  const serverEntry = manifest.files?.serverEntry ?? "server/index.ts";
  const entryUrl = pathToFileURL(join(recipeDir, ...serverEntry.split("/"))).href;
  // The child reports the outcome on its own channel, because a recipe can exit early or write to stderr while it loads.
  const program = `import { writeSync } from "node:fs";
const finish = (outcome) => { writeSync(3, JSON.stringify(outcome)); process.exit(0); };
const fail = (error) => finish({ reason: error instanceof Error ? error.name + ": " + error.message.slice(0, 2000) : String(error).slice(0, 2000) });
process.once("uncaughtException", fail);
try { await import(${JSON.stringify(entryUrl)}); } catch (error) { fail(error); }
finish({ loaded: true });`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS; // A loader from the caller's shell would hide what the host sees.
  const outcome = await new Promise((resolveOutcome) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", program], {
      cwd: recipeDir,
      env,
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    let report = "";
    child.stdio[3].setEncoding("utf8").on("data", (chunk) => (report += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveOutcome({ reason: `Loading did not finish within ${timeoutMs / 1000} seconds.` });
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveOutcome({ reason: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (report) resolveOutcome(JSON.parse(report));
      else resolveOutcome({ reason: `Node exited with code ${code} before the import finished. The recipe ends the process or awaits something that never settles.` });
    });
  });
  if (outcome.loaded) return { state: "loads", serverEntry };
  const reason = outcome.reason.split("\n").find((line) => line.trim()) ?? "The recipe threw an empty value.";
  const missing = /Cannot find module '(.+)\.js' imported from/u.exec(reason)?.[1];
  const hasTypeScriptFile = missing && await fs.stat(`${missing}.ts`).then((found) => found.isFile(), () => false);
  if (hasTypeScriptFile) {
    return {
      state: "bundler-only",
      serverEntry,
      reason,
      fix: "The starter host cannot load this recipe. End its relative imports in `.ts`, then rerun verification.",
    };
  }
  return {
    state: "failed",
    serverEntry,
    reason,
    fix: "Install the packages and restore the files this recipe imports, or fix the error above, then rerun verification.",
  };
}
