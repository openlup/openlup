import { describe, expect, it } from "vitest";
import { Linter } from "eslint";
import {
  STOREFRONT_AST_GREP_RULES,
  createStorefrontEslintConfig,
} from "../../src/lifecycle/index.js";

function lintCode(
  code: string,
  filename = "owned/client/src/view.js",
  options?: Parameters<typeof createStorefrontEslintConfig>[0],
) {
  const linter = new Linter({ configType: "flat" });
  const config = createStorefrontEslintConfig(options);
  return linter.verify(code, config as unknown as Linter.Config[], { filename });
}

describe("storefrontGuardrails (@openlup/platform/lifecycle)", () => {
  it("exports constrained deny-list ast-grep rules matching forbidden patterns and ignoring valid code", () => {
    expect(STOREFRONT_AST_GREP_RULES).toHaveLength(3);
    const byId = new Map(STOREFRONT_AST_GREP_RULES.map((rule) => [rule.id, rule]));

    const fetchRule = byId.get("storefront-no-direct-action-fetch");
    expect(fetchRule?.constraints?.URL?.regex).toBeDefined();
    const fetchRe = new RegExp(fetchRule!.constraints!.URL!.regex, "u");
    expect(fetchRe.test("/api/actions/checkout.create")).toBe(true);
    expect(fetchRe.test("/media/hero.svg")).toBe(false);

    const importRule = byId.get("storefront-no-server-imports");
    const importSourceRegex = (importRule?.rule.has as { regex?: string } | undefined)?.regex;
    expect(importSourceRegex).toBeDefined();
    const importRe = new RegExp(importSourceRegex!, "u");
    expect(importRe.test('"pg"')).toBe(true);
    expect(importRe.test('"node:fs/promises"')).toBe(true);
    expect(importRe.test('"../../_managed/host/server.ts"')).toBe(true);
    expect(importRe.test('"@openlup/platform/pricing"')).toBe(true);
    expect(importRe.test('"@openlup/platform/account-support/postgres"')).toBe(true);
    expect(importRe.test('"react"')).toBe(false);
    expect(importRe.test('"@openlup/platform/pricing/browser"')).toBe(false);
    expect(importRe.test('"@openlup/platform/storefront"')).toBe(false);

    const mathRule = byId.get("storefront-no-minor-unit-math");
    expect(mathRule?.constraints?.AMOUNT?.regex).toBeDefined();
    const mathRe = new RegExp(mathRule!.constraints!.AMOUNT!.regex, "u");
    expect(mathRe.test("totalMinor")).toBe(true);
    expect(mathRe.test("unit_price_minor")).toBe(true);
    expect(mathRe.test("item.price")).toBe(true);
    expect(mathRe.test("width")).toBe(false);
    expect(mathRe.test("totalWidth")).toBe(false);
    expect(mathRe.test("discountPercent")).toBe(false);
  });

  it("blocks forbidden server, database, pricing, testing, host, and Node builtin imports", () => {
    const forbidden = [
      `import { createPostgresClient } from "@openlup/platform/postgres";`,
      `import { something } from "@openlup/platform/commerce/server";`,
      `import { something } from "@openlup/platform/account-support/postgres";`,
      `import { something } from "@openlup/platform/data";`,
      `import { something } from "@openlup/platform/migrations";`,
      `import { something } from "@openlup/platform/lifecycle";`,
      `import { storefrontScenarios } from "@openlup/platform/storefront/testing";`,
      `import { price } from "@openlup/platform/pricing";`,
      `import pg from "pg";`,
      `import { readFile } from "node:fs/promises";`,
      `import { start } from "../../host/server.ts";`,
      `import { start } from "../../_managed/host/server.ts";`,
      `export { Pool } from "pg";`,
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

  it("blocks direct fetch('/api/actions/...') calls including string concatenation", () => {
    const badCalls = [
      `fetch("/api/actions/checkout.create", { method: "POST" });`,
      `fetch("/api/actions/account.read");`,
      `fetch("/api/actions/" + op);`,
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

  it("blocks minor-unit arithmetic (* 100 or / 100) including optional chaining and snake_case", () => {
    const badMath = [
      `const dollars = totalMinor / 100;`,
      `const cents = item.price * 100;`,
      `const formatted = quote.subtotalAmount / 100;`,
      `const optional = quote?.totalMinor / 100;`,
      `const snake = unit_price_minor / 100;`,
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

  it("allows React.lazy, browser-safe pricing, third-party UI packages, and ordinary UI math", () => {
    const validCode = [
      `import React from "react";`,
      `import { clsx } from "clsx";`,
      `import { hostHelper } from "@scope/host";`,
      `import { localHost } from "./host/panel.js";`,
      `import { formatDecimalAmount, storefrontAnchor } from "@openlup/platform/storefront";`,
      `import { evaluateOffer } from "@openlup/platform/pricing/browser";`,
      `import { currencySchema } from "@openlup/platform/pricing/contracts";`,
      `const LazyAccount = React.lazy(() => import("./account.js"));`,
      `const delay = index * 100;`,
      `const ratio = width / 100;`,
      `const pct = progress * 100;`,
      `const col = totalWidth / 100;`,
      `const rate = discountPercent / 100;`,
      `const taxPct = taxRate / 100;`,
      `const perStep = 100 / total;`,
      `fetch("/media/hero.svg", { cache: "no-store" });`,
      `export { clsx, hostHelper, localHost, formatDecimalAmount, storefrontAnchor, evaluateOffer, currencySchema, LazyAccount, delay, ratio, pct, col, rate, taxPct, perStep };`,
    ].join("\n");
    const messages = lintCode(validCode);
    expect(messages).toEqual([]);
  });

  it("honors default ignores and custom severity at runtime", () => {
    const ignored = lintCode(`import pg from "pg";`, "owned/client/src/dist/bundle.js");
    expect(ignored).toEqual([]);

    const warned = lintCode(`import pg from "pg";`, "owned/client/src/view.js", {
      severity: "warn",
    });
    expect(warned).toHaveLength(1);
    expect(warned[0]?.severity).toBe(1);
  });
});
