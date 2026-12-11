/**
 * Declarative ast-grep rule descriptor (compatible with ast-grep YAML rules)
 * for merchant storefront client source.
 *
 * @experimental
 */
export interface StorefrontAstGrepRule {
  readonly id: string;
  readonly language: "typescript" | "tsx";
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly rule: Readonly<Record<string, unknown>>;
  readonly constraints?: Readonly<Record<string, { readonly regex: string }>>;
}

interface EstreeNode {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly operator?: string;
  readonly source?: EstreeNode | null;
  readonly callee?: EstreeNode;
  readonly object?: EstreeNode;
  readonly property?: EstreeNode;
  readonly expression?: EstreeNode;
  readonly computed?: boolean;
  readonly left?: EstreeNode;
  readonly right?: EstreeNode;
  readonly arguments?: readonly EstreeNode[];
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
  "@openlup/platform/data",
  "@openlup/platform/migrations",
  "@openlup/platform/lifecycle",
  "@openlup/platform/postgres",
  "@openlup/platform/commerce/server",
  "@openlup/platform/storefront/testing",
] as const;

const FORBIDDEN_PLATFORM_ROLE_SUBPATH = /^@openlup\/platform\/[^/]+\/(?:server|postgres|testing)(?:\/|$)/u;
const HOST_IMPORT_PATTERN = /(?:^|\/)\.\.\/(?:_managed\/)?host(?:\/|$)/u;
const MONEY_IDENTIFIER_PATTERN = /(?:Minor|_minor|Cents|_cents|Amount|_amount|Price|_price|Subtotal|_subtotal)$|^(?:amount|price|subtotal|total|tax|shipping|discount|minor|cents)$/u;

function isForbiddenSpecifier(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (HOST_IMPORT_PATTERN.test(specifier)) return true;
  if (FORBIDDEN_PLATFORM_ROLE_SUBPATH.test(specifier)) return true;
  if (FORBIDDEN_EXACT_ONLY.some((entry) => specifier === entry)) return true;
  return FORBIDDEN_EXACT_OR_SUBPATH.some(
    (entry) => specifier === entry || specifier.startsWith(`${entry}/`),
  );
}

function readStaticString(node: EstreeNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && Array.isArray(node.quasis) && node.quasis.length > 0) {
    return node.quasis.map((part) => part.value?.cooked ?? part.value?.raw ?? "").join("${}");
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = readStaticString(node.left);
    const right = readStaticString(node.right);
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

function isFetchCallee(node: EstreeNode | undefined): boolean {
  const target = unwrapExpression(node);
  if (!target) return false;
  if (target.type === "Identifier" && target.name === "fetch") return true;
  if (
    target.type === "MemberExpression" &&
    !target.computed &&
    target.property?.type === "Identifier" &&
    target.property.name === "fetch" &&
    target.object?.type === "Identifier" &&
    (target.object.name === "window" || target.object.name === "globalThis")
  ) {
    return true;
  }
  return false;
}

const noForbiddenImportsRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid server, database, host, server-pricing, testing, and Node builtin imports in storefront client source.",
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
        checkSpecifier(node, node.source);
      },
    };
  },
};

const noDirectActionFetchRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid direct fetch calls to /api/actions/* in storefront view modules.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isFetchCallee(node.callee)) return;
        const firstArg = readStaticString(node.arguments?.[0]);
        if (firstArg && /(?:^|\/)api\/actions(?:\/|$)/u.test(firstArg)) {
          context.report({
            node,
            message: "Do not call /api/actions/* directly with fetch(); use the typed starter transport helper (act / actWithNewKey).",
          });
        }
      },
    };
  },
};

const noMinorUnitMathRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid multiplying or dividing monetary amounts by 100 in storefront client source.",
    },
  },
  create(context) {
    return {
      BinaryExpression(node) {
        if (node.operator !== "/" && node.operator !== "*") return;
        const leftIs100 = node.left?.type === "Literal" && node.left.value === 100;
        const rightIs100 = node.right?.type === "Literal" && node.right.value === 100;
        if (node.operator === "/" && !rightIs100) return;
        if (node.operator === "*" && !leftIs100 && !rightIs100) return;
        const other = rightIs100 ? node.left : node.right;
        const name = readIdentifierName(other);
        if (name && MONEY_IDENTIFIER_PATTERN.test(name)) {
          context.report({
            node,
            message: `Avoid minor-unit arithmetic (${node.operator} 100) on "${name}". Use formatDecimalAmount / toDisplayAmount from @openlup/platform/storefront.`,
          });
        }
      },
    };
  },
};

/**
 * Packaged deny-list ast-grep rules for merchant storefront client source.
 *
 * @experimental
 */
export const STOREFRONT_AST_GREP_RULES: readonly StorefrontAstGrepRule[] = Object.freeze<readonly StorefrontAstGrepRule[]>([
  {
    id: "storefront-no-direct-action-fetch",
    language: "tsx",
    severity: "error",
    message: "Use the typed starter transport helper instead of calling fetch('/api/actions/...') directly.",
    rule: {
      any: [
        { pattern: "fetch($URL)" },
        { pattern: "fetch($URL, $$$)" },
      ],
    },
    constraints: {
      URL: { regex: "(?:^|/)api/actions(?:/|$)" },
    },
  },
  {
    id: "storefront-no-server-imports",
    language: "tsx",
    severity: "error",
    message: "Storefront client source must not import server, database, host, or Node builtin modules.",
    rule: {
      kind: "import_statement",
      has: {
        field: "source",
        regex: "^['\"](?:node:|pg(?:['\"]|/)|(?:\\.\\./)+(?:_managed/)?host(?:/|['\"])|@openlup/platform/(?:data|migrations|lifecycle|postgres|pricing['\"]|[^'\"]+/(?:server|postgres|testing)))",
      },
    },
  },
  {
    id: "storefront-no-minor-unit-math",
    language: "tsx",
    severity: "error",
    message: "Use formatDecimalAmount / toDisplayAmount instead of dividing or multiplying monetary amounts by 100.",
    rule: {
      any: [
        { pattern: "$AMOUNT / 100" },
        { pattern: "$AMOUNT * 100" },
        { pattern: "100 * $AMOUNT" },
      ],
    },
    constraints: {
      AMOUNT: {
        regex: "(?:Minor|_minor|Cents|_cents|Amount|_amount|Price|_price|Subtotal|_subtotal)$|(?:^|\\.)(?:amount|price|subtotal|total|tax|shipping|discount|minor|cents)$",
      },
    },
  },
]);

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
  const files = options.files ?? ["owned/client/src/**/*.{ts,tsx,js,jsx}"];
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
