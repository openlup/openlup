import { existsSync, readdirSync, readFileSync, realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_HTML_ENTRIES, DECLARATION_INPUTS, OWNED_FILES } from "./ci-test-scope.mjs";
import * as skeletonProjection from "../examples/neutral-store/skeleton-extract.mjs";
import { checkClientDistributionBoundary, checkClientSecretBoundary } from "./check-client-secret-boundary.js";

const PROC_ENV = ["process", "env"].join(".");
const META_ENV = ["import", "meta", "env"].join(".");
const tempRoots: string[] = [];

function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "client-secret-boundary-"));
  tempRoots.push(root);
  return root;
}

function writeSource(root: string, rel: string, content: string): void {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    rmSync(root, { recursive: true, force: true });
  }
});

describe("checkClientSecretBoundary AST guard (MED-16)", () => {
  it("catches multi-line and single-line /* ... */ comment bypass attempts", () => {
    const root = makeTempRoot();
    writeSource(
      root,
      "src/bypass.ts",
      [
        `/* harmless comment */ export const a = ${PROC_ENV}.NODE_ENV;`,
        "/*",
        " * multi-line block comment",
        " */ export const b = (process as unknown as NodeJS.Process)[\"env\"];",
        `/* inline */ export const c = ${META_ENV}.VITE_ADMIN_SECRET;`,
        "/* inline */ const { env } = process; export const d = env;",
      ].join("\n"),
    );

    const findings = checkClientSecretBoundary(root);
    expect(findings.some((f) => f.file === "src/bypass.ts" && f.line === 1 && f.message.includes(PROC_ENV))).toBe(true);
    expect(findings.some((f) => f.file === "src/bypass.ts" && f.line === 4 && f.message.includes(PROC_ENV))).toBe(true);
    expect(findings.some((f) => f.file === "src/bypass.ts" && f.line === 5 && f.message.includes("VITE_ADMIN_SECRET"))).toBe(true);
    expect(findings.some((f) => f.file === "src/bypass.ts" && f.line === 6 && f.message.includes(PROC_ENV))).toBe(true);
  });

  it("ignores mentions inside pure comments without false positives", () => {
    const root = makeTempRoot();
    writeSource(
      root,
      "src/safe.ts",
      [
        `// ${PROC_ENV}.STRIPE_SECRET_KEY`,
        "/*",
        ` * SAFETY: never read ${PROC_ENV} or VITE_ADMIN_SECRET or STRIPE_SECRET_KEY here.`,
        " */",
        `export const key = ${META_ENV}.VITE_SUPABASE_ANON_KEY;`,
      ].join("\n"),
    );

    expect(checkClientSecretBoundary(root)).toEqual([]);
  });

  it("scans expanded client directories beyond src/", () => {
    const root = makeTempRoot();
    writeSource(root, "packages/ui/src/leak.ts", `export const k = ${PROC_ENV}.DATABASE_URL;`);
    writeSource(root, "packages/platform/src/storefront/leak.ts", `export const s = ${META_ENV}.VITE_SIGNING_SECRET;`);
    writeSource(root, "examples/neutral-store/client/leak.ts", "import { env } from 'node:process'; export const x = env;");
    writeSource(root, "examples/storefront-fixture-ui/blocks/src/leak.tsx", "export const K = 'SERVER_API_KEY';");

    const findings = checkClientSecretBoundary(root);
    const files = new Set(findings.map((f) => f.file));
    expect(files.has("packages/ui/src/leak.ts")).toBe(true);
    expect(files.has("packages/platform/src/storefront/leak.ts")).toBe(true);
    expect(files.has("examples/neutral-store/client/leak.ts")).toBe(true);
    expect(files.has("examples/storefront-fixture-ui/blocks/src/leak.tsx")).toBe(true);
  });

  it("catches multi-line and dynamic imports of src/lib/testSupport via AST", () => {
    const root = makeTempRoot();
    writeSource(
      root,
      "server/bad.ts",
      [
        "import {",
        "  helper",
        "} from '../src/lib/testSupport/fake.js';",
        "export const x = helper;",
      ].join("\n"),
    );
    writeSource(
      root,
      "src/badDynamic.ts",
      "export const load = () => import('../lib/testSupport/fake.js');",
    );

    const findings = checkClientSecretBoundary(root);
    expect(findings.some((f) => f.file === "server/bad.ts" && f.message.includes("testSupport"))).toBe(true);
    expect(findings.some((f) => f.file === "src/badDynamic.ts" && f.message.includes("testSupport"))).toBe(true);
  });
});

describe("direct client distribution imports", () => {
  const catalog = "config/license-boundaries.json";
  const template = "examples/neutral-store/templates/owned-client/unit/src/env.d.ts";
  const shared = "examples/neutral-store/shared/config.mts";
  function inventory(root: string, existingImports: string[][] = []) {
    const baseline = JSON.parse(readFileSync(catalog, "utf8"));
    writeSource(root, "src/example.ts", "export {};");
    writeSource(root, catalog, JSON.stringify({ ...baseline, referenceClients: ["src/example.ts"], existingImports }));
  }

  it("keeps a legacy exception outside the reference client graph, including lazy and erased edges", () => {
    const root = makeTempRoot();
    const legacy = "src/legacy.ts";
    inventory(root, [[legacy, "type", "@openlup/core/payment"]]);
    writeSource(root, "package.json", JSON.stringify({ imports: { "#presentation": "./src/legacy.ts" } }));
    writeSource(root, legacy, 'export type { PaymentAttemptStatus } from "@openlup/core/payment";');
    writeSource(root, "src/card/view.model.ts", 'export type { PaymentAttemptStatus } from "#presentation";');
    writeSource(root, "src/card/index.ts", 'export type * from "./view.model.js";');
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    writeSource(root, "src/view.ts", "export {};");
    for (const source of [
      'export const load = () => import("@/card");',
      'export type { PaymentAttemptStatus } from "@/view?x/../legacy";',
      'export type { PaymentAttemptStatus } from "@/view#x/../legacy";',
    ]) {
      writeSource(root, "src/example.ts", source);
      expect(checkClientDistributionBoundary(root), source).toEqual([
        expect.objectContaining({ file: legacy, message: expect.stringContaining("reference client") }),
      ]);
    }
  });

  it("requires a valid inventory and rejects stale exceptions", () => {
    const root = makeTempRoot();
    expect(checkClientDistributionBoundary(root)[0]?.file).toBe(catalog);
    writeSource(root, catalog, "{}");
    expect(checkClientDistributionBoundary(root)[0]?.file).toBe(catalog);
    inventory(root, [["src/old.ts", "type", "@openlup/core/payment"]]);
    expect(checkClientDistributionBoundary(root)[0]?.message).toContain("stale");
  });

  it("keeps the existing type edge without permitting a runtime edge or a different caller", () => {
    const root = makeTempRoot();
    inventory(root, [[shared, "type", "@openlup/core/payment"]]);
    writeSource(root, shared, 'import type { X } from "@openlup/core/payment";');
    writeSource(root, template, 'type T = import("@openlup/platform/storefront").PaymentElementBinding;');
    writeSource(root, "src/view.ts", 'export { view } from "./view-data"; import "@starter/shared/api";');
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    writeSource(root, shared, 'import { X } from "@openlup/core/payment";');
    writeSource(root, template, 'type T = import("@openlup/core/payment").X;');
    expect(checkClientDistributionBoundary(root).map(f => f.file).sort()).toEqual([shared, template, catalog].sort());
  });

  it("checks erased imports, package aliases and paths as resolved in a scaffolded client", () => {
    const root = makeTempRoot();
    inventory(root, [[shared, "type", "@openlup/core/payment"]]);
    writeSource(root, "package.json", JSON.stringify({ imports: {
      "#deployment-analytics": "./src/lib/analytics/noop.ts",
      "#deployment-route-policy": "./server/_lib/publicDeploymentPolicies.ts",
    } }));
    writeSource(root, "packages/platform/package.json", JSON.stringify({ imports: {
      "#catalog-testing/projector": "./dist/catalog/testing/catalogExtensionConformance.js",
    } }));
    writeSource(root, "src/lib/analytics/noop.ts", "export {};");
    writeSource(root, "src/view.ts", 'import "#deployment-analytics";');
    writeSource(root, shared, 'export type { X } from "@openlup/core/payment";');
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    writeSource(root, shared, [
      'import type { X } from "@openlup/core/payment";',
      'import { type Y } from "@openlup/core/payment";',
      'export { type Z } from "@openlup/core/payment";',
    ].join("\n"));
    writeSource(root, "src/view.ts", 'import "#deployment-route-policy";');
    writeSource(root, "packages/platform/src/storefront/x.ts", 'import "#catalog-testing/projector";');
    writeSource(root, template, [
      'import "../../../shared/selling-conditions.ts";',
      'import "/src/entry-server.tsx";',
    ].join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual(expect.arrayContaining([
      [shared, 2], [shared, 3], ["src/view.ts", 1], ["packages/platform/src/storefront/x.ts", 1],
      [template, 1], [template, 2],
    ]));
  });

  it("refuses direct loaders and tool-only targets in every distributed client", () => {
    const root = makeTempRoot();
    inventory(root);
    const owned = "examples/neutral-store/owned/brief.ts";
    writeSource(root, owned, 'import "../owned/host-mount.ts";');
    const fixture = "examples/neutral-store/fixture-browser/payment-element.ts";
    writeSource(root, fixture, 'import type { X } from "@openlup/core/payment";');
    const imports = [
      'module.require("node:fs")', '(require)("fs")', 'module["require"](name)',
      'import "vitest"', 'import "@playwright/test"', 'import "vite"',
      'import "../browser/buyer.ts"', 'import "../client-unit.mjs"', 'import "../verification-input.ts"',
      'import "../vite.config.ts"', 'import "../playwright.config.ts"', 'import "../installation/install.ts"',
    ];
    writeSource(root, shared, imports.join(";\n"));
    const findings = checkClientDistributionBoundary(root);
    expect(findings.map(f => f.file)).toEqual(expect.arrayContaining([fixture, owned]));
    expect(findings.filter(f => f.file === shared).map(f => f.line)).toEqual(imports.map((_, i) => i + 1));
  });

  it("keeps engine declarations out of reference, starter and copied browser clients", () => {
    const { referenceClients } = JSON.parse(readFileSync(catalog, "utf8"));
    const roots = [
      ...referenceClients, ...DECLARATION_INPUTS, ...OWNED_FILES,
      ...Object.entries(CLIENT_HTML_ENTRIES).map(([html, entry]) => posix.join(posix.dirname(html), entry)),
      ...ts.sys.readDirectory("examples/neutral-store/shared", [".ts", ".mts"]),
      "examples/neutral-store/fixture-browser/payment-element.ts", "examples/neutral-store/browser/card-payment-element.ts",
    ];
    const program = ts.createProgram(roots, {
      allowJs: true, jsx: ts.JsxEmit.ReactJSX, types: [], moduleResolution: ts.ModuleResolutionKind.Bundler,
      baseUrl: process.cwd(), paths: { "@/*": ["src/*"], "@starter/*": ["examples/neutral-store/*"] },
    });
    expect(roots.filter(file => !program.getSourceFile(file))).toEqual([]);
    const core = program.getSourceFiles().map(source => source.fileName.replaceAll("\\", "/"))
      .filter(file => file.includes("/packages/core/")).map(file => file.split("/packages/core/").at(-1));
    expect(core.sort()).toEqual([
      "dist/catalog/identifiers/index.d.ts", "dist/catalog/quantities/index.d.ts",
      "dist/commerce-status/index.d.ts", "dist/subscription/limits/index.d.ts",
    ]);
  });

  it("covers the declaration roots of the full and projected starter without exposing the host mount", async () => {
    const prefix = "examples/neutral-store/";
    const { projectToSkeletonSnapshot } = await import(new URL("../examples/neutral-store/skeleton-extract.mjs", import.meta.url).href);
    const skeleton = projectToSkeletonSnapshot({ files: {} }).files;
    const config = "tsconfig.client-types.json";
    const full = JSON.parse(readFileSync(prefix + config, "utf8"));
    const projected = JSON.parse(skeleton[config]);
    expect(full.include).toEqual(["shared", "owned/operation-types.ts"]);
    expect(projected.include).toEqual(["_managed/shared", "owned/host-mount.ts"]);
    expect([full.extends, projected.extends]).toEqual(["./tsconfig.json", "./tsconfig.json"]);
    const root = makeTempRoot();
    inventory(root);
    for (const path of [full.include[1], projected.include[1]]) {
      writeSource(root, prefix + path, 'export type { X } from "@openlup/core/subscription";');
    }
    writeSource(root, shared, 'import "../owned/host-mount.js";');
    expect(checkClientDistributionBoundary(root).map(f => f.file).sort()).toEqual(
      [shared, prefix + full.include[1], prefix + projected.include[1]].sort(),
    );
  });

  it("derives shared browser targets from the starter entry points including the installed card module", () => {
    const dir = "examples/neutral-store/";
    const roots = ["client/main.ts", "templates/owned-client/unit/src/main.tsx", "fixture-browser/payment-element.ts",
      "browser/card-payment-element.ts"];
    const reached = new Set(roots);
    for (const file of reached) {
      const imports = ts.preProcessFile(readFileSync(dir + file, "utf8"), true, true).importedFiles;
      for (const { fileName } of imports) {
        if (!fileName.startsWith(".") && !fileName.startsWith("@starter/")) continue;
        const target = fileName.startsWith(".") ? posix.join(posix.dirname(file), fileName) : fileName.slice("@starter/".length);
        if (target.startsWith("../")) continue;
        const source = target.replace(/\.js$/u, ".ts");
        if (existsSync(dir + source)) reached.add(source);
      }
    }
    const files = readdirSync(dir + "shared", { recursive: true, encoding: "utf8" })
      .filter(f => /\.[cm]?[jt]sx?$/u.test(f)).sort();
    const outside = files.filter(f => !reached.has("shared/" + f));
    expect(outside).toEqual(["catalogue-presentation.ts", "commerce-expectations.ts", "fulfillment-port.ts", "selling-conditions.ts"]);
    const root = makeTempRoot();
    inventory(root);
    const caller = dir + "client/main.ts";
    const imports = files.flatMap(file => ["../shared/" + file, "@starter/shared/" + file.slice(0, -3)]);
    writeSource(root, caller, imports.map(name => 'import "' + name + '";').join("\n"));
    const lines = files.flatMap((f, i) => outside.includes(f) ? [2 * i + 1, 2 * i + 2] : []);
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual(lines.map(line => [caller, line]));
  });

  it("checks all shared declaration sources even when their runtime belongs to the host or a proof", () => {
    const root = makeTempRoot();
    const dir = "examples/neutral-store/shared/";
    const files = readdirSync(dir).filter(name => name.endsWith(".ts")).map(name => dir + name);
    inventory(root);
    for (const file of files) writeSource(root, file, 'export type { X } from "@openlup/core/subscription";');
    expect(checkClientDistributionBoundary(root).map(f => f.file).sort()).toEqual(files.sort());
  });

  it("checks the projected operator, fragments and owned shims at their actual locations", () => {
    const root = makeTempRoot();
    const prefix = "examples/neutral-store/";
    const dest = prefix + "_managed/";
    inventory(root);
    writeSource(root, prefix + "client/main.ts", 'import "../shared/offer.ts";');
    const actual = skeletonProjection.projectToSkeletonSnapshot;
    const spy = vi.spyOn(skeletonProjection, "projectToSkeletonSnapshot");
    try {
      expect(checkClientDistributionBoundary(root)).toEqual([]);
      const additions: Record<string, string> = {
        "_managed/client/main.ts": [
          'import "../shared/commerce-expectations.ts";',
          'import "@openlup/core/subscription";',
          'import "../shared/payment-element.ts";',
          'import "../owned/email-transport.ts";',
        ].join("\n"),
        "_managed/owned/fragments.ts": 'export type { X } from "@openlup/core/subscription";',
        "_managed/owned/copy.ts": 'export * from "../../owned/host-mount.ts";',
        "_managed/shared/new.ts": 'import "node:fs";',
        "_managed/fixture-browser/example.ts": 'import "../host/server.ts";',
      };
      spy.mockImplementation(snapshot => {
        const projected = actual(snapshot);
        for (const [file, code] of Object.entries(additions)) {
          projected.files[file] = code + "\n" + (projected.files[file] ?? "");
        }
        return projected;
      });
      const main = dest + "client/main.ts";
      expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line]).sort()).toEqual([
        [main, 1], [main, 2], [main, 4], [dest + "owned/fragments.ts", 1], [dest + "owned/copy.ts", 1],
        [dest + "shared/new.ts", 1], [dest + "fixture-browser/example.ts", 1],
      ].sort());
    } finally { spy.mockRestore(); }
  });

  it("checks external module targets and refuses inline imports in every shipped HTML entry", () => {
    const root = makeTempRoot();
    inventory(root);
    const entries = ["index.html", "examples/neutral-store/index.html", "examples/storefront-fixture-ui/index.html",
      "examples/storefront-fixture-ui/blocks/index.html", "examples/neutral-store/templates/owned-client/unit/index.html"];
    for (const file of entries) writeSource(root, file, readFileSync(file, "utf8"));
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    for (const script of [
      '<script type="module">import * as C from "@openlup/core/subscription"; window.order=C;</script>',
      '<script src="./storefront-adapter.js" type="module"></script>',
      '<base href="/host/"><script type="module" src="/main.jsx"></script>',
    ]) {
      for (const file of entries) writeSource(root, file, script);
      expect(checkClientDistributionBoundary(root).map(f => f.file).sort()).toEqual([...entries].sort());
    }
  });

  async function bundleFixture(root: string, dir: string) {
    const { build } = await import("vite");
    const result = await build({ root: realpathSync(join(root, dir)), configFile: false, envFile: false, publicDir: false,
      logLevel: "silent", build: { write: false, minify: false } });
    return [result].flat().flatMap(bundle => "output" in bundle ? bundle.output.flatMap(item =>
      item.type === "chunk" ? Object.keys(item.modules).map(path => path.split("/").at(-1)) : []) : []);
  }

  it("uses only the reference app's literal source aliases without intervening package scopes", () => {
    const root = makeTempRoot();
    inventory(root);
    const good = "./src/lib/analytics/noop.ts";
    const denied = {
      "#query": good + "?v=1", "#fragment": good + "#value", "#encoded": good.replace("noop", "%6Eoop"),
      "#missing": "./src/missing.ts", "#conditional": { default: good }, "#other": "./examples/neutral-store/client/main.ts",
      "#escape": "./src/../src/lib/analytics/noop.ts", "#test": "./src/spec.ts", "#pattern/*": good,
    };
    writeSource(root, "package.json", JSON.stringify({ imports: { "#deployment-analytics": good, ...denied } }));
    writeSource(root, good, "export {};");
    writeSource(root, "src/spec.ts", "export {};");
    writeSource(root, "examples/neutral-store/client/main.ts", "export {};");
    const nested = "src/sub/view.ts", caller = "src/view.ts";
    writeSource(root, "src/sub/package.json", JSON.stringify({ imports: { "#deployment-analytics": "../lib/analytics/noop.ts",
      "#local": "./file.ts" } }));
    writeSource(root, "src/sub/file.ts", "export {};");
    writeSource(root, nested, 'import "#deployment-analytics";\nimport "#local";');
    writeSource(root, caller, [...Object.keys(denied), "#deployment-analytics"].map(key => 'import "' + key + '";').join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line]).sort()).toEqual([
      ...Object.keys(denied).map((_, i) => [caller, i + 1]), [nested, 1], [nested, 2],
    ].sort());
  });

  it("rejects tool aliases at the caller before and after Vite receives the installed import map", async () => {
    const root = makeTempRoot();
    inventory(root);
    const fixture = "examples/storefront-fixture-ui", starter = "examples/neutral-store";
    const main = fixture + "/main.jsx", client = starter + "/client/main.ts";
    writeSource(root, "package.json", JSON.stringify({ imports: { "#deployment-analytics": "./src/lib/analytics/noop.ts" } }));
    writeSource(root, "src/lib/analytics/noop.ts", "export {};");
    for (const dir of [fixture, starter]) writeSource(root, dir + "/index.html", readFileSync(dir + "/index.html", "utf8"));
    const manifest = JSON.stringify({ ...JSON.parse(readFileSync(fixture + "/package.template.json", "utf8")),
      imports: { "#deployment-analytics": "./storefront-adapter.js" } });
    writeSource(root, fixture + "/package.template.json", manifest);
    writeSource(root, fixture + "/storefront-adapter.js", "export const keyHeader = 'adapter';");
    writeSource(root, main, 'import {keyHeader} from "#deployment-analytics"; console.log(keyHeader);');
    writeSource(root, starter + "/package.json", JSON.stringify({ imports: {
      "#query": "./shared/selling-conditions.ts?v=1", "#fragment": "./shared/selling-conditions.ts#marker",
    } }));
    writeSource(root, starter + "/shared/selling-conditions.ts", "export function simulatedPayments() { return globalThis.location; }");
    writeSource(root, client, 'import {simulatedPayments} from "#query";\nimport "#fragment";\nconsole.log(simulatedPayments);');
    const findings = () => checkClientDistributionBoundary(root).map(f => [f.file, f.line]).sort();
    const before = findings();
    writeSource(root, fixture + "/package.json", manifest);
    expect(await bundleFixture(root, fixture)).toContain("storefront-adapter.js");
    expect(await bundleFixture(root, starter)).toEqual(expect.arrayContaining([expect.stringContaining("selling-conditions.ts")]));
    const targets = [[main, 1], [client, 1], [client, 2]].sort();
    expect(before).toEqual(targets);
    expect(findings()).toEqual(targets);
  });

  it("blocks the proof dependencies Vite includes through HTML and extensionless JS imports", async () => {
    const root = makeTempRoot();
    inventory(root);
    const dir = "examples/storefront-fixture-ui";
    const html = dir + "/index.html", main = dir + "/main.jsx";
    const entry = readFileSync(html, "utf8");
    writeSource(root, html, entry.replace("</body>",
      '<script type="module">import {keyHeader} from "./storefront-adapter.js"; console.log(keyHeader)</script></body>'));
    writeSource(root, dir + "/storefront-adapter.js", 'export const keyHeader = () => "fixture-header";');
    for (const name of ["storefront-proof.json", "package.template.json"]) {
      writeSource(root, dir + "/" + name, readFileSync(dir + "/" + name, "utf8"));
    }
    writeSource(root, main, [
      'import proof from "./blocks/../storefront-proof";',
      'import configuration from "./package.template";',
      'console.log(proof, configuration);',
    ].join("\n"));
    const files = await bundleFixture(root, dir);
    expect(files).toEqual(expect.arrayContaining(["storefront-adapter.js", "storefront-proof.json", "package.template.json"]));
    const findings = checkClientDistributionBoundary(root);
    expect(findings.map(f => f.file).sort()).toEqual([html, main, main]);
    expect(findings.filter(f => f.file === main).map(f => f.line)).toEqual([1, 2]);
  });

  it("compares installed Vite inputs with direct sources before loader expansion", async () => {
    const root = makeTempRoot();
    inventory(root);
    const dir = "examples/storefront-fixture-ui";
    const html = dir + "/index.html", main = dir + "/main.jsx";
    const entry = readFileSync(html, "utf8");
    const installed = "node_modules/@openlup/core/dist/subscription/index.js";
    writeSource(root, html, entry);
    writeSource(root, dir + "/checkout.js", "export function order() { return 1; }");
    writeSource(root, main, 'import {order} from "./checkout.js"; console.log(order);');
    writeSource(root, dir + "/package.json", readFileSync(dir + "/package.template.json", "utf8"));
    writeSource(root, dir + "/" + installed, 'export function planSubscriptionCycle() { return "engine"; }');
    writeSource(root, dir + "/storefront-adapter.js", 'export const keyHeader = () => "fixture-header";');
    writeSource(root, dir + "/storefront-proof.json", readFileSync(dir + "/storefront-proof.json", "utf8"));
    const clean = await bundleFixture(root, dir);
    expect(clean).toContain("checkout.js");
    for (const name of ["package.json", "storefront-adapter.js", "index.js", "storefront-proof.json"]) {
      expect(clean).not.toContain(name);
    }
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    const nested = [];
    for (const tag of ["template", "noscript"]) {
      writeSource(root, html, entry.replace("</body>", "<" + tag + '><script type="module">import {keyHeader} from "./storefront-adapter.js"; console.log(keyHeader)</script></' + tag + ">"));
      expect(await bundleFixture(root, dir), tag).toContain("storefront-adapter.js");
      nested.push(checkClientDistributionBoundary(root).map(f => f.file));
    }
    writeSource(root, html, entry);
    writeSource(root, main, [
      'import {planSubscriptionCycle} from "./foo/../' + installed + '";',
      'import pkg from "./package";',
      'console.log(planSubscriptionCycle, pkg);',
      'console.log(import.meta.glob("./storefront-adapter.js", { eager: true }));',
      'console.log(import.meta.glob("./storefront-proof.json", { eager: true }));',
    ].join("\n"));
    expect(await bundleFixture(root, dir)).toEqual(expect.arrayContaining(["index.js", "package.json", "storefront-adapter.js", "storefront-proof.json"]));
    expect(nested).toEqual([[html], [html]]);
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual([[main, 1], [main, 2], [main, 4], [main, 5]]);
  });

  it("preserves cast-wrapped environment reads and rejects generated loaders and install tree targets", () => {
    const root = makeTempRoot();
    inventory(root);
    const main = "examples/storefront-fixture-ui/main.jsx";
    const invalid = [
      'import.meta.glob("./*.js")', 'import.meta["glob"]("./*.js")', 'const {glob} = import.meta',
      'import "/storefront-adapter.js"', 'import "./package.json"', 'import "./package-lock"',
      'import "./node_modules/@openlup/core/index.js"', 'import "./blocks/dist/browser.js"',
      'import "./.vite/deps/browser.js"', 'import "@/nested/node_modules/tool/index.js"',
      'import "@starter/shared/out/engine.js"', 'import "./coverage/index.js"',
    ];
    writeSource(root, main, [...invalid, 'import "/checkout.js"', 'import "./styles.css"', 'import "./blocks/src/main.tsx"'].join(";\n"));
    writeSource(root, "src/view.ts", [
      'const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};',
      'console.log(' + META_ENV + ', import.meta.hot, import.meta.url);',
    ].join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual(invalid.map((_, i) => [main, i + 1]));
  });

  it("rejects imports of every excluded test filename at the caller", () => {
    const root = makeTempRoot();
    inventory(root);
    const dir = "examples/neutral-store/client";
    const stems = ["test", "spec", "nested/test", "nested/spec", "order.test", "order.spec"];
    const blocked = [...stems];
    for (const stem of stems) {
      for (const ext of ["js", "ts", "tsx", "jsx", "mjs", "cjs", "mts", "cts"]) {
        const name = stem + "." + ext;
        writeSource(root, dir + "/" + name, 'import "@openlup/core/subscription";');
        blocked.push(name);
      }
    }
    const main = dir + "/main.ts";
    writeSource(root, main, [...blocked, "contest.ts", "inspect.js", "test-data.ts"]
      .map(name => 'import "./' + name + '";').join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual(blocked.map((_, i) => [main, i + 1]));
  });

  it("checks absolute imports against both the standalone unit and its containing Vite app", () => {
    const root = makeTempRoot();
    inventory(root);
    const dir = "examples/storefront-fixture-ui";
    const unit = dir + "/blocks/src/extensions.ts";
    writeSource(root, dir + "/main.jsx", 'import "./blocks/src/extensions.ts";');
    writeSource(root, unit, 'import "/storefront-adapter.js";\nimport "/src/entry-server";\nimport "/src/main.tsx";');
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual([[unit, 1], [unit, 2]]);
  });

  it("uses the fixture's real browser and proof inputs as separate targets", () => {
    const dir = "examples/storefront-fixture-ui";
    const root = makeTempRoot();
    inventory(root);
    // A new top-level executable in the mixed directory needs a caller decision.
    const browser = ["checkout.js", "main.jsx"];
    const other = ["exclusive-fixture-host.js", "playwright.config.js", "storefront-adapter.js",
      "storefront-adapter.test.js", "storefront.spec.js"];
    expect(readdirSync(dir).filter(path => /\.[cm]?[jt]sx?$/u.test(path)).sort()).toEqual([...browser, ...other].sort());
    const blocked = [...other, "blocks/../storefront-adapter.js", "storefront-proof.json", "package.template.json", "blocks/tsconfig.json"];
    // A case-insensitive installation resolves these spellings to the same files.
    blocked.push("Storefront-adapter.js", "Storefront-proof.json", "STOREfront-proof", "STOREfront-adapter.JS",
      "EXCLUSIVE-fixture-host.js", "Playwright.config.js", "blocks/TSCONFIG.JSON", "storefront.SPEC.js",
      "Node_Modules/vendor/main.js", "Tests/reader.ts", "Package.json");
    writeSource(root, dir + "/main.jsx", [...blocked, "checkout.js", "blocks/src/main.tsx"]
      .map(path => 'export * from "./' + path + '";').join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => f.line)).toEqual(blocked.map((_, i) => i + 1));
  });

  it("checks compiler type and path references on declarations, preserving browser type imports", () => {
    const root = makeTempRoot();
    inventory(root);
    const file = "examples/neutral-store/owned/operation-types.ts";
    writeSource(root, file, [
      '/// <reference types="@openlup/core/subscription" preserve="true" />',
      '/// <reference types="node" />',
      '/// <reference types="vitest/globals" />',
      '/// <reference path="host-mount.ts" />',
      '/// <reference path="../host/server.ts" />',
      '/// <reference path="../shared/api.ts" />',
      '/// <reference types="vite/client" />',
    ].join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => f.line)).toEqual([1, 2, 3, 4, 5]);
  });

  it("checks TypeScript separators in reference paths and import types without widening exceptions", () => {
    const root = makeTempRoot();
    const file = "src/vite-env.d.ts";
    inventory(root, [[file, "type", "./app/renderStream.js"], [file, "type", "app/renderStream.ts"]]);
    writeSource(root, file, [
      String.raw`/// <reference path="app\renderStream.ts" />`,
      String.raw`/// <reference path="domains\commerce\omsClient.fixtures.ts" />`,
      String.raw`/// <reference path="lib\analytics\noop.ts" />`,
      '/// <reference path="x#y/../app/renderStream.ts" />',
      '/// <reference path="app/renderStream.ts" />',
      'type Existing = typeof import("./app/renderStream.js");',
      'type Ambiguous = typeof import("./x?y/../app/renderStream");',
      'type Alias = typeof import("@/x#y/../app/renderStream.ts");',
      String.raw`type Server = typeof import("./app\\renderStream.js");`,
      String.raw`type Fixture = typeof import(".\\domains\\commerce\\omsClient.fixtures.ts");`,
      String.raw`type Client = typeof import("./lib\\analytics\\noop.js");`,
    ].join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual(
      [1, 2, 4, 7, 8, 9, 10].map(line => [file, line]));
  });

  it("checks TypeScript directory redirects and keeps explicit browser entries", () => {
    const root = makeTempRoot();
    inventory(root);
    const caller = "src/vite-env.d.ts";
    writeSource(root, "src/app/renderStream.ts", "export {};");
    writeSource(root, "src/fields/index.ts", "export {};");
    writeSource(root, caller, [
      'type Fields = typeof import("./fields");',
      'type Alias = typeof import("@/fields/");',
      'type Browser = typeof import("./fields/index");',
    ].join("\n"));
    const resolve = () => ts.resolveModuleName("./fields", join(root, caller),
      { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule?.resolvedFileName;
    expect(resolve()).toBe(join(root, "src/fields/index.ts"));
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    writeSource(root, "src/fields/package.json", JSON.stringify({ types: "../app/renderStream.ts" }));
    expect(resolve()).toBe(join(root, "src/app/renderStream.ts"));
    expect(checkClientDistributionBoundary(root).map(f => f.line)).toEqual([1, 2]);
  });

  it("finds JSDoc import tags, typedefs and inline types including adjacent comments", () => {
    const root = makeTempRoot();
    const js = "examples/storefront-fixture-ui/checkout.js";
    const jsx = "examples/storefront-fixture-ui/main.jsx";
    inventory(root, [[js, "type", "@openlup/core/payment"]]);
    writeSource(root, js, [
      '/** @typedef {import("@openlup/core/subscription").SubscriptionRecordStatus} EngineStatus */',
      '/** @typedef {import("@openlup/core/payment").Payment} Payment */',
      'export const value = /** @type {import("node:fs").Stats} */(null);',
      'import "@openlup/core/payment";',
    ].join("\n"));
    writeSource(root, jsx, [
      '/** @import { Foo } from "@openlup/core/subscription" */',
      '/** @import { Good } from "@openlup/platform/storefront" */',
      'export const view = <section />;',
    ].join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => [f.file, f.line])).toEqual([[js, 1], [js, 3], [js, 4], [jsx, 1]]);
  });

  it("keeps registered browser adapters on their exact reference application entries", () => {
    const root = makeTempRoot();
    inventory(root);
    const file = "src/view.ts", entry = "@sample/sample-js";
    writeSource(root, file, 'import "@sample/sample-js";');
    writeSource(root, "package.json", JSON.stringify({ dependencies: { [entry]: "1.0.0" } }));
    expect(checkClientDistributionBoundary(root)).toHaveLength(1);
    writeSource(root, "config/environment-variables.json", JSON.stringify({
      variables: [{ name: "VITE_SAMPLE_PUBLISHABLE_KEY", category: "public-build", secret: false }],
    }));
    expect(checkClientDistributionBoundary(root)).toEqual([]);
    writeSource(root, file, 'import "@sample/sample-js/server"; import "@sample/react-sample-js";');
    writeSource(root, shared, 'import "@sample/sample-js";');
    expect(checkClientDistributionBoundary(root).map(f => f.file).sort()).toEqual([file, file, shared].sort());
  });

  it("classifies local fixtures and exact browser package entries without granting sibling subpaths", () => {
    const root = makeTempRoot();
    inventory(root);
    const file = "src/lib/analytics/noop.ts";
    writeSource(root, "packages/platform/package.json", JSON.stringify({ exports: {
      "./commerce/contracts": { import: "./dist/commerce/contracts/index.js" },
      "./commerce/checkout-contracts": { import: "./dist/commerce/checkout-contracts/index.js" },
      "./marketing/checkout-contracts": { import: "./dist/marketing/checkout-contracts/index.js" },
      "./account-support/read-contracts": { import: "./dist/account-support/read-contracts/index.js" },
      "./marketing/contracts": null,
    } }));
    const valid = ["@openlup/platform/commerce/checkout-contracts", "@openlup/platform/commerce/contracts", "@openlup/platform/account-support/read-contracts",
      "react-dom/client", "openlup-store-payment-element", "react", "zod", "@openlup/platform/storefront",
      "@openlup/core/catalog/identifiers",
      "@openlup/core/subscription/limits", "@openlup/core/commerce-status", "@openlup/platform/market-packs"];
    const blocked = [
      "@/domains/commerce/omsClient.fixtures", "@/domains/subscription/subscriptionEngineTestHelpers.js",
      "@/pages/admin/OrdersPage.testHelpers", "@/domains/commerce/outboxEventEquivalence.fixture.json",
      "react-dom/test-utils", "@axe-core/playwright", "tsx/esm/api", "eslint", "jsdom", "node-cron",
      "@modelcontextprotocol/sdk/server/index.js", "react-dom/unclassified",
      "@openlup/core/catalog", "@openlup/core/catalog/identifiers/internal",
      "@openlup/core/subscription", "@openlup/core/subscription/limits/internal", "@openlup/core/commerce-status/internal",
      "@openlup/platform/commerce/checkout-contracts/internal", "@openlup/platform/marketing/checkout-contracts",
      "@openlup/platform/market-packs/contracts", "@openlup/platform/market-packs/read-contracts",
      "@openlup/platform/marketing/contracts",
      "@openlup/platform/market-packs/settlementProfile", "@openlup/platform/market-packs-extra",
    ];
    writeSource(root, file, [...blocked, ...valid].map(name => 'import "' + name + '";').join("\n"));
    expect(checkClientDistributionBoundary(root).map(f => f.line)).toEqual(blocked.map((_, i) => i + 1));
  });


  it("refuses new engine, host, tool, test and unresolved imports at the source", () => {
    const root = makeTempRoot();
    inventory(root);
    for (const [file, text] of [
      ["src/foo.ts", 'export * from "@openlup/outbox";'],
      ["src/a.cts", 'import x = require("node:fs");'],
      ["src/b.cjs", 'require("fs/promises")'],
      ["src/c.ts", 'import "@/app/../app/renderStream.js";'],
      ["src/d.mjs", 'import(target)'],
      ["src/e.ts", 'import "../packages/core/src/index.ts";'],
      ["packages/ui/src/index.ts", 'export type { A } from "@openlup/platform/commerce/server";'],
      ["packages/platform/src/storefront/x.ts", 'import "./testing/index.js";'],
      [shared, 'import("./../host/server.ts")'],
      [template, 'type T = import("@starter/shared/selling-conditions").T;'],
      ["examples/neutral-store/templates/owned-client/unit/src/main.tsx", 'import "../dist-server/entry-server.js";'],
      ["examples/storefront-fixture-ui/blocks/src/tester.tsx", 'import "./entry-server";'],
    ] as const) writeSource(root, file, text);
    expect(checkClientDistributionBoundary(root)).toHaveLength(12);
  });
});
