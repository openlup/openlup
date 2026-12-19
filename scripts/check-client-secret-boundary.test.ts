import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkClientSecretBoundary } from "./check-client-secret-boundary.js";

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
