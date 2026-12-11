import { describe, expect, it } from "vitest";
import { Linter } from "eslint";
import {
  STOREFRONT_AST_GREP_RULES,
  createStorefrontEslintConfig,
} from "../../src/lifecycle/index.js";

function lintCode(code: string, filename = "owned/client/src/view.js") {
  const linter = new Linter({ configType: "flat" });
  const config = createStorefrontEslintConfig({ files: ["**/*.js"] });
  return linter.verify(code, config as unknown as Linter.Config[], { filename });
}

describe("storefrontGuardrails (@openlup/platform/lifecycle)", () => {
  it("exports declarative deny-list ast-grep rules", () => {
    expect(STOREFRONT_AST_GREP_RULES.length).toBeGreaterThanOrEqual(3);
    const ids = STOREFRONT_AST_GREP_RULES.map((rule) => rule.id);
    expect(ids).toContain("storefront-no-direct-action-fetch");
    expect(ids).toContain("storefront-no-server-imports");
    expect(ids).toContain("storefront-no-minor-unit-math");
  });

  it("blocks forbidden server, database, pricing, testing, host, and Node builtin imports", () => {
    const forbidden = [
      `import { createPostgresClient } from "@openlup/platform/postgres";`,
      `import { something } from "@openlup/platform/commerce/server";`,
      `import { storefrontScenarios } from "@openlup/platform/storefront/testing";`,
      `import { price } from "@openlup/platform/pricing";`,
      `import pg from "pg";`,
      `import { readFile } from "node:fs/promises";`,
      `import { start } from "../../host/server.ts";`,
      `import { start } from "../../_managed/host/server.ts";`,
      `export * from "node:crypto";`,
      `const lazyHost = () => import("../host/server.ts");`,
    ];
    for (const snippet of forbidden) {
      const messages = lintCode(snippet);
      expect(
        messages.some((m) => m.ruleId === "openlup-storefront/no-forbidden-imports"),
        `Expected forbidden import error for: ${snippet}`,
      ).toBe(true);
    }
  });

  it("blocks direct fetch('/api/actions/...') calls in view modules", () => {
    const badCalls = [
      `fetch("/api/actions/checkout.create", { method: "POST" });`,
      `window.fetch(\`/api/actions/\${op}\`);`,
      `globalThis.fetch("/api/actions/account.read");`,
    ];
    for (const snippet of badCalls) {
      const messages = lintCode(snippet);
      expect(
        messages.some((m) => m.ruleId === "openlup-storefront/no-direct-action-fetch"),
        `Expected direct action fetch error for: ${snippet}`,
      ).toBe(true);
    }
  });

  it("blocks minor-unit arithmetic (* 100 or / 100) on monetary identifiers", () => {
    const badMath = [
      `const dollars = totalMinor / 100;`,
      `const cents = item.price * 100;`,
      `const formatted = quote.subtotalAmount / 100;`,
      `const scaled = 100 * taxMinor;`,
    ];
    for (const snippet of badMath) {
      const messages = lintCode(snippet);
      expect(
        messages.some((m) => m.ruleId === "openlup-storefront/no-minor-unit-math"),
        `Expected minor-unit math error for: ${snippet}`,
      ).toBe(true);
    }
  });

  it("allows React.lazy, third-party UI packages, storefront SDK imports, and ordinary UI math", () => {
    const validCode = [
      `import React from "react";`,
      `import { clsx } from "clsx";`,
      `import { formatDecimalAmount, storefrontAnchor } from "@openlup/platform/storefront";`,
      `const LazyAccount = React.lazy(() => import("./account.js"));`,
      `const delay = index * 100;`,
      `const ratio = width / 100;`,
      `const pct = progress * 100;`,
      `fetch("/media/hero.svg");`,
      `export { clsx, formatDecimalAmount, storefrontAnchor, LazyAccount, delay, ratio, pct };`,
    ].join("\n");
    const messages = lintCode(validCode);
    expect(messages).toEqual([]);
  });

  it("honors custom severity and file/ignore options", () => {
    const config = createStorefrontEslintConfig({
      files: ["src/**/*.tsx"],
      ignores: ["src/ignored/**"],
      severity: "warn",
    });
    expect(config).toHaveLength(1);
    expect(config[0]?.files).toEqual(["src/**/*.tsx"]);
    expect(config[0]?.ignores).toEqual(["src/ignored/**"]);
    expect(config[0]?.rules["openlup-storefront/no-forbidden-imports"]).toBe("warn");
  });
});
