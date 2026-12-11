/**
 * Declarative ast-grep rule descriptor for merchant storefront client source.
 *
 * @experimental
 */
export interface StorefrontAstGrepRule {
  readonly id: string;
  readonly language: "typescript" | "tsx";
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly pattern: string;
}

/**
 * Minimal ESTree node shape inspected by the packaged storefront ESLint rules.
 *
 * @experimental
 */
interface EstreeNode {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly operator?: string;
  readonly source?: EstreeNode | null;
  readonly callee?: EstreeNode;
  readonly object?: EstreeNode;
  readonly property?: EstreeNode;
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

const FORBIDDEN_EXACT_OR_SUBPATH = [
  "pg",
  "@openlup/platform/commerce/server",
  "@openlup/platform/postgres",
  "@openlup/platform/storefront/testing",
  "@openlup/platform/pricing",
] as const;

const HOST_IMPORT_PATTERN = /(?:^|\/)(?:_managed\/)?host(?:\/|$)/u;
const MONEY_IDENTIFIER_PATTERN = /(?:Minor|Cents|Amount|Price|Total|Subtotal|Tax|Shipping|Discount)$|^(?:amount|price|total|subtotal|tax|shipping|discount|minor|cents)(?:[A-Z_]|$)/u;

function isForbiddenSpecifier(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (HOST_IMPORT_PATTERN.test(specifier)) return true;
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
  return undefined;
}

function readIdentifierName(node: EstreeNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property?.type === "Identifier" &&
    typeof node.property.name === "string"
  ) {
    return node.property.name;
  }
  return undefined;
}

function isFetchCallee(node: EstreeNode | undefined): boolean {
  if (!node) return false;
  if (node.type === "Identifier" && node.name === "fetch") return true;
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property?.type === "Identifier" &&
    node.property.name === "fetch" &&
    node.object?.type === "Identifier" &&
    (node.object.name === "window" || node.object.name === "globalThis")
  ) {
    return true;
  }
  return false;
}

const noForbiddenImportsRule: StorefrontEslintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid server, database, host, pricing, testing, and Node builtin imports in storefront client source.",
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
        if (!leftIs100 && !rightIs100) return;
        const other = leftIs100 ? node.right : node.left;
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
export const STOREFRONT_AST_GREP_RULES: readonly StorefrontAstGrepRule[] = Object.freeze([
  {
    id: "storefront-no-direct-action-fetch",
    language: "tsx",
    severity: "error",
    message: "Use the typed starter transport helper instead of calling fetch('/api/actions/...') directly.",
    pattern: "fetch($URL, $$$)",
  },
  {
    id: "storefront-no-server-imports",
    language: "tsx",
    severity: "error",
    message: "Storefront client source must not import server, database, host, or Node builtin modules.",
    pattern: "import $$$ from $MOD",
  },
  {
    id: "storefront-no-minor-unit-math",
    language: "tsx",
    severity: "error",
    message: "Use formatDecimalAmount / toDisplayAmount instead of dividing or multiplying monetary amounts by 100.",
    pattern: "$AMOUNT / 100",
  },
]);

/**
 * Build an ESLint 9 flat-configuration array enforcing deny-list storefront client boundaries.
 *
 * Allows `React.lazy(...)`, third-party UI packages, and ordinary non-monetary UI arithmetic.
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
