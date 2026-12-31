import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { ESLint, type Linter } from "eslint";
import { afterEach, describe, expect, it, vi } from "vitest";

// eslint.config.js reads the root package.json `imports` map to find the aliases
// that resolve into infra code, which domain code may not import. Node also
// allows a condition object as a target; these tests load the real config with
// such a map in place of the committed one.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifestPath = join(root, "package.json");
const domainFile = join(root, "src/domains/example/usesAlias.ts");

type ReadFileSync = typeof import("node:fs").readFileSync;

const linters = new WeakMap<Linter.Config[], ESLint>();

function linterFor(config: Linter.Config[]): ESLint {
  let linter = linters.get(config);
  if (!linter) {
    linter = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig: config });
    linters.set(config, linter);
  }
  return linter;
}

async function loadConfig(imports?: Record<string, unknown>): Promise<Linter.Config[]> {
  vi.resetModules();
  vi.doMock("node:fs", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const readFileSync = ((file: Parameters<ReadFileSync>[0], ...rest: unknown[]) => {
      if (imports !== undefined && typeof file === "string" && resolve(file) === manifestPath) {
        return JSON.stringify({ ...JSON.parse(actual.readFileSync(manifestPath, "utf8")), imports });
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as ReadFileSync;
    return { ...actual, default: { ...actual, readFileSync }, readFileSync };
  });
  const full = (await import("../../eslint.config.js")).default as Linter.Config[];
  // Virtual boundary tests lint non-existent paths; strip project-bound type-aware blocks here.
  return full.filter((entry) => !(entry.languageOptions && typeof entry.languageOptions === "object"
    && "parserOptions" in entry.languageOptions && entry.languageOptions.parserOptions
    && typeof entry.languageOptions.parserOptions === "object" && "project" in entry.languageOptions.parserOptions));
}

async function restrictedImports(config: Linter.Config[], specifier: string): Promise<string[]> {
  return await boundaryMessages(config, `import value from ${JSON.stringify(specifier)};\nexport { value };\n`, domainFile);
}

async function boundaryMessages(config: Linter.Config[], source: string, filename: string): Promise<string[]> {
  const messages = (await linterFor(config).lintText(source, { filePath: resolve(root, filename), warnIgnored: true }))[0]!.messages;
  // A parse failure or unmatched config is not proof that a boundary refused.
  expect(messages.filter(({ fatal, ruleId }) => fatal || ruleId === null)).toEqual([]);
  return messages
    .filter(({ ruleId }) => ruleId === "no-restricted-imports" || ruleId === "no-restricted-syntax" || ruleId === "openlup/import-boundaries")
    .map(({ message }) => message);
}

function loadSources(specifier: string, extension: string, allSyntax = true): string[] {
  const quoted = JSON.stringify(specifier);
  // Path/depth tables test rule selection; the syntax tables below exercise
  // every loader form once per rule family, instead of multiplying both axes.
  if (!allSyntax) return [extension === "cjs"
    ? `const value = require(${quoted});`
    : `import value from ${quoted};`];
  const sources = [
    `const value = import(${quoted});`,
    `const value = import(\`${specifier}\`);`,
    `const value = require(${quoted});`,
    `const value = require(\`${specifier}\`);`,
    `const value = module.require(${quoted});`,
    `const value = module.require(\`${specifier}\`);`,
    `const value = require(${quoted}).createClient();`,
  ];
  if (extension !== "cjs") sources.push(
    `import value from ${quoted};`,
    `import { value } from ${quoted};`,
    `import * as value from ${quoted};`,
    `import ${quoted};`,
    `export { value } from ${quoted};`,
    `export * from ${quoted};`,
    `export * as value from ${quoted};`,
  );
  if (extension === "ts" || extension === "tsx") sources.push(
    `import type { Value } from ${quoted};`,
    `import { type Value } from ${quoted};`,
    `export type { Value } from ${quoted};`,
    `type Value = import(${quoted}).Value;`,
    `import value = require(${quoted});`,
  );
  return sources;
}

const managedProvider = `${String.fromCharCode(64)}supabase/supabase-js`;
const cardProvider = ["str", "ipe"].join("");
const portablePackages = ["core", "ui"];
const sourceExtensions = ["ts", "tsx", "js", "mjs", "cjs"];

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
});

describe("eslint import-map boundary", { timeout: 60_000 }, () => {
  it("keeps string targets: an alias into infra code is refused in domain code", async () => {
    const config = await loadConfig({
      "#plain-infra": "./server/adapters/example.ts",
      "#plain-neutral": "./src/lib/example.ts",
    });
    expect(await restrictedImports(config, "#plain-infra")).toEqual([expect.stringContaining("Domain code must not import")]);
    expect(await restrictedImports(config, "#plain-neutral")).toEqual([]);
  });

  it("loads conditional and fallback-array targets and refuses an alias any of whose targets reaches infra", async () => {
    const config = await loadConfig({
      "#overlay-infra": { "deployment-overlay": "./server/runtime/overlay.ts", default: "./src/lib/example.ts" },
      "#nested-infra": { node: { "deployment-overlay": "./server/bff/nested.ts", default: "./src/lib/nested.ts" }, default: "./src/lib/nested.ts" },
      "#overlay-neutral": { "deployment-overlay": "./src/lib/overlay.ts", default: "./src/lib/example.ts" },
      "#plain-infra": "./server/adapters/example.ts",
      "#array-infra": ["./src/lib/fallback.ts", "./server/adapters/fallback.ts"],
      "#condition-array-infra": { "deployment-overlay": ["./src/lib/overlay.ts", "./server/infra/overlay.ts"], default: "./src/lib/example.ts" },
      "#array-neutral": ["./src/lib/first.ts", "./src/lib/second.ts"],
    });
    for (const alias of ["#overlay-infra", "#nested-infra", "#plain-infra", "#array-infra", "#condition-array-infra"]) {
      expect(await restrictedImports(config, alias)).toEqual([expect.stringContaining("Domain code must not import")]);
    }
    expect(await restrictedImports(config, "#overlay-neutral")).toEqual([]);
    expect(await restrictedImports(config, "#array-neutral")).toEqual([]);
  });

  it("still applies the committed import map", async () => {
    const config = await loadConfig();
    expect(await restrictedImports(config, "#tester-program-email-binding")).toEqual([expect.stringContaining("Domain code must not import")]);
    expect(await restrictedImports(config, "#deployment-analytics")).toEqual([]);
  });
});

describe("eslint portable package boundaries", { timeout: 60_000 }, () => {
  it.each(sourceExtensions)("checks every load syntax against each owning package rule in %s", async extension => {
    const config = await loadConfig();
    for (const pkg of ["outbox", "platform"]) {
      const filename = `packages/${pkg}/src/usesKernel.${extension}`;
      for (const source of loadSources("@openlup/core/readiness", extension))
        expect(await boundaryMessages(config, source, filename)).toEqual([]);
      for (const source of loadSources("@openlup/core/not-exported", extension))
        expect(await boundaryMessages(config, source, filename))
          .toContainEqual(expect.stringContaining("Import a workspace package only through a subpath"));
      for (const source of loadSources("../../../outside", extension))
        expect(await boundaryMessages(config, source, filename))
          .toContainEqual(expect.stringContaining(`A file under packages/${pkg} stays package-local`));
    }
    for (const source of loadSources("pg", extension))
      expect(await boundaryMessages(config, source, `packages/outbox/src/usesProvider.${extension}`))
        .toContainEqual(expect.stringContaining("Portable package source must not import provider SDKs"));
  });
  it("rejects every existing provider family in both portable source trees", async () => {
    const config = await loadConfig();
    for (const pkg of portablePackages) for (const specifier of [
      cardProvider, `${cardProvider}/subpath`, "pg", "openai", `@${cardProvider}/${cardProvider}-js`,
      managedProvider, "@vercel/blob", "@modelcontextprotocol/sdk",
    ]) {
      expect(await boundaryMessages(config, `import value from ${JSON.stringify(specifier)};`, `packages/${pkg}/src/usesProvider.ts`))
        .toEqual([expect.stringContaining("Portable package source must not import provider SDKs")]);
    }
  });

  it.each(sourceExtensions)("refuses ordinary provider imports and loads in %s source", async (extension) => {
    const config = await loadConfig();
    for (const pkg of portablePackages) for (const specifier of [managedProvider, "@vercel/blob"]) {
      for (const source of loadSources(specifier, extension)) {
        expect(await boundaryMessages(config, source, `packages/${pkg}/src/nested/usesProvider.${extension}`))
          .toEqual([expect.stringContaining("Portable package source must not import provider SDKs")]);
      }
    }
  });

  it("keeps provider composition in adapters, package tools, tests and existing fixture names", async () => {
    const config = await loadConfig();
    const files = [
      "server/adapters/example.ts",
      "src/checkout/adapters/example.tsx",
      "server/runtime/example.ts",
      "src/domains/example/example.test.ts",
      "server/domains/example/example.testFixtures.ts",
      ...portablePackages.flatMap((pkg) => [
        `packages/${pkg}/test/compose.ts`,
        `packages/${pkg}/smoke/compose.ts`,
        `packages/${pkg}/scripts/compose.mjs`,
        `packages/${pkg}/src/nested/example.testFixtures.ts`,
        ...sourceExtensions.map((extension) => `packages/${pkg}/src/nested/example.test.${extension}`),
      ]),
    ];
    for (const filename of files) for (const specifier of [managedProvider, "@vercel/blob"]) {
      const extension = filename.split(".").at(-1)!;
      for (const source of loadSources(specifier, extension)) {
        expect(await boundaryMessages(config, source, filename)).toEqual([]);
      }
    }
  });

  it("keeps literal CommonJS under the existing domain and public package export boundaries", async () => {
    const config = await loadConfig();
    for (const source of [
      'const value = require("@vercel/blob");',
      'const value = module.require(`@vercel/blob`);',
    ]) expect(await boundaryMessages(config, source, "server/domains/example/usesProvider.cjs"))
      .toEqual([expect.stringContaining("Domain code must not import")]);
    for (const source of [
      'const value = require("@openlup/core/src/payment/index.ts");',
      'const value = module.require(`../../packages/core/src/payment/index.ts`);',
    ]) expect(await boundaryMessages(config, source, "server/adapters/example.cjs"))
      .toEqual([expect.stringContaining("Import a workspace package only through a subpath")]);
    expect(await boundaryMessages(config, 'const value = require("@openlup/core/payment");', "server/adapters/example.cjs"))
      .toEqual([]);
  });

  it.each(portablePackages)("retains %s package isolation through depth-specific and fallback configs", async (pkg) => {
    const config = await loadConfig();
    for (const depth of [0, 1, 2, 12, 13]) {
      const directory = depth === 0 ? "" : `src/${"nested/".repeat(depth - 1)}`;
      const filename = `packages/${pkg}/${directory}usesPort.ts`;
      const outside = `${"../".repeat(depth + 1)}outside`;
      for (const source of [
        `import value from "${outside}";`,
        `const value = import(\`${outside}\`);`,
        `const value = module.require("${outside}");`,
      ]) expect(await boundaryMessages(config, source, filename))
        .toEqual([expect.stringContaining(`A file under packages/${pkg} imports nothing outside that directory`)]);

      expect(await boundaryMessages(config, 'import value from "./internal";', filename)).toEqual([]);
      const parent = `${"../".repeat(Math.max(depth, 1))}internal`;
      expect(await boundaryMessages(config, `import value from "${parent}";`, filename))
        .toEqual(depth === 0 || depth > 12
          ? [expect.stringContaining(`A file under packages/${pkg} imports nothing outside that directory`)]
          : []);
      if (depth > 0) {
        expect(await boundaryMessages(config, 'import value from "@vercel/blob";', filename))
          .toEqual([expect.stringContaining("Portable package source must not import provider SDKs")]);
      }
    }
  });

  it("keeps package path restrictions in production, fixture and outside-src composition", async () => {
    const config = await loadConfig();
    for (const pkg of portablePackages) for (const file of ["src/usesPort.ts", "src/example.test.ts", "src/example.testFixtures.ts", "test/compose.ts", "scripts/compose.mjs"]) {
      const filename = `packages/${pkg}/${file}`;
      const otherPackage = pkg === "core" ? "ui" : "core";
      for (const specifier of ["../../outside", "/outside", "@/outside", "#outside", `@openlup/${otherPackage}`]) {
        for (const source of [`import value from "${specifier}";`, `const value = require(\`${specifier}\`);`]) {
          expect(await boundaryMessages(config, source, filename))
            .toContainEqual(expect.stringContaining(`A file under packages/${pkg} imports nothing outside that directory`));
        }
      }
    }
  });

  it("permits neutral dependencies, internal code and ordinary provider-valued data", async () => {
    const config = await loadConfig();
    for (const pkg of portablePackages) for (const extension of sourceExtensions) {
      const filename = `packages/${pkg}/src/nested/usesPort.${extension}`;
      for (const specifier of ["zod", "./internal", "../ports", `${cardProvider}-helper`, "@vercel-like/sdk"]) {
        for (const source of loadSources(specifier, extension)) expect(await boundaryMessages(config, source, filename)).toEqual([]);
      }
      expect(await boundaryMessages(config, 'const providerLabel = "@vercel/blob";', filename)).toEqual([]);
      expect(await boundaryMessages(config, 'const value = registry.require("@vercel/blob");', filename)).toEqual([]);
    }
  });
  it.each(sourceExtensions.flatMap((extension) => [0, 1, 4, 12, 13].map((depth) => ({ extension, depth }))))(
    "permits only exact public core exports from outbox in $extension at depth $depth",
    async ({ extension, depth }) => {
      const config=await loadConfig();
      const filename=`packages/outbox/src/${"nested/".repeat(depth)}usesKernel.${extension}`;
      for(const specifier of ["@openlup/core/outbox","@openlup/core/readiness","@openlup/core/platform-runtime","@openlup/core/standard-schema"]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename)).toEqual([]);
      }
      for(const specifier of ["@openlup/core/src/readiness","@openlup/core/dist/readiness/index.js","@openlup/core/not-exported","@openlup/core"]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename))
          .toContainEqual(expect.stringContaining("Import a workspace package only through a subpath"));
      }
      for(const specifier of ["@openlup/ui","@openlup/unknown","/outside","@/outside","#outside",`${"../".repeat(depth+3)}outside`]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename))
          .toContainEqual(expect.stringContaining("A file under packages/outbox stays package-local"));
      }
      for(const specifier of [managedProvider,cardProvider,"pg","openai","@vercel/blob"]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename))
          .toContainEqual(expect.stringContaining("Portable package source must not import provider SDKs"));
      }
      if (depth === 0) for(const pkg of portablePackages)for(const source of loadSources("@openlup/outbox","ts"))
        expect(await boundaryMessages(config,source,`packages/${pkg}/src/usesOutbox.ts`))
          .toContainEqual(expect.stringContaining(`A file under packages/${pkg} imports nothing outside that directory`));
    });

  it.each(sourceExtensions.flatMap((extension) => [0, 1, 4, 12, 13].map((depth) => ({ extension, depth }))))(
    "permits only exact public core exports from platform in $extension at depth $depth",
    async ({ extension, depth }) => {
      const config=await loadConfig();
      const filename=`packages/platform/src/${"nested/".repeat(depth)}usesKernel.${extension}`;
      for(const specifier of ["@openlup/core/outbox","@openlup/core/readiness","@openlup/core/platform-runtime","@openlup/core/standard-schema"]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename)).toEqual([]);
      }
      for(const specifier of ["@openlup/core/src/readiness","@openlup/core/dist/readiness/index.js","@openlup/core/not-exported","@openlup/core"]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename))
          .toContainEqual(expect.stringContaining("Import a workspace package only through a subpath"));
      }
      for(const specifier of ["@openlup/ui","@openlup/outbox","@openlup/unknown","/outside","@/outside","#outside",`${"../".repeat(depth+3)}outside`]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename))
          .toContainEqual(expect.stringContaining("A file under packages/platform stays package-local"));
      }
      // The platform adapters own their provider clients, so the portable-source SDK rule does not apply.
      for(const specifier of ["pg","@vercel/blob"]){
        for(const source of loadSources(specifier,extension,false))expect(await boundaryMessages(config,source,filename)).toEqual([]);
      }
      if (depth === 0) for(const pkg of portablePackages)for(const source of loadSources("@openlup/platform/http","ts"))
        expect(await boundaryMessages(config,source,`packages/${pkg}/src/usesPlatform.ts`))
          .toContainEqual(expect.stringContaining(`A file under packages/${pkg} imports nothing outside that directory`));
    });

  it("validates declared workspace exports inside package-local imports too",async()=>{
    const config=await loadConfig();
    for(const pkg of ["core","ui","outbox","platform"]){
      const filename=`packages/${pkg}/src/usesPrivate.ts`;
      for(const source of loadSources(`@openlup/${pkg}/src/private`,"ts"))
        expect(await boundaryMessages(config,source,filename))
          .toContainEqual(expect.stringContaining("Import a workspace package only through a subpath"));
    }
  });

});

describe("eslint platform module boundaries", { timeout: 60_000 }, () => {
  const platformSource = join(root, "packages/platform/src");
  const typeOnlyForm = /^(?:import type |import \{ type |export type |type Value = import\()/;

  async function moduleMessages(config: Linter.Config[], source: string, filename: string): Promise<string[]> {
    const messages = (await linterFor(config).lintText(source, { filePath: resolve(root, filename), warnIgnored: true }))[0]!.messages;
    expect(messages.filter(({ fatal, ruleId }) => fatal || ruleId === null)).toEqual([]);
    return messages
      .filter(({ ruleId }) => ["no-restricted-imports", "no-restricted-syntax", "@typescript-eslint/no-restricted-imports", "openlup/import-boundaries"].includes(ruleId!))
      .map(({ message }) => message);
  }

  it.each(sourceExtensions)("checks contracts loader syntax independently of path spelling in %s", async extension => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph, platformModuleRules } = await import("../../eslint.config.js");
    const contractsConfig = [...config, ...platformModuleRules({ name: "@openlup/platform", directory: "platform" }, "composition", {
      ...graph, composition: { ...graph.composition, contracts: true },
    })] as Linter.Config[];
    const filename = `packages/platform/src/composition/contracts/usesContracts.${extension}`;
    const refusal = expect.stringContaining('packages/platform module "composition" contracts import only');
    for (const specifier of ["./own.js", "@openlup/core/platform-runtime", "../server.js", "pg"]) {
      for (const source of loadSources(specifier, extension)) {
        const messages = await moduleMessages(contractsConfig, source, filename);
        const requireHandle = source.startsWith("const value = require(") || source.startsWith("const value = module.require(");
        if ((specifier === "./own.js" || specifier === "@openlup/core/platform-runtime") && !requireHandle)
          expect(messages).toEqual([]);
        else expect(messages).toContainEqual(refusal);
      }
    }
  });

  it.each(sourceExtensions)("checks module value and type edges for every load syntax in %s", async extension => {
    const config = await loadConfig();
    for (const [module, specifier, permission] of [
      ["composition", "../data/index.js", "value"],
      ["kernel", "../data/index.js", "refused"],
      ["http", "../bff/index.js", "type"],
      ["kernel", "@openlup/platform/composition", "refused"],
    ]) {
      for (const source of loadSources(specifier!, extension)) {
        const messages = await moduleMessages(config, source, `packages/platform/src/${module}/usesModule.${extension}`);
        if (permission === "value" || permission === "type" && typeOnlyForm.test(source)) expect(messages).toEqual([]);
        else expect(messages).toContainEqual(expect.stringContaining(`packages/platform module "${module}"`));
      }
    }
  });

  it.each(sourceExtensions)("isolates a declared contracts sub-entry in %s (negative plants)", async (extension) => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph, platformModuleRules } = await import("../../eslint.config.js");
    const syntheticGraph = { ...graph, composition: { ...graph.composition, contracts: true } };
    const contractsConfig = [...config, ...platformModuleRules({ name: "@openlup/platform", directory: "platform" }, "composition", syntheticGraph)] as Linter.Config[];
    const refusal = expect.stringContaining('packages/platform module "composition" contracts import only');
    for (const depth of [0, 2, 11]) {
      const filename = `packages/platform/src/composition/contracts/${"nested/".repeat(depth)}usesContracts.${extension}`;
      const up = "../".repeat(depth + 1);
      for (const specifier of ["./own.js", "./nested/own.js", "@openlup/core/platform-runtime", ...(depth === 2 ? ["../own.js", "../../own.js"] : [])]) {
        for (const source of loadSources(specifier, extension, false)) {
          const messages = await moduleMessages(contractsConfig, source, filename);
          if (source.startsWith("const value = require(") || source.startsWith("const value = module.require(")) expect(messages).toContainEqual(refusal);
          else expect(messages).toEqual([]);
        }
      }
      for (const specifier of [
        `${up}index.js`, `${up}server.js`, `${up}../data/index.js`, `${up}../http/index.js`,
        `${up}contracts/../server.js`, "./bridge.testFixtures.js", "./bridge.test.js", "././own.js", "./nested/../own.js",
        "./helper.mjs", "./helper.cjs", "./helper.mts", "./helper.cts", "./helper.ts", "./helper.tsx", "./helper.json", "./helper",
        "./%2e%2e/server.js", "./..\\server.js", "./own.js?server", "node:fs", "pg", managedProvider, "zod", "some-new-sdk",
        "@openlup/platform/composition/contracts", "@openlup/core", "@openlup/core/src/private", "@openlup/core/platform-runtime/extra",
        "@OpenLup/core/platform-runtime", "/composition/contracts/index.js", "file:///composition/contracts/index.js", "#alias", "@/alias",
        ...(depth === 11 ? ["../own.js"] : []),
      ]) {
        for (const source of loadSources(specifier, extension, false)) expect(await moduleMessages(contractsConfig, source, filename)).toContainEqual(refusal);
      }
      for (const target of ["target", '"p" + "g"', "`./${target}.js`", "42", "null"]) {
        for (const source of [
          `import(${target});`, `require(${target});`, `module.require(${target});`,
          `globalThis.require(${target});`, `process.mainModule.require(${target});`, `module["require"](${target});`, `registry["require"](${target});`,
        ]) expect(await moduleMessages(contractsConfig, source, filename)).toContainEqual(refusal);
      }
      for (const source of ["require();", "module.require();", "require(...targets);"]) {
        expect(await moduleMessages(contractsConfig, source, filename)).toContainEqual(refusal);
      }
      // No graph declaration admits even an otherwise safe contracts import.
      for (const source of loadSources("./own.js", extension)) {
        expect(await moduleMessages(config, source, filename)).toContainEqual(expect.stringContaining("has no declared contracts entry"));
      }
    }
    for (const contracts of [false, "contracts", ["contracts", "client"]]) {
      expect(() => platformModuleRules({ name: "@openlup/platform", directory: "platform" }, "composition", {
        ...graph, composition: { ...graph.composition, contracts },
      })).toThrow("contracts must be true or omitted");
    }
  });

  it("refuses ambient loader identifiers in contracts values and types (negative plants)", async () => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph, platformModuleRules } = await import("../../eslint.config.js");
    const syntheticGraph = { ...graph, composition: { ...graph.composition, contracts: true } };
    const contractsConfig = [...config, ...platformModuleRules({ name: "@openlup/platform", directory: "platform" }, "composition", syntheticGraph)] as Linter.Config[];
    for (const depth of [0, 2, 11]) {
      const filename = `packages/platform/src/composition/contracts/${"nested/".repeat(depth)}usesHandle.ts`;
      for (const identifier of ["require", "module", "exports", "process", "globalThis", "global", "__dirname", "__filename", "Buffer"]) {
        for (const source of [`const value = ${identifier};`, `type Value = typeof ${identifier};`, `type Value = ${identifier};`]) {
          expect(await moduleMessages(contractsConfig, source, filename), source)
            .toContainEqual(expect.stringContaining("Contracts must not reference ambient loader identifiers"));
        }
      }
      for (const source of ["import.meta;", "const value = import.meta.url;"]) {
        expect(await moduleMessages(contractsConfig, source, filename), source)
          .toContainEqual(expect.stringContaining("Contracts must not reference ambient loader identifiers"));
      }
    }
  });

  it.each([
    'require!("pg");',
    '(require as any)("pg");',
    '(<any>require)("pg");',
    'module.require!("pg");',
    '(module.require as any)("pg");',
    '(0, require)("pg");',
    'process.getBuiltinModule("node:fs");',
    'process.getBuiltinModule("node:module").createRequire(import.meta.url)("pg");',
  ])("refuses a wrapped or builtin contracts loader: %s (negative plant)", async (source) => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph, platformModuleRules } = await import("../../eslint.config.js");
    const syntheticGraph = { ...graph, composition: { ...graph.composition, contracts: true } };
    const contractsConfig = [...config, ...platformModuleRules({ name: "@openlup/platform", directory: "platform" }, "composition", syntheticGraph)] as Linter.Config[];
    expect(await moduleMessages(contractsConfig, source, "packages/platform/src/composition/contracts/usesLoader.ts"))
      .toContainEqual(expect.stringContaining("Contracts must not reference ambient loader identifiers"));
  });

  it("permits browser-safe contracts types, validators, pure functions and allowed imports (positive plant)", async () => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph, platformModuleRules } = await import("../../eslint.config.js");
    const syntheticGraph = { ...graph, composition: { ...graph.composition, contracts: true } };
    const contractsConfig = [...config, ...platformModuleRules({ name: "@openlup/platform", directory: "platform" }, "composition", syntheticGraph)] as Linter.Config[];
    const source = `
      import type { OwnValue } from "./own.js";
      import { validate } from "./validator.js";
      export type { PlatformSettings } from "@openlup/core/platform-runtime";
      export type Contract = { value: OwnValue };
      const schema = { parse(value: unknown): string {
        if (typeof value !== "string") throw new Error("Expected a string");
        return value.trim();
      } };
      export function normalize(value: unknown): string { return validate(schema.parse(value)); }
      export const loadOwn = () => import("./own.js");
    `;
    expect(await moduleMessages(contractsConfig, source, "packages/platform/src/composition/contracts/index.ts")).toEqual([]);
  });

  it("declares exactly the package's module directories, each edge to another declared module", async () => {
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js") as unknown as {
      PLATFORM_MODULE_GRAPH: Record<string, { values: string[]; types: string[]; internal?: true }>;
    };
    const entries = readdirSync(platformSource, { withFileTypes: true }).filter((entry) => entry.name !== "_internal");
    expect(entries.filter((entry) => !entry.isDirectory()).map(({ name }) => name)).toEqual([]);
    const internalEntries = Object.keys(graph).filter((entry) => graph[entry]!.internal === true);
    for (const entry of internalEntries) {
      expect(entry).toMatch(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/);
      expect(entries.some(({ name }) => name === entry.split("/")[0])).toBe(true);
      expect(existsSync(join(platformSource, entry, "index.ts"))).toBe(true);
    }
    expect(Object.keys(graph).sort()).toEqual([...entries.map(({ name }) => name), ...internalEntries, "commerce/server", "marketing/server", "operations/server", "risk/server", "company-identity/server", "channels/server", "catalog/testing", "storefront/testing"].sort());
    for (const [module, { values, types }] of Object.entries(graph)) {
      for (const target of [...values, ...types]) {
        const [owner, ...entry] = target.split("/");
        expect(Object.keys(graph)).toContain(owner);
        expect(owner).not.toBe(module);
        if (entry.length && graph[target]?.internal !== true) {
          expect(entry).toHaveLength(1);
          expect(["contracts", "server"]).toContain(entry[0]);
          expect(Reflect.get(graph[owner!]!, entry[0]!)).toBe(true);
        }
      }
      expect([...values, ...types]).not.toContain(module);
      expect(values.filter((target) => types.includes(target))).toEqual([]);
    }
  });

  it.each(sourceExtensions)(
    "admits own files and declared entries and refuses every other module path in %s at every supported depth",
    async (extension) => {
      const config = await loadConfig();
      // These depth cases read the same immutable config; keep every input and assertion.
      for (const depth of [0, 1, 10]) {
        const file = (module: string) => `packages/platform/src/${module}/${"nested/".repeat(depth)}usesModule.${extension}`;
        const up = "../".repeat(depth + 1);
        const refusal = (module: string) => expect.stringContaining(`packages/platform module "${module}"`);
        const admitted = async (module: string, specifier: string, onlyTypes = false) => {
          for (const source of loadSources(specifier, extension, onlyTypes)) {
            const messages = await moduleMessages(config, source, file(module));
            if (!onlyTypes || typeOnlyForm.test(source)) expect(messages).toEqual([]);
            else expect(messages).toContainEqual(refusal(module));
          }
        };
        const refused = async (module: string, specifier: string) => {
          for (const source of loadSources(specifier, extension, false)) expect(await moduleMessages(config, source, file(module))).toContainEqual(refusal(module));
        };

        // Own internals, from the module's files and through the source root.
        for (const specifier of ["./own.js", `${up}composition/own.js`, ...(depth > 0 ? ["../own.js"] : [])]) await admitted("composition", specifier);
        // Declared value edges through the target's entry.
        await admitted("composition", `${up}data/index.js`);
        await admitted("communications", `${up}data/index.js`);
        await admitted("communications", `${up}identity/index.js`);
        await admitted("communications", `${up}http/index.js`, true);
        await refused("communications", `${up}data/postgresGateway.js`);
        await refused("communications", `${up}bff/index.js`);
        await admitted("identity", `${up}bff/index.js`);
        await admitted("identity", `${up}data/index.js`);
        await admitted("identity", `${up}kernel/index.js`);
        await admitted("identity", `${up}http/index.js`, true);
        await refused("identity", `${up}data/postgresGateway.js`);
        await refused("identity", `${up}composition/index.js`);
        await refused("identity", `${up}scheduler/index.js`);
        await admitted("bff", `${up}kernel/index.js`);
        // A types edge admits type-only imports; any load that brings in a value is refused.
        await admitted("http", `${up}bff/index.js`, true);
        await admitted("job-ledger", `${up}data/index.js`, true);
        // Deep imports into a neighbour, even along a declared edge.
        for (const specifier of [`${up}data/postgresGateway.js`, `${up}data/index.ts`, `${up}data/index`, `${up}data`, `${up}data/`]) await refused("composition", specifier);
        await refused("http", `${up}bff/dispatch.js`);
        // Undeclared directions, even through the target's public entry.
        await refused("kernel", `${up}composition/index.js`);
        await refused("data", `${up}blob/index.js`);
        await refused("scheduler", `${up}bff/index.js`);
        await refused("migrations", `${up}kernel/index.js`);
        await refused("blob", `${up}data/index.js`);
        // Escapes around the relative entry: package self-reference, URL, unnormalized or out-of-source paths.
        for (const specifier of [
          "@openlup/platform/composition", "@openlup/platform", "file:///packages/platform/src/composition/index.js",
          `${up}kernel/../composition/index.js`, `./x/../${up}composition/index.js`, `${up}./composition/index.js`,
          `${up}../src/composition/index.js`, `././${up}composition/index.js`, `./.x/../${up}composition/index.js`,
          `${up}kernel/.x/../../composition/index.js`, `./..\\composition\\index.js`, `./%2e%2e/composition/index.js`,
          `${up}kernel//../composition/index.js`, `.//${up}composition/index.js`,
          ...["\t", "\n", "\r"].flatMap((control) => [`${up}kernel/${control}../composition/index.js`, `./${control}${up}composition/index.js`]),
          "\tfile:///packages/platform/src/composition/index.js", " file:///packages/platform/src/composition/index.js",
          // A dependency without an exports map resolves a climb in its subpath back into this tree.
          "accepts/../../packages/platform/src/composition/index.js", "zod/../../packages/platform/src/data/postgresGateway.js",
          "accepts/./index.js", "accepts//index.js", "accepts/", "accepts/%2e%2e/index.js", "node:fs/../index.js",
          // A case-insensitive file system resolves another spelling of the scope to the workspace links.
          "@OpenLup/platform/composition", "@OPENLUP/platform", "@openLup/core/platform-runtime",
          // Test and fixture files are outside these rules, so a production file may not relay through one.
          "./bridge.testFixtures.js", "./bridge.test.js", `${up}kernel/bridge.testFixtures.ts`,
        ]) await refused("kernel", specifier);
        // Ordinary package and built-in specifiers stay admitted.
        for (const specifier of ["pg", "zod", "node:fs/promises", "@openlup/core/platform-runtime", "./testing.js", "./latest.js"]) await admitted("kernel", specifier);
      }
    },
    // Each extension checks all three depths; retain the existing bounded deadline.
    60_000);

  it.each(sourceExtensions)("keeps refusing self-reference and URL escapes beyond the deepest module depth in %s", async (extension) => {
    const config = await loadConfig();
    const filename = `packages/platform/src/kernel/${"nested/".repeat(11)}usesModule.${extension}`;
    for (const source of loadSources("./own.js", extension)) expect(await moduleMessages(config, source, filename)).toEqual([]);
    for (const specifier of ["@openlup/platform/composition", "@OpenLup/platform/composition", "file:///packages/platform/src/composition/index.js", "././own.js", "./bridge.testFixtures.js"]) {
      for (const source of loadSources(specifier, extension)) {
        expect(await moduleMessages(config, source, filename)).toContainEqual(expect.stringContaining('packages/platform module "kernel"'));
      }
    }
    for (const source of loadSources("../composition/index.js", extension)) {
      expect(await moduleMessages(config, source, filename)).toContainEqual(expect.stringContaining("A file under packages/platform stays package-local"));
    }
  });

  it("admits only declared Node-entry edges and refuses reverse commerce imports", async () => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js");
    expect(graph["commerce/server"]).toEqual({ values: ["commerce", "fulfillment", "pricing", "shipping", "promotions", "pricing/contracts", "tax"], types: ["http", "bff", "commerce/contracts", "data"] });
    expect(graph.commerce.values).not.toContain("commerce/server");
    expect(graph.commerce.values).toEqual(["pricing/contracts", "shipping"]);
    for (const depth of [0, 1]) {
      const up = "../".repeat(depth);
      const file = `packages/platform/src/commerce/server/${"nested/".repeat(depth)}probe.ts`;
      const source = (specifier: string) => `import * as value from ${JSON.stringify(specifier)}; export { value };`;
      for (const specifier of ["./own.js", `${up}../index.js`, "node:crypto",
        ...["commerceReturnsPort", "orderReviewContracts", "orderReviewPorts", "orderFeedbackContracts"].map((file) => `${up}../${file}.js`),
        `${up}../../commerce/index.js`, `${up}../../tax/index.js`]) {
        expect(await moduleMessages(config, source(specifier), file), specifier).toEqual([]);
      }
      for (const entry of ["http", "bff"]) {
        for (const source of loadSources(`${up}../../${entry}/index.js`, "ts", true)) {
          const messages = await moduleMessages(config, source, file);
          if (typeOnlyForm.test(source)) expect(messages).toEqual([]);
          else expect(messages).toContainEqual(expect.stringContaining('packages/platform module "commerce/server"'));
        }
      }
      for (const specifier of [`${up}../../data/index.js`, `${up}../../blob/index.js`, `${up}../../data/private.js`, `${up}../../identity/index.js`, `${up}../../tax/digest.js`]) {
        expect(await moduleMessages(config, source(specifier), file), specifier).toContainEqual(expect.stringContaining('packages/platform module "commerce/server"'));
      }
      const browserFile = `packages/platform/src/commerce/${"nested/".repeat(depth)}probe.ts`;
      for (const specifier of [depth ? "../server/index.js" : "./server/index.js", `${up}../commerce/server/index.js`]) {
        expect(await moduleMessages(config, source(specifier), browserFile), specifier).toContainEqual(expect.stringContaining('packages/platform module "commerce"'));
      }
    }
  });

  it("admits only the risk privacy contracts edge into identity", async () => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js");
    expect(graph["risk/server"]).toEqual({ values: ["commerce", "risk", "identity/contracts"], types: ["risk/contracts", "data", "http", "bff"] });
    const source = (specifier: string) => `import * as value from ${JSON.stringify(specifier)}; export { value };`;
    const file = "packages/platform/src/risk/server/probe.ts";
    expect(await moduleMessages(config, source("../../identity/contracts/index.js"), file)).toEqual([]);
    for (const specifier of ["../../identity/index.js", "../../identity/privacyPorts.js", "../../identity/contracts/privacy.js"]) {
      expect(await moduleMessages(config, source(specifier), file), specifier).toContainEqual(expect.stringContaining('packages/platform module "risk/server"'));
    }
    expect(await moduleMessages(config, 'import type { PersonalDataContributor } from "../../identity/index.js";', file)).toContainEqual(expect.stringContaining('packages/platform module "risk/server"'));
    expect(await moduleMessages(config, source("../identity/contracts/index.js"), "packages/platform/src/risk/probe.ts")).toContainEqual(expect.stringContaining('packages/platform module "risk"'));
  });

  it("admits the marketing Node-entry edge and refuses reverse marketing imports", async () => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js");
    expect(graph["marketing/server"]).toEqual({ values: ["marketing", "identity/contracts"], types: ["http", "bff", "marketing/contracts", "communications/contracts"] });
    expect(graph.marketing.values).not.toContain("marketing/server");
    const source = (specifier: string) => `import * as value from ${JSON.stringify(specifier)}; export { value };`;
    expect(await moduleMessages(config, source("../index.js"), "packages/platform/src/marketing/server/probe.ts")).toEqual([]);
    expect(await moduleMessages(config, source("../../identity/contracts/index.js"), "packages/platform/src/marketing/server/probe.ts")).toEqual([]);
    expect(await moduleMessages(config, 'import type { PersonalDataContributor } from "../../identity/index.js";', "packages/platform/src/marketing/server/probe.ts")).toContainEqual(expect.stringContaining('packages/platform module "marketing/server"'));
    for (const specifier of ["../../identity/index.js", "../../identity/privacyPorts.js", "../../identity/contracts/privacy.js"]) {
      expect(await moduleMessages(config, source(specifier), "packages/platform/src/marketing/server/probe.ts")).toContainEqual(expect.stringContaining('packages/platform module "marketing/server"'));
    }
    for (const specifier of ["./server/index.js", "../marketing/server/index.js"]) {
      expect(await moduleMessages(config, source(specifier), "packages/platform/src/marketing/probe.ts"), specifier).toContainEqual(expect.stringContaining('packages/platform module "marketing"'));
    }
  });

  it.each(sourceExtensions)("limits the commerce fulfillment edge to its server entry in %s", async (extension) => {
    const config = await loadConfig();
    for (const depth of [0, 2]) {
      const directory = "nested/".repeat(depth);
      const up = "../".repeat(depth + 1);
      const browser = `packages/platform/src/commerce/${directory}usesModule.${extension}`;
      const server = `packages/platform/src/commerce/server/${directory}usesModule.${extension}`;
      for (const source of loadSources(`${up}fulfillment/index.js`, extension)) {
        expect(await moduleMessages(config, source, browser)).toContainEqual(expect.stringContaining('module "commerce"'));
      }
      for (const source of loadSources(`../${up}fulfillment/index.js`, extension)) {
        expect(await moduleMessages(config, source, server)).toEqual([]);
      }
      for (const specifier of [`../${up}fulfillment/paidHandoff.js`, `../${up}data/index.js`]) {
        for (const source of loadSources(specifier, extension)) {
          const messages = await moduleMessages(config, source, server);
          if (specifier.endsWith("/data/index.js") && typeOnlyForm.test(source)) expect(messages).toEqual([]);
          else expect(messages).toContainEqual(expect.stringContaining('module "commerce/server"'));
        }
      }
    }
  });

  it.each(sourceExtensions)("keeps checkout server edges separate from browser and contracts in %s", async extension => {
    const config = await loadConfig();
    for (const [file, target, permission, module] of [
      ["commerce/usesModule", "../pricing/index.js", "refused", "commerce"],
      ["commerce/contracts/usesModule", "../../pricing/index.js", "refused", "commerce"],
      ["commerce/server/usesModule", "../../pricing/index.js", "value", "commerce/server"],
      ["commerce/server/usesModule", "../../promotions/index.js", "value", "commerce/server"],
      ["commerce/server/usesModule", "../../http/index.js", "type", "commerce/server"],
      ["commerce/server/usesModule", "../../pricing/quotePorts.js", "refused", "commerce/server"],
      ["commerce/server/nested/usesModule", "../../../shipping/index.js", "value", "commerce/server"],
      ["commerce/server/nested/usesModule", "../../../data/index.js", "type", "commerce/server"],
    ]) {
      for (const source of loadSources(target!, extension)) {
        const messages = await moduleMessages(config, source, `packages/platform/src/${file}.${extension}`);
        if (permission === "value" || permission === "type" && typeOnlyForm.test(source)) expect(messages).toEqual([]);
        else expect(messages).toContainEqual(expect.stringContaining(`packages/platform module "${module}"`));
      }
    }
  });

  it("admits only the existing pure validator owners at the pricing browser entry", async () => {
    const config = await loadConfig();
    const filename = "packages/platform/src/pricing/browser/index.ts";
    for (const target of ["../quotePrimitives.js", "../acquisitionTermsSchemas.js", "../subscriptionPricePolicy.js", "../../shipping/thresholdPolicy.js"]) {
      for (const source of loadSources(target, "ts")) expect(await moduleMessages(config, source, filename)).toEqual([]);
    }
    for (const target of ["../../shipping/index.js", "../../shipping/deliverySelectionHandler.js", "../../http/index.js", "../index.js", "node:crypto", "pg"]) {
      for (const source of loadSources(target, "ts")) {
        expect(await moduleMessages(config, source, filename)).toContainEqual(expect.stringContaining("pricing browser entry imports only"));
      }
    }
    for (const file of ["pricing/browser/usesModule.ts", "pricing/usesModule.ts"]) {
      const prefix = file.includes("browser/") ? "../../" : "../";
      for (const target of [`${prefix}shipping/thresholdPolicy.js`, `${prefix}shipping/index.js`]) {
        for (const source of loadSources(target, "ts")) {
          const messages = await moduleMessages(config, source, `packages/platform/src/${file}`);
          if (target.endsWith("shipping/index.js") && typeOnlyForm.test(source)) expect(messages).toEqual([]);
          else expect(messages).toContainEqual(expect.stringContaining('packages/platform module "pricing"'));
        }
      }
    }
  });

  it("keeps the storefront entry free of browser and Node globals and Node built-ins", async () => {
    const config = await loadConfig();
    const storefrontMessage = "packages/platform storefront";
    const lint = async (source: string, file = "packages/platform/src/storefront/usesGlobal.ts") =>
      (await linterFor(config).lintText(source, { filePath: resolve(root, file), warnIgnored: true }))[0]!.messages;
    for (const name of ["window", "document", "sessionStorage", "localStorage", "crypto", "fetch", "performance", "Date", "setTimeout",
      "setInterval", "queueMicrotask", "navigator", "location", "process", "Buffer", "require", "globalThis", "global", "self"]) {
      const messages = await lint(`export const read = () => ${name};\n`);
      expect(messages.filter(({ fatal, ruleId }) => fatal || ruleId === null)).toEqual([]);
      expect(messages.filter(({ ruleId }) => ruleId === "no-restricted-globals").map(({ message }) => message), name)
        .toEqual([expect.stringContaining(storefrontMessage)]);
    }
    for (const target of ["node:crypto", "crypto", "node:fs/promises"]) for (const source of loadSources(target, "ts")) {
      expect(await moduleMessages(config, source, "packages/platform/src/storefront/usesNode.ts"), source)
        .toContainEqual(expect.stringContaining(storefrontMessage));
    }
    // Positive plant: own files, a type-only core import and plain values stay admitted.
    const admitted = [
      "import { toCommandKey } from \"./identity.js\";\nexport const key = toCommandKey(\"k\");\n",
      "import type { PaymentAttemptStatus } from \"@openlup/core/payment\";\nexport const status: PaymentAttemptStatus = \"failed\";\n",
    ];
    for (const source of admitted) {
      const messages = await lint(source, "packages/platform/src/storefront/usesOwn.ts");
      expect(messages.filter(({ fatal, ruleId }) => fatal || ruleId === null || ["no-restricted-globals", "no-restricted-imports", "no-restricted-syntax", "openlup/import-boundaries"].includes(ruleId)), source).toEqual([]);
    }
    // The rule is scoped to the storefront module: another module's source is unaffected.
    expect((await lint("export const read = () => sessionStorage;\n", "packages/platform/src/kernel/usesGlobal.ts"))
      .filter(({ ruleId }) => ruleId === "no-restricted-globals")).toEqual([]);
  });

  it("lets storefront test support reach the storefront, lifecycle and registry entries, without Node built-ins or clocks", async () => {
    const config = await loadConfig();
    const testingFile = "packages/platform/src/storefront/testing/usesBoundary.ts";
    const graphMessage = 'packages/platform module "storefront/testing" imports';
    const storefrontMessage = "packages/platform storefront";
    const lint = async (source: string, file: string) =>
      (await linterFor(config).lintText(source, { filePath: resolve(root, file), warnIgnored: true }))[0]!.messages;
    for (const source of [
      "import { storefrontAnchor } from \"../index.js\";\nexport const a = storefrontAnchor;\n",
      "import { parseStorefrontVerdict } from \"../../lifecycle/index.js\";\nexport const p = parseStorefrontVerdict;\n",
      "import type { StorefrontVerdict } from \"../../lifecycle/index.js\";\nexport type V = StorefrontVerdict;\n",
      "import { own } from \"./own.js\";\nexport const o = own;\n",
    ]) expect(await moduleMessages(config, source, testingFile), source).toEqual([]);
    for (const target of ["../../kernel/index.js", "../../data/index.js"]) for (const source of loadSources(target, "ts")) {
      expect(await moduleMessages(config, source, testingFile), source).toContainEqual(expect.stringContaining(graphMessage));
    }
    for (const target of ["node:fs", "fs", "node:crypto"]) for (const source of loadSources(target, "ts")) {
      expect(await moduleMessages(config, source, testingFile), source).toContainEqual(expect.stringContaining(storefrontMessage));
    }
    for (const name of ["Date", "crypto", "setTimeout", "performance", "globalThis"]) {
      const messages = await lint(`export const read = () => ${name};\n`, testingFile);
      expect(messages.filter(({ ruleId }) => ruleId === "no-restricted-globals").map(({ message }) => message), name)
        .toEqual([expect.stringContaining(storefrontMessage)]);
    }
    // The browser entry never reaches its test support, at any spelling of the nested entry.
    for (const target of ["./testing/index.js", "./testing/pageHandle.js"]) for (const source of loadSources(target, "ts")) {
      expect(await moduleMessages(config, source, "packages/platform/src/storefront/usesTesting.ts"), source)
        .toContainEqual(expect.stringContaining('packages/platform module "storefront"'));
    }
  });

  it("admits registry projections from lifecycle and test support while keeping the browser entry isolated", async () => {
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js");
    expect(graph["storefront/registry"]?.internal).toBe(true);
    const config = await loadConfig();
    for (const [file, target] of [
      ["lifecycle/usesRegistry.ts", "../storefront/registry/index.js"],
      ["storefront/testing/usesRegistry.ts", "../registry/index.js"],
    ]) {
      const source = `import { storefrontRegistry } from "${target}"; export const flows = storefrontRegistry.flows;`;
      expect(await moduleMessages(config, source, `packages/platform/src/${file}`)).toEqual([]);
      for (const deepImport of loadSources(target.replace("index.js", "definition.js"), "ts")) {
        expect(await moduleMessages(config, deepImport, `packages/platform/src/${file}`))
          .toContainEqual(expect.stringContaining("imports its own files and other modules only through their entry"));
      }
    }
    const browser = "packages/platform/src/storefront/usesRegistry.ts";
    for (const source of loadSources("./registry/index.js", "ts")) {
      expect(await moduleMessages(config, source, browser)).toContainEqual(expect.stringContaining('packages/platform module "storefront"'));
    }
    const registry = "packages/platform/src/storefront/registry/usesContracts.ts";
    const anchorTypeImport = 'import type { storefrontAnchor } from "../index.js"; export type State = keyof typeof storefrontAnchor.state;';
    const lifecycleTypeImport = 'import type { StorefrontCapability } from "../../lifecycle/index.js"; export type Level = StorefrontCapability["level"];';
    expect(await moduleMessages(config, anchorTypeImport, registry)).toEqual([]);
    for (const source of [
      ...loadSources("../index.js", "ts").filter(source => !typeOnlyForm.test(source)),
      lifecycleTypeImport,
      ...loadSources("../../lifecycle/index.js", "ts"),
    ]) {
      expect(await moduleMessages(config, source, registry)).toContainEqual(expect.stringContaining('packages/platform module "storefront/registry"'));
    }
  });

  it("declares exactly the inventoried edges; only the composer may declare more", async () => {
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js") as unknown as {
      PLATFORM_MODULE_GRAPH: Record<string, { values: string[]; types: string[] }>;
    };
    const ts = (await import("typescript")).default;
    const actual = new Map(Object.keys(graph).map((module) => [module, { values: new Set<string>(), types: new Set<string>() }]));
    const moduleNames = Object.keys(graph).sort((a, b) => b.length - a.length);
    const owner = (file: string) => {
      const path = relative(platformSource, file).split(sep).join("/");
      return moduleNames.find((module) => path.startsWith(`${module}/`))!;
    };
    const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => entry.isDirectory() ? files(join(directory, entry.name)) : /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [join(directory, entry.name)] : []);
    for (const path of files(platformSource)) {
      const relPath = relative(platformSource, path).split(sep).join("/");
      if (relPath.startsWith("_internal/")) continue;
      const module = owner(path);
      const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
      const edge = (specifier: string, typeOnly: boolean) => {
        if (!specifier.startsWith(".")) return;
        // The single pure-validator re-export is an exact file exception,
        // not a module-wide pricing-to-shipping permission.
        if (relPath === "pricing/browser/index.ts" && specifier === "../../shipping/thresholdPolicy.js") return;
        const resolved = resolve(dirname(path), specifier);
        const targetPath = relative(platformSource, resolved).split(sep).join("/");
        if (targetPath.startsWith("_internal/")) return;
        const targetOwner = owner(resolved);
        const target = targetPath === `${targetOwner}/contracts/index.js` ? `${targetOwner}/contracts` : targetOwner;
        if (targetOwner !== module) actual.get(module)![typeOnly ? "types" : "values"].add(target);
      };
      const visit = (node: import("typescript").Node): void => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
          const named = ts.isImportDeclaration(node) ? (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : undefined)
            : (node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined);
          const typeOnly = (ts.isImportDeclaration(node) ? clause?.isTypeOnly === true : node.isTypeOnly) || (named !== undefined && named.length > 0 && named.every((element) => element.isTypeOnly));
          edge(node.moduleSpecifier.text, typeOnly);
        }
        if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && node.expression.text === "require")
          || (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "module" && node.expression.name.text === "require"))) edge(node.arguments[0].text, false);
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) edge(node.moduleReference.expression.text, node.isTypeOnly);
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) edge(node.argument.literal.text, true);
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    for (const [module, { values, types }] of actual) {
      const typesOnly = [...types].filter((target) => !values.has(target)).sort();
      if (module === "composition") {
        for (const target of [...values, ...typesOnly]) expect(graph[module]!.values).toContain(target);
        continue;
      }
      expect({ module, values: [...values].sort(), types: typesOnly }).toEqual({ module, values: [...graph[module]!.values].sort(), types: [...graph[module]!.types].sort() });
    }
  });
});

describe("eslint starter browser-bundled source boundary", { timeout: 60_000 }, () => {
  it("checks owned client imports against the starter allow-list", async () => {
    const config = await loadConfig();
    const filePath = "examples/neutral-store/owned/client/src/view.tsx";
    const messages = async (source: string) => {
      const [result] = await linterFor(config).lintText(source, { filePath, warnIgnored: true });
      expect(result?.messages.filter(({ fatal, ruleId }) => fatal || ruleId === null)).toEqual([]);
      return result?.messages.filter(({ ruleId }) => ruleId === "starter-ownership/client-imports").map(({ message }) => message);
    };
    expect(await messages('export { parseCart } from "../../../shared/offer.ts";')).toEqual([]);
    expect(await messages('import { shippingTermsSchema } from "@openlup/platform/pricing/browser";')).toEqual([]);
    expect(await messages('export { createCheckoutQuoteSchemas as checkoutSchemas, type OmsOrderDetail } from "@openlup/platform/commerce";')).toEqual([]);
    expect(await messages('import { createAnalyticsDataLayer, type AnalyticsEventMap } from "@openlup/platform/marketing";')).toEqual([]);
    expect(await messages('import * as contracts from "@openlup/platform/pricing/contracts";')).toEqual([]);
    expect(await messages('export { taxCoverageV1Schema, type TaxQuoteRequestV1 } from "@openlup/platform/tax/contracts";')).toEqual([]);
    for (const [source, subject] of [
      ['import "../../../client/forms.ts";', 'client/forms.ts'],
      ['export * from "../../../host/bindings.ts";', 'host/bindings.ts'],
      ['export { evaluateOffer } from "../../../shared/offer.ts";', 'evaluateOffer'],
      ['import "@openlup/platform/storefront/testing";', 'storefront/testing'],
      ['import { deriveSubscriptionUnitPrice } from "@openlup/platform/pricing/browser";', 'deriveSubscriptionUnitPrice'],
      ['import { resolveThresholdShipping as shippingTermsSchema } from "@openlup/platform/pricing/browser";', 'resolveThresholdShipping'],
      ['export { summarizeThresholdShipping } from "@openlup/platform/pricing/browser";', 'summarizeThresholdShipping'],
      ['import { baseOrder as orderStatusSchema } from "@openlup/platform/commerce";', 'baseOrder'],
      ['export { buildOmsOrderRowCore } from "@openlup/platform/commerce";', 'buildOmsOrderRowCore'],
      ['import { buildOmsOrderListResponse } from "@openlup/platform/commerce";', 'buildOmsOrderListResponse'],
      ['import { deriveOrderMoney } from "@openlup/platform/commerce";', 'deriveOrderMoney'],
      ['import { deriveOmsOrderMoney } from "@openlup/platform/commerce";', 'deriveOmsOrderMoney'],
      ['import { mapOmsOrderLine } from "@openlup/platform/commerce";', 'mapOmsOrderLine'],
      ['import { pricingSummaryForOrder } from "@openlup/platform/commerce";', 'pricingSummaryForOrder'],
      ['import { summarizeOmsListTotals } from "@openlup/platform/commerce";', 'summarizeOmsListTotals'],
      ['import { projectPaidPurchase as createAnalyticsDataLayer } from "@openlup/platform/marketing";', 'projectPaidPurchase'],
      ['import { futureExport } from "@openlup/platform/marketing";', 'futureExport'],
      ['import * as marketing from "@openlup/platform/marketing";', 'marketing'],
      ['require("@openlup/platform/marketing");', 'marketing'],
      ['import { taxQuoteRequestV1Schema } from "@openlup/platform/tax/contracts";', 'taxQuoteRequestV1Schema'],
      ['import { taxFiscalValidityRequestV1Schema } from "@openlup/platform/tax/contracts";', 'taxFiscalValidityRequestV1Schema'],
      ['import { taxReverseRequestV1Schema } from "@openlup/platform/tax/contracts";', 'taxReverseRequestV1Schema'],
      ['import "@openlup/platform/unknown/contracts";', 'unknown/contracts'],
      ['import "@OpenLup/platform/commerce";', '@OpenLup/platform/commerce'],
    ] as const) {
      const findings = await messages(source);
      expect(findings).toEqual([expect.stringContaining(subject)]);
      expect(findings?.[0]).toMatch(/^starter_owned_client_import_forbidden\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+$/u);
      expect(findings?.[0]).toContain("Allowed: shared/routes");
    }
    for (const directory of ["node_modules/x", "src/dist", "build", "out", "coverage", ".vite", "src/.cache"]) {
      const generated = await linterFor(config).calculateConfigForFile(`examples/neutral-store/owned/client/${directory}/index.ts`);
      expect(generated?.rules?.["starter-ownership/client-imports"]).toBeUndefined();
    }
  });

  const entryMessage = "Starter client and shared code must import @openlup/platform values only from a browser-safe entry";
  const exportsMessage = "Import a workspace package only through a subpath";
  const sideEffectMessage = "leave behind a side effect import at runtime";
  const inlineTypeOnly = /^import \{ type /;
  const typeErased = /^(?:import type |export type |type Value = import\()/;
  const clientFile = "examples/neutral-store/client/x.ts";
  const sharedFile = "examples/neutral-store/shared/x.ts";
  const hostFile = "examples/neutral-store/host/x.ts";

  // The shared helper reads only the core rules, so it would pass these rows vacuously.
  async function starterMessages(config: Linter.Config[], source: string, filename: string): Promise<string[]> {
    const messages = (await linterFor(config).lintText(source, { filePath: resolve(root, filename), warnIgnored: true }))[0]!.messages;
    expect(messages.filter(({ fatal, ruleId }) => fatal || ruleId === null)).toEqual([]);
    return messages
      .filter(({ ruleId }) => ["no-restricted-imports", "no-restricted-syntax", "@typescript-eslint/no-restricted-imports", "@typescript-eslint/no-import-type-side-effects", "openlup/import-boundaries"].includes(ruleId!))
      .map(({ message }) => message);
  }

  const admitted = [
    "@openlup/platform/catalog/contracts", "@openlup/platform/subscriptions/contracts", "@openlup/platform/account-support/read-contracts",
    "@openlup/platform/catalog/read-contracts", "@openlup/platform/commerce/read-contracts", "@openlup/platform/marketing/read-contracts",
    "@openlup/platform/commerce/checkout-contracts", "@openlup/platform/pricing/read-contracts",
    "@openlup/platform/pricing/browser", "@openlup/platform/commerce", "@openlup/platform/marketing", "@openlup/platform/operations",
    "@openlup/platform/storefront", "@openlup/core/subscription", "./dom.ts",
  ];
  // The package root and an undeclared subpath such as pricing/browser/internal are refused by the
  // export boundary even as type imports; the named forms below cover them.
  const refused = [
    "@openlup/platform/pricing", "@openlup/platform/subscriptions", "@openlup/platform/payments",
    "@openlup/platform/commerce/server",
  ];

  it.each([clientFile, sharedFile])("admits only browser-safe platform entries for runtime imports in %s", async (filename) => {
    const config = await loadConfig();
    for (const specifier of admitted) for (const source of loadSources(specifier, "ts")) {
      const messages = await starterMessages(config, source, filename);
      // `import { type A }` leaves a runtime import under verbatimModuleSyntax, for every source.
      if (inlineTypeOnly.test(source)) expect(messages).toEqual([expect.stringContaining(sideEffectMessage)]);
      else expect(messages).toEqual([]);
    }
    for (const specifier of refused) for (const source of loadSources(specifier, "ts")) {
      const messages = await starterMessages(config, source, filename);
      if (typeErased.test(source)) expect(messages).toEqual([]);
      else if (inlineTypeOnly.test(source)) expect(messages).toContainEqual(expect.stringContaining(sideEffectMessage));
      else expect(messages, `${specifier}: ${source}`).toContainEqual(expect.stringContaining(entryMessage));
    }
  });

  it.each(["mjs", "cjs", "js", "mts", "cts", "tsx", "jsx"])("guards managed .%s browser modules", async extension => {
    const config = await loadConfig();
    const file = clientFile.replace(/ts$/u, extension);
    for (const source of [
      "import { acquisitionTermsSchema } from '@openlup/platform/pricing';",
      "const value = require('@openlup/platform/pricing');",
      "export * from '@openlup/platform/pricing';",
    ]) {
      expect(await starterMessages(config, source, file)).toContainEqual(expect.stringContaining(entryMessage));
    }
    expect(await starterMessages(config, "import '@openlup/platform/pricing/browser';", file)).toEqual([]);
  });

  it("refuses the starter's named failing forms, mixed inline type imports and namespace imports", async () => {
    const config = await loadConfig();
    const forms: Array<[string, string]> = [
      ["import { acquisitionTermsSchema } from '@openlup/platform/pricing';", entryMessage],
      ["import { type A, b } from '@openlup/platform/subscriptions';", entryMessage],
      ["import { type A } from '@openlup/platform/subscriptions';", sideEffectMessage],
      ["import * as pricing from '@openlup/platform/pricing';", entryMessage],
      ["import '@openlup/platform/commerce/server';", entryMessage],
      ["import { z } from '@openlup/platform/pricing/browser/internal';", entryMessage],
      ["import platform from '@openlup/platform';", entryMessage],
      ["export { b } from '@openlup/platform/pricing';", entryMessage],
      ["const payments = await import('@openlup/platform/payments');", entryMessage],
      ["import { scenario } from '@openlup/platform/storefront/testing';", entryMessage],
      ["import { el } from './dom.ts';", ""],
    ];
    for (const filename of [clientFile, sharedFile]) for (const [source, message] of forms) {
      const messages = await starterMessages(config, source, filename);
      if (message === "") expect(messages).toEqual([]);
      else expect(messages, source).toContainEqual(expect.stringContaining(message));
    }
    for (const source of ["import type { A } from '@openlup/platform/subscriptions';", "export type { A } from '@openlup/platform/payments';"])
      expect(await starterMessages(config, source, clientFile)).toEqual([]);
  });

  it("keeps the workspace export boundary for these files and leaves host code and other directories alone", async () => {
    const config = await loadConfig();
    for (const filename of [clientFile, sharedFile]) for (const source of loadSources("@openlup/core/not-exported", "ts")) {
      if (typeErased.test(source)) continue;
      expect(await starterMessages(config, source, filename), source).toContainEqual(expect.stringContaining(exportsMessage));
    }
    for (const filename of [hostFile, "examples/neutral-store/owned/x.ts", "examples/neutral-store/test/x.ts"]) {
      for (const specifier of refused) {
        for (const source of loadSources(specifier, "ts")) {
          expect(await starterMessages(config, source, filename), `${filename}: ${source}`)
            .not.toContainEqual(expect.stringContaining(entryMessage));
        }
      }
    }
  });
});

describe("account-support module graph addition", () => {
  it("admits own contracts while refusing owner imports and ambient loaders in contracts", async () => {
    const config = await loadConfig();
    const { PLATFORM_MODULE_GRAPH: graph } = await import("../../eslint.config.js");
    expect(graph["account-support"]).toEqual({
      contracts: true,
      values: ["commerce", "invoicing", "shipping", "data"],
      types: ["commerce/contracts", "invoicing/contracts"]
    });
    const file = "packages/platform/src/account-support/contracts/fit.ts";
    expect(await boundaryMessages(config, 'import type { CustomerContext } from "./account.js"; export type Context = CustomerContext;', file)).toEqual([]);
    for (const source of [
      'import type { InvoiceHostPorts } from "../../invoicing/contracts/index.js"; export type Host = InvoiceHostPorts;',
      'import type { SubscriptionCommand } from "../../subscriptions/contracts/index.js"; export type Command = SubscriptionCommand;',
      'export const loader = process;',
    ]) expect(await boundaryMessages(config, source, file)).toContainEqual(expect.stringContaining('module "account-support" contracts'));
    expect(await boundaryMessages(config, 'import type { InvoiceHostPorts } from "../invoicing/contracts/index.js"; export type Host = InvoiceHostPorts;',
      "packages/platform/src/account-support/fit.ts")).toEqual([]);
    expect(await boundaryMessages(
      config,
      'export { createInvoiceReadModel } from "../invoicing/index.js";',
      "packages/platform/src/account-support/fit.ts"
    )).toEqual([]);
    expect(await boundaryMessages(
      config,
      'export { assertInvoicePdf } from "../invoicing/artifacts.js";',
      "packages/platform/src/account-support/fit.ts"
    )).toContainEqual(expect.stringContaining('module "account-support"'));
  });
});

describe("type-aware ESLint rules on outbox, platform, api, and server", () => {
  it("binds type-aware rules to production scopes (excluding tests) and rejects floating/misused promises", async () => {
    const repoLinter = new ESLint({ cwd: root });
    for (const file of [
      "packages/outbox/src/enqueue.ts",
      "packages/platform/src/subscriptions/index.ts",
      "api/health.ts",
      "server/bff/commerce/payment-status.ts",
    ]) {
      const cfg = await repoLinter.calculateConfigForFile(resolve(root, file));
      expect(cfg.rules["@typescript-eslint/no-floating-promises"]?.[0]).toBe(2);
      expect(cfg.rules["@typescript-eslint/no-misused-promises"]?.[0]).toBe(2);
    }
    const testCfg = await repoLinter.calculateConfigForFile(resolve(root, "packages/outbox/test/factory.test.ts"));
    expect(testCfg.rules["@typescript-eslint/no-floating-promises"]).toBeUndefined();

    const { TYPE_AWARE_RULES } = await import("../../eslint.config.js") as unknown as { TYPE_AWARE_RULES: Linter.RulesRecord };
    const tseslint = (await import("typescript-eslint")).default;
    const dir = mkdtempSync(join(tmpdir(), "openlup-type-aware-eslint-"));
    try {
      const tsconfigPath = join(dir, "tsconfig.json");
      const okPath = join(dir, "ok.ts");
      const badPath = join(dir, "bad.ts");
      writeFileSync(tsconfigPath, JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true }, include: ["*.ts"] }));
      writeFileSync(okPath, "export async function ok(): Promise<number> { return await Promise.resolve(1); }\n");
      writeFileSync(badPath, "export function bad(fn: () => Promise<boolean>): number { Promise.resolve(1); if (fn()) return 1; return 0; }\n");

      const isolated = new ESLint({
        cwd: dir,
        overrideConfigFile: true,
        overrideConfig: tseslint.config({
          files: ["**/*.ts"],
          plugins: { "@typescript-eslint": tseslint.plugin },
          languageOptions: { parser: tseslint.parser, parserOptions: { project: tsconfigPath, tsconfigRootDir: dir } },
          rules: TYPE_AWARE_RULES,
        }) as Linter.Config[],
      });
      const [okResult, badResult] = await isolated.lintFiles([okPath, badPath]);
      expect(okResult!.messages).toEqual([]);
      const badRuleIds = badResult!.messages.map(({ ruleId }) => ruleId);
      expect(badRuleIds).toContain("@typescript-eslint/no-floating-promises");
      expect(badRuleIds).toContain("@typescript-eslint/no-misused-promises");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("eslint Playwright route stubs in starter and preview specs", { timeout: 60_000 }, () => {
  const message = "Use `stubFirst`";
  const exportsMessage = "Import a workspace package only through a subpath";
  const files = ["examples/neutral-store/browser/x.spec.ts", "examples/neutral-store/browser/x.proof.ts", "tests/preview/checkout/x.spec.ts"];

  it("refuses `times` in route options, shorthand and quoted keys included, on any receiver", async () => {
    const config = await loadConfig();
    const refused = [
      "await page.route('**/a', route => route.fulfill({ json: {} }), { times: 1 });",
      "const times = 1; await page.route('**/a', route => route.continue(), { times });",
      "await context.route(/a/, route => route.abort(), { 'times': 2 });",
    ];
    for (const filename of files) for (const source of refused)
      expect(await boundaryMessages(config, source, filename), `${filename}: ${source}`).toEqual([expect.stringContaining(message)]);
  });

  it("admits a route that stays installed and keeps the workspace export boundary there", async () => {
    const config = await loadConfig();
    const admitted = [
      "await page.route('**/a', route => ++hits === 1 ? route.fulfill({ json: {} }) : route.fallback());",
      "await stubFirst(page, '**/a', route => route.fulfill({ json: {} }));",
      "await page.unroute('**/a');",
      "await page.waitForTimeout(1); const options = { times: 1 };",
    ];
    for (const filename of files) for (const source of admitted)
      expect(await boundaryMessages(config, `let hits = 0; ${source}`, filename), source).toEqual([]);
    expect(await boundaryMessages(config, "import value from '@openlup/core/not-exported';\nexport { value };\n", files[0]!))
      .toContainEqual(expect.stringContaining(exportsMessage));
    expect(await boundaryMessages(config, "await page.route('**/a', h, { times: 1 });", "examples/neutral-store/host/x.ts")).toEqual([]);
  });
});

describe("eslint compact flat config and OPENLUP_ESLINT_MODE split", { timeout: 60_000 }, () => {
  it("keeps the flat config compact and separates syntax and type-aware modes without losing rules", async () => {
    const previous = processEnvironment.OPENLUP_ESLINT_MODE;
    try {
      delete processEnvironment.OPENLUP_ESLINT_MODE;
      vi.resetModules();
      const allConfig = (await import("../../eslint.config.js")).default as Linter.Config[];
      expect(allConfig.length).toBeLessThan(150);

      // Custom inline plugins must embed content digests into serialized rule options
      // so ESLint's --cache --cache-strategy content invalidates on rule/manifest edits.
      const repoLinter = new ESLint({ cwd: root });
      const platformCfg = await repoLinter.calculateConfigForFile(resolve(root, "packages/platform/src/kernel/index.ts"));
      expect(platformCfg.rules["openlup/import-boundaries"]?.[1]).toMatchObject({
        mode: "platform-source",
        digest: expect.stringMatching(/^[a-f0-9]{16}$/u),
      });
      const starterCfg = await repoLinter.calculateConfigForFile(resolve(root, "examples/neutral-store/owned/client/src/view.tsx"));
      expect(starterCfg.rules["starter-ownership/client-imports"]?.[1]).toMatchObject({
        digest: expect.stringMatching(/^[a-f0-9]{16}$/u),
      });

      processEnvironment.OPENLUP_ESLINT_MODE = "syntax";
      vi.resetModules();
      const syntaxConfig = (await import("../../eslint.config.js")).default as Linter.Config[];
      const hasProject = (cfg: Linter.Config[]) => cfg.some((entry) =>
        Boolean(entry.languageOptions && typeof entry.languageOptions === "object"
          && "parserOptions" in entry.languageOptions && entry.languageOptions.parserOptions
          && typeof entry.languageOptions.parserOptions === "object" && "project" in entry.languageOptions.parserOptions));
      expect(hasProject(syntaxConfig)).toBe(false);

      processEnvironment.OPENLUP_ESLINT_MODE = "type-aware";
      vi.resetModules();
      const typeAwareConfig = (await import("../../eslint.config.js")).default as Linter.Config[];
      expect(hasProject(typeAwareConfig)).toBe(true);
      expect(typeAwareConfig.length).toBeLessThanOrEqual(5);

      processEnvironment.OPENLUP_ESLINT_MODE = "invalid-mode";
      vi.resetModules();
      await expect(import("../../eslint.config.js")).rejects.toThrow(/Unsupported OPENLUP_ESLINT_MODE/u);
    } finally {
      if (previous === undefined) delete processEnvironment.OPENLUP_ESLINT_MODE;
      else processEnvironment.OPENLUP_ESLINT_MODE = previous;
      vi.resetModules();
    }
  });
});
