import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_DEPTH,
  classifyTestRunner,
  executeAffectedRootVitest,
  extractStaticImports,
  findAffectedTests,
  formatAffectedTestsText,
  parseAffectedArgs,
  resolveImportPath,
} from "./affected-tests.mjs";

const tempDirs: string[] = [];

function createTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "affected-tests-fixture-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("affected-tests", () => {
  it("parses CLI arguments and rejects malformed options", () => {
    expect(parseAffectedArgs([])).toEqual({
      base: null,
      files: null,
      json: false,
      run: false,
      dryRun: false,
      hosted: false,
      noPostgres: false,
      maxDepth: DEFAULT_MAX_DEPTH,
      vitestArgs: [],
    });
    expect(parseAffectedArgs(["--base", "origin/main", "--json"])).toEqual({
      base: "origin/main",
      files: null,
      json: true,
      run: false,
      dryRun: false,
      hosted: false,
      noPostgres: false,
      maxDepth: DEFAULT_MAX_DEPTH,
      vitestArgs: [],
    });
    expect(parseAffectedArgs(["--base=main", "--run", "--dry-run", "--hosted", "--no-postgres", "--max-depth=5", "--", "-t", "focus"])).toEqual({
      base: "main",
      files: null,
      json: false,
      run: true,
      dryRun: true,
      hosted: true,
      noPostgres: true,
      maxDepth: 5,
      vitestArgs: ["-t", "focus"],
    });
    expect(parseAffectedArgs(["--files", "a.ts,b.ts", "--json", "--max-depth", "0"])).toEqual({
      base: null,
      files: ["a.ts", "b.ts"],
      json: true,
      run: false,
      dryRun: false,
      hosted: false,
      noPostgres: false,
      maxDepth: 0,
      vitestArgs: [],
    });
    expect(parseAffectedArgs(["--files=a.ts", "--files=b.ts,c.ts"])).toEqual({
      base: null,
      files: ["a.ts", "b.ts", "c.ts"],
      json: false,
      run: false,
      dryRun: false,
      hosted: false,
      noPostgres: false,
      maxDepth: DEFAULT_MAX_DEPTH,
      vitestArgs: [],
    });

    expect(() => parseAffectedArgs(["--base"])).toThrow(/--base requires/);
    expect(() => parseAffectedArgs(["--files="])).toThrow(/--files requires/);
    expect(() => parseAffectedArgs(["--max-depth", "-1"])).toThrow(/--max-depth requires/);
    expect(() => parseAffectedArgs(["--max-depth=abc"])).toThrow(/--max-depth requires/);
    expect(() => parseAffectedArgs(["--unknown"])).toThrow(/Unknown option/);
  });

  it("extracts static, dynamic, and vi.mock imports via AST even after regex literals with odd quotes and long imports", () => {
    const longNamedImports = Array.from({ length: 80 }, (_, idx) => `symbolNumber${idx}`).join(",\n        ");
    const source = `
      // import { ignoredLine } from "./ignored-line.js";
      /*
        import { ignoredBlock } from "./ignored-block.js";
      */
      const oddQuoteRegex = /lower\\(btrim\\(client\\.email(?:, E'[^']*')?\\)\\)/u;
      import "./side-effect.mjs";
      import defaultExport, {
        ${longNamedImports}
      } from "./moduleA.js";
      import type { Contract } from "@openlup/core/bundle";
      import { type TypeOnlyNamed } from "./type-only-named.js";
      import DefaultWithType, { type InlineType } from "./default-plus-type.js";
      import { type MixedType, runtimeValue } from "./mixed-named.js";
      export type { ExportedType } from "./exported-type.js";
      export type * from "./exported-star-type.js";
      export { type ReExportTypeOnly } from "./reexport-type-only.js";
      export { helper } from "../shared/helper.js";
      export * from "@openlup/outbox";
      type Probe = import("./import-type-node.js").Foo;
      export const message = "hello";
      const text = "not from './fake.js'";
      async function load(dynamicName: string) {
        await import("./dynamic-target.js");
        await import(\`./template-target.js\`);
        await import(dynamicName);
      }
      vi.mock("#deployment-route-policy", () => ({}));
      vi.mock(import("./mock-dynamic-target.js"), () => ({}));
      vi.doMock("./do-mock-target.js", () => ({}));
      const actual = await vi.importActual("./actual-target.js");
    `;
    expect(extractStaticImports(source, "sample.ts")).toEqual([
      "#deployment-route-policy",
      "../shared/helper.js",
      "./actual-target.js",
      "./default-plus-type.js",
      "./do-mock-target.js",
      "./dynamic-target.js",
      "./mixed-named.js",
      "./mock-dynamic-target.js",
      "./moduleA.js",
      "./side-effect.mjs",
      "./template-target.js",
      "@openlup/outbox",
    ]);

    const genericSource = `
      interface MyModule { run(): void }
      export async function load() {
        return vi.importActual<MyModule>("./generic-actual.js");
      }
    `;
    expect(extractStaticImports(genericSource, "generic.ts")).toEqual(["./generic-actual.js"]);
  });

  it("resolves relative, workspace package, @/, and package.json #subpath imports", () => {
    const dir = createTempRepo({
      "package.json": JSON.stringify({
        imports: {
          "#deployment-route-policy": "./server/_lib/publicDeploymentPolicies.ts",
          "#wild/*": "./src/wild/*.ts",
        },
      }),
      "packages/core/package.json": JSON.stringify({
        name: "@openlup/core",
        exports: {
          "./bundle": {
            "core-source": "./src/bundle/contracts.ts",
            import: "./dist/bundle/contracts.js",
          },
        },
      }),
      "packages/core/src/bundle/contracts.ts": "export const x = 1;\n",
      "packages/platform/package.json": JSON.stringify({
        name: "@openlup/platform",
        exports: {
          "./http": {
            import: "./dist/http/index.js",
          },
        },
        imports: {
          "#catalog/schema": "./dist/catalog/catalogSchemaDescription.js",
        },
      }),
      "packages/platform/src/http/index.ts": "export const y = 2;\n",
      "packages/platform/src/catalog/catalogSchemaDescription.ts": "export const schema = 1;\n",
      "packages/outbox/package.json": JSON.stringify({
        name: "@openlup/outbox",
        exports: {
          ".": {
            import: "./dist/index.js",
          },
        },
      }),
      "packages/outbox/src/index.ts": "export const z = 3;\n",
      "server/_lib/publicDeploymentPolicies.ts": "export const policy = true;\n",
      "src/wild/alpha.ts": "export const alpha = 1;\n",
      "src/utils/math.ts": "export const add = (a: number, b: number) => a + b;\n",
      "src/utils/math.test.ts": "import { add } from '@/utils/math';\n",
      "scripts/lib/util.ts": "export const u = 1;\n",
      "scripts/run.mjs": "import { u } from './lib/util.js';\n",
    });

    expect(resolveImportPath("./lib/util.js", "scripts/run.mjs", dir)).toBe("scripts/lib/util.ts");
    expect(resolveImportPath("@openlup/core/bundle", "scripts/run.mjs", dir)).toBe("packages/core/src/bundle/contracts.ts");
    expect(resolveImportPath("@openlup/platform/http", "scripts/run.mjs", dir)).toBe("packages/platform/src/http/index.ts");
    expect(resolveImportPath("@openlup/outbox", "scripts/run.mjs", dir)).toBe("packages/outbox/src/index.ts");
    expect(resolveImportPath("@/utils/math", "src/utils/math.test.ts", dir)).toBe("src/utils/math.ts");
    expect(resolveImportPath("#deployment-route-policy", "server/routes.ts", dir)).toBe("server/_lib/publicDeploymentPolicies.ts");
    expect(resolveImportPath("#wild/alpha", "src/index.ts", dir)).toBe("src/wild/alpha.ts");
    expect(resolveImportPath("#catalog/schema", "packages/platform/test/catalog.test.ts", dir)).toBe("packages/platform/src/catalog/catalogSchemaDescription.ts");
    expect(resolveImportPath("node:fs", "scripts/run.mjs", dir)).toBeNull();
    expect(resolveImportPath("vitest", "scripts/run.mjs", dir)).toBeNull();
  });

  it("maps direct matches, deep transitive reverse imports up to DEFAULT_MAX_DEPTH=8, sibling CLI tests, and deduplicated reasons", () => {
    const chainFiles: Record<string, string> = {
      "packages/platform/package.json": JSON.stringify({
        name: "@openlup/platform",
        exports: {
          "./http": { import: "./dist/http/index.js" },
        },
      }),
      "packages/platform/src/http/index.ts": "export { level2 } from './level2.js';\n",
      "packages/platform/test/http/http.test.ts": "import { level2 } from '@openlup/platform/http';\nexport { level2 };\n",
      "scripts/direct.test.ts": "export const ok = true;\n",
      "scripts/cli-only.mjs": "console.log('cli');\n",
      "scripts/cli-only.test.ts": "// invokes scripts/cli-only.mjs via spawnSync without importing it\n",
    };
    for (let level = 2; level <= 8; level += 1) {
      chainFiles[`packages/platform/src/http/level${level}.ts`] = `export { level${level + 1} } from './level${level + 1}.js';\n`;
    }
    chainFiles["packages/platform/src/http/level9.ts"] = "export const level9 = 9;\n";
    const dir = createTempRepo(chainFiles);

    // Depth 1: test -> http/index.ts
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/http/index.ts"], rootDir: dir }).affectedTests).toEqual([
      { path: "packages/platform/test/http/http.test.ts", reasons: ["import-graph"] },
    ]);

    // Depth 8: within DEFAULT_MAX_DEPTH=8 -> included
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/http/level8.ts"], rootDir: dir }).affectedTests).toEqual([
      { path: "packages/platform/test/http/http.test.ts", reasons: ["import-graph"] },
    ]);

    // Depth 9: beyond DEFAULT_MAX_DEPTH=8 -> excluded unless maxDepth is raised
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/http/level9.ts"], rootDir: dir }).affectedTests).toEqual([]);
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/http/level9.ts"], rootDir: dir, maxDepth: 9 }).affectedTests).toEqual([
      { path: "packages/platform/test/http/http.test.ts", reasons: ["import-graph"] },
    ]);

    // Explicit maxDepth=3 caps at depth 3
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/http/level4.ts"], rootDir: dir, maxDepth: 3 }).affectedTests).toEqual([]);

    // Sibling CLI test without static import
    expect(findAffectedTests({ changedFiles: ["scripts/cli-only.mjs"], rootDir: dir }).affectedTests).toEqual([
      { path: "scripts/cli-only.test.ts", reasons: ["sibling-test"] },
    ]);

    // Direct test match + import-graph combined and deduplicated
    const combined = findAffectedTests({
      changedFiles: [
        "scripts/direct.test.ts",
        "packages/platform/test/http/http.test.ts",
        "packages/platform/src/http/index.ts",
      ],
      rootDir: dir,
    });
    expect(combined.affectedTests).toEqual([
      { path: "packages/platform/test/http/http.test.ts", reasons: ["direct", "import-graph"] },
      { path: "scripts/direct.test.ts", reasons: ["direct"] },
    ]);
  });

  it("classifies tests by runner and supports --no-postgres filtering", () => {
    expect(classifyTestRunner("scripts/affected-tests.test.ts")).toBe("root-vitest");
    expect(classifyTestRunner("packages/platform/test/http/http.test.ts")).toBe("root-vitest");
    expect(classifyTestRunner("tests/postgres/sample.test.ts")).toBe("root-vitest");
    expect(classifyTestRunner("tests/preview/checkout/helpers/util.test.ts")).toBe("root-vitest");
    expect(classifyTestRunner("tests/dom-gate/checkout.test.tsx")).toBe("root-vitest");
    expect(classifyTestRunner("packages/core/test/bundle.test.ts")).toBe("core-vitest");
    expect(classifyTestRunner("tests/preview/checkout/flow.spec.ts")).toBe("separate");
    expect(classifyTestRunner("scripts/legacy.test.mjs")).toBe("separate");

    const dir = createTempRepo({
      "packages/core/test/bundle.test.ts": "// core\n",
      "tests/preview/checkout/flow.spec.ts": "// playwright\n",
      "tests/postgres/sample.test.ts": "// pg\n",
      "src/app.test.ts": "// root\n",
    });

    const full = findAffectedTests({
      changedFiles: [
        "packages/core/test/bundle.test.ts",
        "tests/preview/checkout/flow.spec.ts",
        "tests/postgres/sample.test.ts",
        "src/app.test.ts",
      ],
      rootDir: dir,
    });
    expect(full.runners).toEqual({
      rootVitest: ["src/app.test.ts", "tests/postgres/sample.test.ts"],
      coreVitest: ["packages/core/test/bundle.test.ts"],
      separate: ["tests/preview/checkout/flow.spec.ts"],
    });

    const noPg = findAffectedTests({
      changedFiles: [
        "packages/core/test/bundle.test.ts",
        "tests/preview/checkout/flow.spec.ts",
        "tests/postgres/sample.test.ts",
        "src/app.test.ts",
      ],
      rootDir: dir,
      includePostgres: false,
    });
    expect(noPg.runners).toEqual({
      rootVitest: ["src/app.test.ts"],
      coreVitest: ["packages/core/test/bundle.test.ts"],
      separate: ["tests/preview/checkout/flow.spec.ts"],
    });
  });

  it("applies contract-pin rules and filters out non-existent test files", () => {
    const dir = createTempRepo({
      "packages/platform/src/billing/settings-data.json": "{}\n",
      "examples/neutral-store/owned/settings.json": "{}\n",
      "examples/neutral-store/client/App.tsx": "export default function App() { return null; }\n",
      "packages/core/release-gates.json": "{}\n",
      "packages/core/docs/guide/how-to/run.md": "# guide\n",
      "config/openlup-publication-catalog.json": "{}\n",
      "config/vitest-shard-weights.json": "{}\n",
      "config/ci-postgres-suite-closures.json": "{}\n",
      "scripts/agent-review-queue-source.mjs": "// queue source\n",
      "scripts/public-ci-reuse.test.ts": "// signed queue fixture\n",
      "config/ci-quarantine.json": "{}\n",
      "config/doc-routing.json": "{}\n",
      "supabase/migrations/20261123000000_init.sql": "-- sql\n",
      // Create only a subset of candidate pinned tests on disk to verify existence filtering
      "scripts/settings-catalogue.test.ts": "// exists\n",
      "packages/platform/test/operations/settingsCommand.test.ts": "// exists\n",
      "scripts/packages/distribution-cli-settings.test.ts": "// exists\n",
      "scripts/packages/package-size-policy.test.ts": "// exists\n",
      "scripts/oss-published-tree-check.test.ts": "// exists\n",
      "scripts/platform-migration-manifest.test.ts": "// exists\n",
      "scripts/ci-vitest-shard.test.ts": "// exists\n",
      "scripts/ci-test-scope.test.ts": "// exists\n",
      "scripts/ci-quarantine.test.ts": "// exists\n",
      "scripts/documentation-cli.test.ts": "// exists\n",
      "scripts/starter-browser-ci.test.ts": "// exists\n",
    });

    expect(
      findAffectedTests({ changedFiles: ["packages/platform/src/billing/settings-data.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "packages/platform/test/operations/settingsCommand.test.ts", reasons: ["contract-pin"] },
      { path: "scripts/settings-catalogue.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["examples/neutral-store/owned/settings.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "packages/platform/test/operations/settingsCommand.test.ts", reasons: ["contract-pin"] },
      { path: "scripts/packages/distribution-cli-settings.test.ts", reasons: ["contract-pin"] },
      { path: "scripts/starter-browser-ci.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["examples/neutral-store/client/App.tsx"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/starter-browser-ci.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["config/vitest-shard-weights.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/ci-vitest-shard.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["config/ci-postgres-suite-closures.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/ci-test-scope.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["scripts/agent-review-queue-source.mjs"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/public-ci-reuse.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["config/ci-quarantine.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/ci-quarantine.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["config/doc-routing.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/documentation-cli.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["packages/core/release-gates.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/documentation-cli.test.ts", reasons: ["contract-pin"] },
      { path: "scripts/packages/package-size-policy.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["packages/core/docs/guide/how-to/run.md"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/documentation-cli.test.ts", reasons: ["contract-pin"] },
      { path: "scripts/packages/package-size-policy.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["config/openlup-publication-catalog.json"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/oss-published-tree-check.test.ts", reasons: ["contract-pin"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["supabase/migrations/20261123000000_init.sql"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/platform-migration-manifest.test.ts", reasons: ["contract-pin"] },
    ]);
  });

  it("pins a lookup-matrix change to the static lookup-row test", () => {
    const pinned = "packages/platform/test/storefront/testing/storefrontReference.test.ts";
    const dir = createTempRepo({ "scripts/agent-context/evaluate.mjs": "// matrix\n", [pinned]: "// exists\n" });
    expect(
      findAffectedTests({ changedFiles: ["scripts/agent-context/evaluate.mjs"], rootDir: dir }).affectedTests,
    ).toEqual([{ path: pinned, reasons: ["contract-pin"] }]);
  });

  it.each([
    "packages/platform/src/storefront/registry/definition.ts",
    "packages/platform/src/lifecycle/storefrontVerification.ts",
    "packages/platform/src/storefront/testing/scenarios.ts",
  ])("pins %s to the built storefront reference witness", changed => {
    const pinned = "packages/platform/test/storefront/testing/storefrontReference.test.ts";
    const dir = createTempRepo({ [changed]: "// source\n", [pinned]: "// exists\n" });
    expect(findAffectedTests({ changedFiles: [changed], rootDir: dir }).affectedTests)
      .toEqual([{ path: pinned, reasons: ["contract-pin"] }]);
  });

  it("pins canonical SQL and migration documentation to their contract tests", () => {
    const dir = createTempRepo(Object.fromEntries([
      "scripts/platform-migration-manifest.test.ts",
      "scripts/packages/platform-migration-projection.test.ts",
      "scripts/pgtap-parity.test.ts",
      "scripts/sql-admit.test.ts",
      "scripts/documentation-links.test.ts",
      "scripts/reviewed-native-store-forward.test.ts",
    ].map((path) => [path, "// exists\n"])));
    const sql = [
      "scripts/packages/platform-migration-projection.test.ts",
      "scripts/pgtap-parity.test.ts",
      "scripts/platform-migration-manifest.test.ts",
      "scripts/sql-admit.test.ts",
    ].sort();
    for (const path of ["db/platform/migrations/20261123000000_change.sql", "packages/platform/sql/20261123000000_change.sql"]) {
      expect(findAffectedTests({ changedFiles: [path], rootDir: dir }).affectedTests)
        .toEqual(sql.map((test) => ({ path: test, reasons: ["contract-pin"] })));
    }
    const docs = ["scripts/documentation-links.test.ts", "scripts/reviewed-native-store-forward.test.ts"];
    for (const path of ["docs/platform/DATA_AND_MIGRATIONS.md", "docs/platform/migrations/compatible-data-transfer.md"]) {
      expect(findAffectedTests({ changedFiles: [path], rootDir: dir }).affectedTests)
        .toEqual(docs.map((test) => ({ path: test, reasons: ["contract-pin"] })));
    }
  });

  it("pins jobs-catalog.json, openlup CLI jobs commands, and settings-refusals.json", () => {
    const dir = createTempRepo({
      "packages/platform/jobs-catalog.json": "{}\n",
      "packages/platform/settings-refusals.json": "{}\n",
      "packages/platform/src/lifecycle/openlup.mjs": "// cli\n",
      "packages/platform/src/lifecycle/openlup-cli/jobs.mjs": "// jobs cli\n",
      "scripts/jobs-catalogue.test.ts": "// exists\n",
      "packages/platform/test/lifecycle/jobsCli.test.ts": "// exists\n",
      "scripts/packages/distribution-cli-settings.test.ts": "// exists\n",
    });
    expect(findAffectedTests({ changedFiles: ["packages/platform/jobs-catalog.json"], rootDir: dir }).affectedTests).toEqual([
      { path: "packages/platform/test/lifecycle/jobsCli.test.ts", reasons: ["contract-pin"] },
      { path: "scripts/jobs-catalogue.test.ts", reasons: ["contract-pin"] },
    ]);
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/lifecycle/openlup-cli/jobs.mjs"], rootDir: dir }).affectedTests).toEqual([
      { path: "packages/platform/test/lifecycle/jobsCli.test.ts", reasons: ["contract-pin"] },
    ]);
    expect(findAffectedTests({ changedFiles: ["packages/platform/src/lifecycle/openlup.mjs"], rootDir: dir }).affectedTests).toEqual([
      { path: "packages/platform/test/lifecycle/jobsCli.test.ts", reasons: ["contract-pin"] },
    ]);
    expect(findAffectedTests({ changedFiles: ["packages/platform/settings-refusals.json"], rootDir: dir }).affectedTests).toEqual([
      { path: "scripts/packages/distribution-cli-settings.test.ts", reasons: ["contract-pin"] },
    ]);
  });

  it("keeps barrel-imported owning tests at depth 1 while preserving maxDepth raw-hop boundaries", () => {
    const dir = createTempRepo({
      "packages/platform/package.json": JSON.stringify({
        name: "@openlup/platform",
        exports: { "./payments": { import: "./dist/payments/index.js" } },
      }),
      "packages/platform/src/payments/index.ts": 'export { refund } from "./refund.js";\n',
      "packages/platform/src/payments/refund.ts": "export const refund = () => true;\n",
      "packages/platform/src/payments/helper.ts": 'import { refund } from "./refund.js";\nexport const h = refund;\n',
      "src/index.ts": 'export { refund } from "../packages/platform/src/payments/refund.js";\n',
      "src/rootBarrel.test.ts": 'import { refund } from "./index.js";\nexport { refund };\n',
      "tests/postgres/refund.test.ts": 'import { refund } from "@openlup/platform/payments";\nexport { refund };\n',
      "tests/postgres/transitive.test.ts": 'import { h } from "../../packages/platform/src/payments/helper";\nexport { h };\n',
    });
    const res = findAffectedTests({
      changedFiles: ["packages/platform/src/payments/refund.ts"],
      rootDir: dir,
      env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" },
    });
    expect(res.depthByTest).toEqual({
      "src/rootBarrel.test.ts": 1,
      "tests/postgres/refund.test.ts": 1,
      "tests/postgres/transitive.test.ts": 2,
    });
    expect(findAffectedTests({
      changedFiles: ["packages/platform/src/payments/refund.ts"],
      rootDir: dir,
      maxDepth: 1,
      env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" },
    }).affectedTests).toEqual([]);
  });

  it("formats text output with runner-safe vitest commands and separate runner notes", () => {
    const text = formatAffectedTestsText({
      base: "origin/main",
      changedFiles: ["scripts/ci-vitest-shard.mjs"],
      affectedTests: [
        { path: "packages/core/test/bundle.test.ts", reasons: ["direct"] },
        { path: "scripts/ci-vitest-shard.test.ts", reasons: ["import-graph"] },
        { path: "tests/preview/checkout/flow.spec.ts", reasons: ["direct"] },
      ],
    });
    expect(text).toContain("Base ref: origin/main");
    expect(text).toContain("scripts/ci-vitest-shard.test.ts [import-graph]");
    expect(text).toContain("npm test -- scripts/ci-vitest-shard.test.ts");
    expect(text).not.toContain("npm test -- packages/core/test/bundle.test.ts");
    expect(text).toContain("npm --workspace @openlup/core run test:smoke");
    expect(text).toContain("Separate-runner tests (1, not passed to root Vitest):");

    const hostedText = formatAffectedTestsText({
      base: "origin/main",
      changedFiles: ["scripts/ci-vitest-shard.mjs"],
      affectedTests: [{ path: "scripts/ci-vitest-shard.test.ts", reasons: ["import-graph"] }],
      hosted: true,
      vitestArgs: ["-t", "shard"],
    });
    expect(hostedText).toContain("npm run test:hosted -- scripts/ci-vitest-shard.test.ts -t shard");
  });

  it("executes root Vitest directly via process.execPath for local and hosted modes", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawnOk = vi.fn((command: string, args: string[]) => {
      calls.push({ command, args });
      return { status: 0 };
    });

    expect(executeAffectedRootVitest({ rootVitest: [], rootDir: "/repo", spawnImpl: spawnOk })).toBe(0);
    expect(calls).toEqual([]);

    expect(executeAffectedRootVitest({
      rootVitest: ["scripts/a.test.ts"],
      vitestArgs: ["-t", "ok"],
      rootDir: "/repo",
      spawnImpl: spawnOk,
    })).toBe(0);
    expect(calls).toEqual([
      { command: process.execPath, args: [resolve("/repo", "scripts/build-packages-incremental.mjs")] },
      { command: process.execPath, args: [resolve("/repo", "scripts/run-vitest.mjs"), "run", "scripts/a.test.ts", "-t", "ok"] },
    ]);

    calls.length = 0;
    expect(executeAffectedRootVitest({
      rootVitest: ["scripts/a.test.ts"],
      hosted: true,
      vitestArgs: ["--bail=1"],
      rootDir: "/repo",
      spawnImpl: spawnOk,
    })).toBe(0);
    expect(calls).toEqual([
      { command: process.execPath, args: [resolve("/repo", "scripts/test-hosted.mjs"), "scripts/a.test.ts", "--bail=1"] },
    ]);

    const spawnBuildFail = vi.fn(() => ({ status: 2 }));
    expect(executeAffectedRootVitest({
      rootVitest: ["scripts/a.test.ts"],
      rootDir: "/repo",
      spawnImpl: spawnBuildFail,
    })).toBe(2);
    expect(spawnBuildFail).toHaveBeenCalledTimes(1);
  });

  it("resolves real repository reverse imports, #subpath imports, and contract pins", () => {
    const shardResult = findAffectedTests({
      changedFiles: ["scripts/ci-vitest-shard.mjs"],
    });
    expect(shardResult.affectedTests).toContainEqual({
      path: "scripts/ci-vitest-shard.test.ts",
      reasons: ["import-graph", "sibling-test"],
    });

    const subpathResult = findAffectedTests({
      changedFiles: ["server/_lib/publicDeploymentPolicies.ts"],
    });
    expect(subpathResult.runners.rootVitest.length).toBeGreaterThan(0);

    const catalogResult = findAffectedTests({
      changedFiles: ["config/openlup-publication-catalog.json"],
    });
    expect(catalogResult.affectedTests).toContainEqual({
      path: "scripts/oss-published-tree-check.test.ts",
      reasons: ["contract-pin"],
    });

    const closuresResult = findAffectedTests({
      changedFiles: ["config/ci-postgres-suite-closures.json"],
    });
    expect(closuresResult.affectedTests).toContainEqual({
      path: "scripts/ci-test-scope.test.ts",
      reasons: ["contract-pin"],
    });

    const renewalSuiteResult = findAffectedTests({
      changedFiles: ["tests/postgres/renewalOrderDestinationV2.test.ts"],
    });
    expect(renewalSuiteResult.affectedTests).toContainEqual({
      path: "scripts/ci-test-scope.test.ts",
      reasons: ["contract-pin"],
    });
    expect(renewalSuiteResult.affectedTests).toContainEqual({
      path: "tests/postgres/renewalOrderDestinationV2.test.ts",
      reasons: ["direct"],
    });

    const renewalFixtureResult = findAffectedTests({
      changedFiles: ["tests/postgres/renewalOrderDestinationV2.fixture.ts"],
    });
    expect(renewalFixtureResult.affectedTests).toContainEqual({
      path: "scripts/ci-test-scope.test.ts",
      reasons: ["contract-pin"],
    });
    expect(renewalFixtureResult.affectedTests).toContainEqual({
      path: "tests/postgres/renewalOrderDestinationV2.test.ts",
      reasons: ["import-graph"],
    });
  });

  it("pins scripts/ci-test-scope.test.ts for tests/postgres/ and tests/helpers/ changes (excluding inventory) even with includePostgres: false", () => {
    const dir = createTempRepo({
      "scripts/ci-test-scope.test.ts": "// scope test\n",
      "tests/postgres/existing.test.ts": "// existing pg test\n",
      "tests/postgres/sample.fixture.ts": "// fixture\n",
      "tests/postgres/fixtures/setup.sql": "SELECT 1;\n",
      "tests/postgres/worker.mjs": "export const w = 1;\n",
      "tests/postgres/current-installation-inventory.json": "{}\n",
      "tests/helpers/postgresContainer.ts": "export const c = 1;\n",
    });

    expect(
      findAffectedTests({ changedFiles: ["tests/postgres/existing.test.ts"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/ci-test-scope.test.ts", reasons: ["contract-pin"] },
      { path: "tests/postgres/existing.test.ts", reasons: ["direct"] },
    ]);

    expect(
      findAffectedTests({ changedFiles: ["tests/postgres/deleted.test.ts"], rootDir: dir }).affectedTests,
    ).toEqual([
      { path: "scripts/ci-test-scope.test.ts", reasons: ["contract-pin"] },
    ]);

    for (const filePath of [
      "tests/postgres/sample.fixture.ts",
      "tests/postgres/fixtures/setup.sql",
      "tests/postgres/worker.mjs",
      "tests/helpers/postgresContainer.ts",
    ]) {
      expect(
        findAffectedTests({ changedFiles: [filePath], rootDir: dir }).affectedTests,
        filePath,
      ).toEqual([
        { path: "scripts/ci-test-scope.test.ts", reasons: ["contract-pin"] },
      ]);
    }

    expect(
      findAffectedTests({ changedFiles: ["tests/postgres/current-installation-inventory.json"], rootDir: dir }).affectedTests,
    ).toEqual([]);

    expect(
      findAffectedTests({
        changedFiles: ["tests/postgres/existing.test.ts"],
        rootDir: dir,
        includePostgres: false,
      }),
    ).toMatchObject({
      affectedTests: [
        { path: "scripts/ci-test-scope.test.ts", reasons: ["contract-pin"] },
      ],
      runners: {
        rootVitest: ["scripts/ci-test-scope.test.ts"],
        coreVitest: [],
        separate: [],
      },
    });
  });

  it("caches static specifiers on disk, invalidates on (mtimeMs, size) change, respects CI/NO_CACHE bypass, and recovers from corrupt cache", () => {
    const dir = createTempRepo({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "src/feature.test.ts": 'import { a } from "./a";\nexport const x = a;\n',
    });
    mkdirSync(join(dir, ".git"), { recursive: true });
    const cacheFile = join(dir, ".context/scratch/affected-import-cache.json");

    // 1. CI=true uses in-memory cache without writing disk cache, and invalidates on file change;
    //    OPENLUP_PREFLIGHT_NO_CACHE=1 bypasses both caches without writing disk cache.
    expect(
      findAffectedTests({ changedFiles: ["src/a.ts"], rootDir: dir, env: { CI: "true" } }).affectedTests,
    ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
    expect(existsSync(cacheFile)).toBe(false);

    expect(
      findAffectedTests({ changedFiles: ["src/a.ts"], rootDir: dir, env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" } }).affectedTests,
    ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
    expect(existsSync(cacheFile)).toBe(false);

    // 2. Local run populates the disk cache.
    expect(
      findAffectedTests({ changedFiles: ["src/a.ts"], rootDir: dir, env: {} }).affectedTests,
    ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
    expect(existsSync(cacheFile)).toBe(true);
    const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as {
      schemaVersion: number;
      files: Record<string, { mtimeMs: number; size: number; specifiers: string[] }>;
    };
    expect(cached.schemaVersion).toBe(2);
    expect(cached.files["src/feature.test.ts"]?.specifiers).toEqual(["./a"]);

    // 3. Cache hit serves cached specifiers when (mtimeMs, size) match; bypass ignores stale cache.
    cached.files["src/feature.test.ts"]!.specifiers = ["./b"];
    writeFileSync(cacheFile, JSON.stringify(cached), "utf8");
    expect(
      findAffectedTests({ changedFiles: ["src/b.ts"], rootDir: dir, env: {} }).affectedTests,
    ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
    expect(
      findAffectedTests({ changedFiles: ["src/b.ts"], rootDir: dir, env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" } }).affectedTests,
    ).toEqual([]);

    // 4. Updating the file invalidates the entry and re-extracts specifiers.
    writeFileSync(join(dir, "src/feature.test.ts"), 'import { a } from "./a";\nimport { b } from "./b";\nexport const x = a + b;\n', "utf8");
    expect(
      findAffectedTests({ changedFiles: ["src/a.ts"], rootDir: dir, env: {} }).affectedTests,
    ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
    const refreshed = JSON.parse(readFileSync(cacheFile, "utf8")) as {
      files: Record<string, { specifiers: string[] }>;
    };
    expect(refreshed.files["src/feature.test.ts"]?.specifiers).toEqual(["./a", "./b"]);

    // 5. Corrupt JSON, array files, legacy schemaVersion 1, and mismatched schemaVersion recover cleanly.
    for (const badPayload of [
      "{not-valid-json",
      JSON.stringify({ schemaVersion: 2, files: [] }),
      JSON.stringify({ schemaVersion: 1, files: { "src/feature.test.ts": { mtimeMs: 0, size: 0, specifiers: [] } } }),
      JSON.stringify({ schemaVersion: 99, files: { "src/feature.test.ts": { mtimeMs: 0, size: 0, specifiers: [] } } }),
    ]) {
      writeFileSync(cacheFile, badPayload, "utf8");
      expect(
        findAffectedTests({ changedFiles: ["src/b.ts"], rootDir: dir, env: {} }).affectedTests,
      ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
      const recovered = JSON.parse(readFileSync(cacheFile, "utf8")) as {
        schemaVersion: number;
        files: Record<string, { specifiers: string[] }>;
      };
      expect(recovered.schemaVersion).toBe(2);
      expect(recovered.files["src/feature.test.ts"]?.specifiers).toEqual(["./a", "./b"]);
    }

    // 6. CI=true invalidates its in-memory cache when (mtimeMs, size) changes without touching disk.
    rmSync(cacheFile, { force: true });
    writeFileSync(join(dir, "src/feature.test.ts"), 'import { b } from "./b";\nexport const x = b;\n', "utf8");
    expect(
      findAffectedTests({ changedFiles: ["src/b.ts"], rootDir: dir, env: { CI: "true" } }).affectedTests,
    ).toEqual([{ path: "src/feature.test.ts", reasons: ["import-graph"] }]);
    expect(
      findAffectedTests({ changedFiles: ["src/a.ts"], rootDir: dir, env: { CI: "true" } }).affectedTests,
    ).toEqual([]);
    expect(existsSync(cacheFile)).toBe(false);
  });

  it("reports per-file fan-out culprits and minimum reverse-import depths", () => {
    const dir = createTempRepo({
      "src/hub.ts": "export const hub = 1;\n",
      "src/mid.ts": 'import { hub } from "./hub";\nexport const mid = hub + 1;\n',
      "src/leaf.ts": "export const leaf = 2;\n",
      "src/hub.test.ts": 'import { hub } from "./hub";\nexport const x = hub;\n',
      "tests/postgres/hubPg.test.ts": 'import { mid } from "../../src/mid";\nexport const y = mid;\n',
      "src/leaf.test.ts": 'import { leaf } from "./leaf";\nexport const z = leaf;\n',
    });
    const result = findAffectedTests({
      changedFiles: ["src/hub.ts", "src/leaf.ts"],
      rootDir: dir,
      env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" },
    });
    expect(result.culprits).toEqual([
      { path: "src/hub.ts", testCount: 2, postgresCount: 1 },
      { path: "src/leaf.ts", testCount: 1, postgresCount: 0 },
    ]);
    expect(result.depthByTest).toEqual({
      "src/hub.test.ts": 1,
      "src/leaf.test.ts": 1,
      "tests/postgres/hubPg.test.ts": 2,
    });
  });
});
