import { describe, expect, it } from "vitest";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { createStorefrontEslintConfig } from "../../src/lifecycle/index.js";

function lintCode(
  code: string,
  filename = "owned/client/src/view.ts",
  options?: Parameters<typeof createStorefrontEslintConfig>[0],
) {
  const linter = new Linter({ configType: "flat" });
  const base = createStorefrontEslintConfig(options).map((entry) => ({
    ...entry,
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  }));
  return linter.verify(code, base as unknown as Linter.Config[], { filename });
}

describe("storefrontGuardrails (@openlup/platform/lifecycle)", () => {
  it("blocks forbidden server, database, pricing, testing, host, Node builtins, require, dynamic import, and environment reads", () => {
    const forbidden = [
      `import { createPostgresClient } from "@openlup/platform/postgres";`,
      `import { something } from "@openlup/platform/commerce/server";`,
      `import { something } from "@openlup/platform/account-support/postgres";`,
      `import { something } from "@openlup/platform/data";`,
      `import { something } from "@openlup/platform/identity";`,
      `import { something } from "@openlup/platform/migrations";`,
      `import { something } from "@openlup/platform/lifecycle";`,
      `import { storefrontScenarios } from "@openlup/platform/storefront/testing";`,
      `import { price } from "@openlup/platform/pricing";`,
      `import pg from "pg";`,
      `import nativePg from "pg-native";`,
      `import sql from "postgres";`,
      `import { readFile } from "node:fs/promises";`,
      `import fs from "fs";`,
      `import { spawn } from "child_process";`,
      `import { start } from "../../host/server.ts";`,
      `import { start } from "../../_managed/host/server.ts";`,
      `export { Pool } from "pg";`,
      `export * from "node:crypto";`,
      `const lazyHost = () => import("../host/server.ts");`,
      `const pgReq = require("pg");`,
      `import pgLegacy = require("pg");`,
      `const dynamicMod = (spec: string) => import(spec);`,
      `const dynamicTemplate = (spec: string) => import(\`\${spec}\`);`,
      `const dynamicRelativeTemplate = (spec: string) => import(\`./\${spec}\`);`,
      `const dynamicConcat = (spec: string) => import("./" + spec);`,
      `const dynamicReqTemplate = (spec: string) => require(\`\${spec}\`);`,
      `const secret = ${"process" + ".env"}.DATABASE_URL;`,
    ];
    for (const snippet of forbidden) {
      for (const ext of ["view.ts", "view.tsx", "view.mts", "view.mjs"]) {
        const messages = lintCode(snippet, `owned/client/src/${ext}`);
        expect(
          messages.some((m) => m.ruleId === "openlup-storefront/no-forbidden-imports"),
          `Expected forbidden import error for [${ext}]: ${snippet}`,
        ).toBe(true);
      }
    }
  });

  it("blocks direct fetch, Request, sendBeacon, aliases, and computed/concatenated /api/actions/* calls", () => {
    const badCalls = [
      `fetch("/api/actions/checkout.create", { method: "POST" });`,
      `fetch("/api/actions/account.read");`,
      `fetch("/api/actions/" + op);`,
      `fetch(base + "/api/actions/checkout.create");`,
      `const call = fetch; call("/api/actions/checkout.create");`,
      `const endpoint = "/api/actions/" + op; fetch(endpoint);`,
      `window.fetch(\`/api/actions/\${op}\`);`,
      `globalThis.fetch("/api/actions/account.read");`,
      `globalThis["fetch"]("/api/actions/account.read");`,
      `new Request("/api/actions/checkout.create", { method: "POST" });`,
      `navigator.sendBeacon("/api/actions/checkout.create");`,
    ];
    for (const snippet of badCalls) {
      const messages = lintCode(snippet);
      expect(
        messages.some((m) => m.ruleId === "openlup-storefront/no-direct-action-fetch"),
        `Expected direct action fetch error for: ${snippet}`,
      ).toBe(true);
    }
  });

  it("blocks minor-unit arithmetic (* 100, / 100, * 0.01, / 0.01) including compound expressions and cost/fee", () => {
    const badMath = [
      `const dollars = totalMinor / 100;`,
      `const cents = item.price * 100;`,
      `const costCents = cost * 100;`,
      `const dividedFrac = amount / 0.01;`,
      `const mulFrac = amount * 0.01;`,
      `const compound = (price + tax) / 100;`,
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
      `const pctRatio = (completed / total) * 100;`,
      `const pctRounded = Math.round((step / total) * 100);`,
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
