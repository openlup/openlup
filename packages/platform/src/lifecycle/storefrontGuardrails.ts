interface EstreeNode {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly operator?: string;
  readonly source?: EstreeNode | null;
  readonly id?: EstreeNode;
  readonly init?: EstreeNode | null;
  readonly callee?: EstreeNode;
  readonly object?: EstreeNode;
  readonly property?: EstreeNode;
  readonly argument?: EstreeNode;
  readonly expression?: EstreeNode;
  readonly moduleReference?: EstreeNode;
  readonly computed?: boolean;
  readonly left?: EstreeNode;
  readonly right?: EstreeNode;
  readonly arguments?: readonly EstreeNode[];
  readonly expressions?: readonly EstreeNode[];
  readonly quasis?: readonly { readonly value?: { readonly cooked?: string; readonly raw?: string } }[];
}

interface EslintRuleContext {
  report(descriptor: { node: EstreeNode; message: string }): void;
}

/**
 * Pure ESTree ESLint rule compatible with ESLint 9 flat configuration.
 *
 * @experimental
 */
export interface StorefrontEslintRule {
  readonly meta: {
    readonly type: "problem" | "suggestion";
    readonly docs: { readonly description: string };
  };
  create(context: EslintRuleContext): Record<string, (node: EstreeNode) => void>;
}

/**
 * Single ESLint 9 flat-configuration entry returned by {@link createStorefrontEslintConfig}.
 *
 * @experimental
 */
export interface StorefrontEslintFlatConfigEntry {
  readonly name: string;
  readonly files: readonly string[];
  readonly ignores?: readonly string[];
  readonly plugins: Readonly<Record<string, { readonly rules: Readonly<Record<string, StorefrontEslintRule>> }>>;
  readonly rules: Readonly<Record<string, "error" | "warn" | "off">>;
}

/**
 * Options for {@link createStorefrontEslintConfig}.
 *
 * @experimental
 */
export interface StorefrontEslintConfigOptions {
  readonly files?: readonly string[];
  readonly ignores?: readonly string[];
  readonly severity?: "error" | "warn";
}

const FORBIDDEN_EXACT_ONLY = ["@openlup/platform/pricing"] as const;

const FORBIDDEN_EXACT_OR_SUBPATH = [
  "pg",
  "pg-native",
  "postgres",
  "@openlup/platform/data",
  "@openlup/platform/identity",
  "@openlup/platform/migrations",
  "@openlup/platform/lifecycle",
  "@openlup/platform/postgres",
  "@openlup/platform/commerce/server",
  "@openlup/platform/storefront/testing",
] as const;

const FORBIDDEN_NODE_BUILTINS = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants",
  "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2",
  "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode",
  "querystring", "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls",
  "trace_events", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib",
]);

const FORBIDDEN_PLATFORM_ROLE_SUBPATH = /^@openlup\/platform\/[^/]+\/(?:server|postgres|testing)(?:\/|$)/u;
const HOST_IMPORT_PATTERN = /(?:^|\/)\.\.\/(?:_managed\/)?host(?:\/|$)/u;
const MONEY_IDENTIFIER_PATTERN = /(?:Minor|_minor|Cents|_cents|Amount|_amount|Price|_price|Subtotal|_subtotal|Cost|_cost|Fee|_fee|Charge|_charge)$|^(?:amount|price|subtotal|total|tax|shipping|discount|minor|cents|cost|fee|charge)$/u;

function isForbiddenSpecifier(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (FORBIDDEN_NODE_BUILTINS.has(specifier) || FORBIDDEN_NODE_BUILTINS.has(specifier.split("/")[0] ?? "")) return true;
  if (HOST_IMPORT_PATTERN.test(specifier)) return true;
  if (FORBIDDEN_PLATFORM_ROLE_SUBPATH.test(specifier)) return true;
  if (FORBIDDEN_EXACT_ONLY.some((entry) => specifier === entry)) return true;
  return FORBIDDEN_EXACT_OR_SUBPATH.some(
    (entry) => specifier === entry || specifier.startsWith(`${entry}/`),
  );
}

function readStaticString(node: EstreeNode | null | undefined): string | undefined {
  const target = unwrapExpression(node ?? undefined);
  if (!target) return undefined;
  if (target.type === "Literal" && typeof target.value === "string") return target.value;
  if (
    target.type === "TemplateLiteral"
    && Array.isArray(target.quasis)
    && target.quasis.length === 1
    && (!target.expressions || target.expressions.length === 0)
  ) {
    return target.quasis[0]?.value?.cooked ?? target.quasis[0]?.value?.raw;
  }
  if (target.type === "BinaryExpression" && target.operator === "+") {
    const left = readStaticString(target.left);
    const right = readStaticString(target.right);
    if (left !== undefined && right !== undefined) return `${left}${right}`;
  }
  return undefined;
}

function readActionPatternString(node: EstreeNode | null | undefined, stringVars?: ReadonlyMap<string, string>): string | undefined {
  const target = unwrapExpression(node ?? undefined);
  if (!target) return undefined;
  if (target.type === "Literal" && typeof target.value === "string") return target.value;
  if (target.type === "Identifier" && typeof target.name === "string" && stringVars?.has(target.name)) {
    return stringVars.get(target.name);
  }
  if (target.type === "TemplateLiteral" && Array.isArray(target.quasis) && target.quasis.length > 0) {
    return target.quasis.map((part) => part.value?.cooked ?? part.value?.raw ?? "").join("${}");
  }
  if (target.type === "BinaryExpression" && target.operator === "+") {
    const left = readActionPatternString(target.left, stringVars);
    const right = readActionPatternString(target.right, stringVars);
    if (left !== undefined || right !== undefined) return `${left ?? ""}${right ?? ""}`;
  }
  return undefined;
}

function unwrapExpression(node: EstreeNode | undefined): EstreeNode | undefined {
  let current = node;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.expression;
  }
  return current;
}

function readIdentifierName(node: EstreeNode | undefined): string | undefined {
  const target = unwrapExpression(node);
  if (!target) return undefined;
  if (target.type === "Identifier" && typeof target.name === "string") return target.name;
  if (
    target.type === "MemberExpression" &&
    !target.computed &&
    target.property?.type === "Identifier" &&
    typeof target.property.name === "string"
  ) {
    return target.property.name;
  }
  return undefined;
}

function collectIdentifierNames(node: EstreeNode | undefined, out: string[] = []): readonly string[] {
  const target = unwrapExpression(node);
  if (!target) return out;
  const direct = readIdentifierName(target);
  if (direct) {
    out.push(direct);
    return out;
  }
  if (target.type === "BinaryExpression" && (target.operator === "+" || target.operator === "-")) {
    collectIdentifierNames(target.left, out);
    collectIdentifierNames(target.right, out);
  }
  return out;
}

function isPropertyNamed(node: EstreeNode, name: string): boolean {
  if (!node.computed && node.property?.type === "Identifier") return node.property.name === name;
  return Boolean(node.computed && node.property?.type === "Literal" && node.property.value === name);
}

function isFetchCallee(node: EstreeNode | undefined, aliases?: ReadonlySet<string>): boolean {
  const target = unwrapExpression(node);
  if (!target) return false;
  if (target.type === "Identifier" && (target.name === "fetch" || Boolean(target.name && aliases?.has(target.name)))) {
    return true;
  }
  if (
    target.type === "MemberExpression" &&
    isPropertyNamed(target, "fetch") &&
    unwrapExpression(target.object)?.type === "Identifier" &&
    (unwrapExpression(target.object)!.name === "window" || unwrapExpression(target.object)!.name === "globalThis")
  ) {
    return true;
  }
  return false;
}

function isSendBeaconCallee(node: EstreeNode | undefined): boolean {
  const target = unwrapExpression(node);
  if (!target || target.type !== "MemberExpression" || !isPropertyNamed(target, "sendBeacon")) return false;
  const obj = unwrapExpression(target.object);
  if (obj?.type === "Identifier" && obj.name === "navigator") return true;
  return Boolean(
    obj?.type === "MemberExpression"
    && isPropertyNamed(obj, "navigator")
    && unwrapExpression(obj.object)?.type === "Identifier"
    && (unwrapExpression(obj.object)!.name === "window" || unwrapExpression(obj.object)!.name === "globalThis"),
  );
}

function isRequireCallee(node: EstreeNode | undefined): boolean {
  const target = unwrapExpression(node);
  if (!target) return false;
  if (target.type === "Identifier" && target.name === "require") return true;
  return Boolean(
    target.type === "MemberExpression"
    && isPropertyNamed(target, "require")
    && unwrapExpression(target.object)?.type === "Identifier"
    && (unwrapExpression(target.object)!.name === "module" || unwrapExpression(target.object)!.name === "globalThis"),
  );
}

const noForbiddenImportsRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid server, database, host, server-pricing, testing, Node builtin imports, require(), dynamic import(expr), and Node environment reads in storefront client source.",
    },
  },
  create(context) {
    const checkSpecifier = (node: EstreeNode, source: EstreeNode | null | undefined): void => {
      const value = readStaticString(source);
      if (value && isForbiddenSpecifier(value)) {
        context.report({
          node,
          message: `Storefront client source must not import server or host module "${value}". Use @openlup/platform/storefront or typed starter operations instead.`,
        });
      }
    };
    return {
      ImportDeclaration(node) {
        checkSpecifier(node, node.source);
      },
      ExportNamedDeclaration(node) {
        checkSpecifier(node, node.source);
      },
      ExportAllDeclaration(node) {
        checkSpecifier(node, node.source);
      },
      ImportExpression(node) {
        const value = readStaticString(node.source);
        if (!value) {
          context.report({
            node,
            message: "Storefront client source must use a static literal specifier in import(...).",
          });
          return;
        }
        checkSpecifier(node, node.source);
      },
      TSImportEqualsDeclaration(node) {
        const ref = node.moduleReference;
        if (ref?.type === "TSExternalModuleReference") {
          const value = readStaticString(ref.expression);
          if (!value || isForbiddenSpecifier(value)) {
            context.report({
              node,
              message: `Storefront client source must not use import = require(${value ? `"${value}"` : "..."}) for server or Node modules.`,
            });
          }
        }
      },
      CallExpression(node) {
        if (!isRequireCallee(node.callee)) return;
        const firstArg = readStaticString(node.arguments?.[0]);
        if (!firstArg || isForbiddenSpecifier(firstArg)) {
          context.report({
            node,
            message: `Storefront client source must not call require(${firstArg ? `"${firstArg}"` : "..."}).`,
          });
        }
      },
      MemberExpression(node) {
        const obj = unwrapExpression(node.object);
        if (obj?.type === "Identifier" && obj.name === "process" && isPropertyNamed(node, "env")) {
          context.report({
            node,
            message: "Storefront client source must not read " + "process" + ".env directly.",
          });
        }
      },
    };
  },
};

const ACTION_URL_PATTERN = /(?:^|\/)api\/actions(?:\/|$)/u;

const noDirectActionFetchRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid direct fetch, Request, or sendBeacon calls to /api/actions/* in storefront view modules.",
    },
  },
  create(context) {
    const fetchAliases = new Set<string>();
    const stringVars = new Map<string, string>();
    const checkActionUrl = (node: EstreeNode, firstArg: EstreeNode | undefined): void => {
      const resolved = readActionPatternString(firstArg, stringVars);
      if (resolved && ACTION_URL_PATTERN.test(resolved)) {
        context.report({
          node,
          message: "Do not call /api/actions/* directly with fetch(); use the typed starter transport helper (act / actWithNewKey).",
        });
      }
    };
    return {
      VariableDeclarator(node) {
        const idName = node.id?.type === "Identifier" ? node.id.name : undefined;
        if (!idName || !node.init) return;
        if (isFetchCallee(node.init, fetchAliases)) fetchAliases.add(idName);
        const text = readActionPatternString(node.init, stringVars);
        if (text !== undefined) stringVars.set(idName, text);
      },
      CallExpression(node) {
        if (!isFetchCallee(node.callee, fetchAliases) && !isSendBeaconCallee(node.callee)) return;
        checkActionUrl(node, node.arguments?.[0]);
      },
      NewExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (callee?.type === "Identifier" && callee.name === "Request") {
          checkActionUrl(node, node.arguments?.[0]);
        }
      },
    };
  },
};

function isMinorScaleLiteral(node: EstreeNode | undefined): boolean {
  const target = unwrapExpression(node);
  return Boolean(target?.type === "Literal" && (target.value === 100 || target.value === 0.01));
}

const noMinorUnitMathRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid multiplying or dividing monetary amounts by 100 or 0.01 in storefront client source.",
    },
  },
  create(context) {
    return {
      BinaryExpression(node) {
        if (node.operator !== "/" && node.operator !== "*") return;
        const leftIsScale = isMinorScaleLiteral(node.left);
        const rightIsScale = isMinorScaleLiteral(node.right);
        if (node.operator === "/" && !rightIsScale) return;
        if (node.operator === "*" && !leftIsScale && !rightIsScale) return;
        const scaleValue = rightIsScale
          ? (unwrapExpression(node.right)?.value as number)
          : (unwrapExpression(node.left)?.value as number);
        const other = rightIsScale ? node.left : node.right;
        const matchedName = collectIdentifierNames(other).find((name) => MONEY_IDENTIFIER_PATTERN.test(name));
        if (matchedName) {
          context.report({
            node,
            message: `Avoid minor-unit arithmetic (${node.operator} ${scaleValue}) on "${matchedName}". Use formatDecimalAmount / toDisplayAmount from @openlup/platform/storefront.`,
          });
        }
      },
    };
  },
};

/**
 * Build an ESLint 9 flat-configuration array enforcing deny-list storefront client boundaries.
 *
 * Allows `React.lazy(...)`, third-party UI packages, browser-safe `@openlup/platform/pricing/browser`
 * and `@openlup/platform/pricing/contracts`, and ordinary non-monetary UI arithmetic.
 *
 * @experimental
 */
export function createStorefrontEslintConfig(
  options: StorefrontEslintConfigOptions = {},
): readonly StorefrontEslintFlatConfigEntry[] {
  const files = options.files ?? ["owned/client/src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"];
  const ignores = options.ignores ?? [
    "**/dist/**",
    "**/dist-server/**",
    "**/node_modules/**",
    "**/*.test.{ts,tsx}",
    "**/*.spec.{ts,tsx}",
  ];
  const severity = options.severity ?? "error";
  return [
    {
      name: "openlup/storefront-guardrails",
      files,
      ignores,
      plugins: {
        "openlup-storefront": {
          rules: {
            "no-forbidden-imports": noForbiddenImportsRule,
            "no-direct-action-fetch": noDirectActionFetchRule,
            "no-minor-unit-math": noMinorUnitMathRule,
          },
        },
      },
      rules: {
        "openlup-storefront/no-forbidden-imports": severity,
        "openlup-storefront/no-direct-action-fetch": severity,
        "openlup-storefront/no-minor-unit-math": severity,
      },
    },
  ];
}
