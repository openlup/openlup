// Offline Stages 1-3 Vitest runner for `openlup recipe verify`.
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { VITEST_TIMEOUT_MS } from "./constants.mjs";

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
      message: "Local vitest binary (node_modules/vitest/vitest.mjs) was not found in the workspace.",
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
          stdio: ["ignore", "ignore", "ignore"],
        },
      );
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

    if (timedOut) {
      return {
        state: "failed",
        passed: false,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        durationMs,
        failedTests: [],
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
