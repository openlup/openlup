/**
 * Single-source validation, JSON schemas, Tier 2 provider descriptors,
 * ast-grep rule packs, and plain ESLint flat-config rules for OpenLup Provider Recipes.
 */

import {
  CSP_ORIGIN_PATTERN,
  CSP_SCHEMA_V1,
  RECIPE_AST_GREP_RULES,
  RECIPE_SCHEMA_V1,
  discoverTier2PlatformProviders,
  type JsonSchemaNode,
  type RecipeBrowserWiring,
  type RecipeCredentialSpec,
  type RecipeCredentialTarget,
  type RecipeWebhookRoute,
  type RecipeWiring,
  type Tier2ProviderDescriptor,
} from "./schemas.js";

export {
  CSP_ORIGIN_PATTERN,
  CSP_SCHEMA_V1,
  RECIPE_AST_GREP_RULES,
  RECIPE_SCHEMA_V1,
  discoverTier2PlatformProviders,
  type JsonSchemaNode,
  type RecipeBrowserWiring,
  type RecipeCredentialSpec,
  type RecipeCredentialTarget,
  type RecipeWebhookRoute,
  type RecipeWiring,
  type Tier2ProviderDescriptor,
};

export interface RecipeValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface RecipeEslintConfigOptions {
  /** Prefix of recipe directory relative to repository root (e.g. "recipes/" in monorepo, "" in standalone openlup/recipes). */
  readonly rootPrefix?: string;
}

export interface RecipeEslintFlatConfigEntry {
  readonly files: readonly string[];
  readonly rules: Readonly<Record<string, unknown>>;
}

function resolveSchemaRef(
  ref: string,
  rootSchema: JsonSchemaNode,
): JsonSchemaNode | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const parts = ref.slice(2).split("/");
  let current: unknown = rootSchema;
  for (const part of parts) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current && typeof current === "object"
    ? (current as JsonSchemaNode)
    : undefined;
}

function isIsoDateTime(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function validateAgainstJsonSchema(
  value: unknown,
  schema: JsonSchemaNode,
  rootSchema: JsonSchemaNode = schema,
  path = "$",
): string[] {
  const errors: string[] = [];
  if (schema.$ref) {
    const resolved = resolveSchemaRef(schema.$ref, rootSchema);
    if (!resolved) {
      return [`${path}: unresolved $ref ${schema.$ref}`];
    }
    return validateAgainstJsonSchema(value, resolved, rootSchema, path);
  }

  if (Object.hasOwn(schema, "const") && value !== schema.const) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
    return errors;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
    return errors;
  }

  if (schema.type) {
    const validType =
      (schema.type === "object" &&
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)) ||
      (schema.type === "array" && Array.isArray(value)) ||
      (schema.type === "string" && typeof value === "string") ||
      (schema.type === "boolean" && typeof value === "boolean") ||
      (schema.type === "number" &&
        typeof value === "number" &&
        Number.isFinite(value)) ||
      (schema.type === "integer" &&
        typeof value === "number" &&
        Number.isInteger(value));
    if (!validType) {
      errors.push(`${path}: expected ${schema.type}`);
      return errors;
    }
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: length must be >= ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: length must be <= ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern, "u");
      if (!re.test(value)) {
        errors.push(`${path}: does not match pattern ${schema.pattern}`);
      }
    }
    if (schema.format === "date-time" && !isIsoDateTime(value)) {
      errors.push(`${path}: must be a valid RFC 3339 date-time`);
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: must have at least ${schema.minItems} item(s)`);
    }
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i += 1) {
        const key = JSON.stringify(value[i]);
        if (seen.has(key)) {
          errors.push(`${path}[${i}]: duplicate item`);
        }
        seen.add(key);
      }
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(
          ...validateAgainstJsonSchema(
            value[i],
            schema.items,
            rootSchema,
            `${path}[${i}]`,
          ),
        );
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (schema.required) {
      for (const req of schema.required) {
        if (!Object.hasOwn(obj, req)) {
          errors.push(`${path}.${req}: required property missing`);
        }
      }
    }

    const patternEntries = schema.patternProperties
      ? Object.entries(schema.patternProperties).map(
          ([pat, sub]) => [new RegExp(pat, "u"), sub] as const,
        )
      : [];

    for (const key of Object.keys(obj)) {
      let matched = false;
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        matched = true;
        errors.push(
          ...validateAgainstJsonSchema(
            obj[key],
            schema.properties[key]!,
            rootSchema,
            `${path}.${key}`,
          ),
        );
      }
      for (const [re, subSchema] of patternEntries) {
        if (re.test(key)) {
          matched = true;
          errors.push(
            ...validateAgainstJsonSchema(
              obj[key],
              subSchema,
              rootSchema,
              `${path}.${key}`,
            ),
          );
        }
      }
      if (!matched) {
        if (schema.additionalProperties === false) {
          errors.push(`${path}.${key}: additional property not allowed`);
        } else if (
          schema.additionalProperties &&
          typeof schema.additionalProperties === "object"
        ) {
          errors.push(
            ...validateAgainstJsonSchema(
              obj[key],
              schema.additionalProperties,
              rootSchema,
              `${path}.${key}`,
            ),
          );
        }
      }
    }
  }

  if (schema.allOf) {
    for (const sub of schema.allOf) {
      if (sub.if && sub.then) {
        const ifErrors = validateAgainstJsonSchema(
          value,
          sub.if,
          rootSchema,
          path,
        );
        if (ifErrors.length === 0) {
          errors.push(
            ...validateAgainstJsonSchema(value, sub.then, rootSchema, path),
          );
        }
      } else {
        errors.push(...validateAgainstJsonSchema(value, sub, rootSchema, path));
      }
    }
  }

  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateRecipeManifest(
  manifest: unknown,
): RecipeValidationResult {
  const errors = validateAgainstJsonSchema(
    manifest,
    RECIPE_SCHEMA_V1,
    RECIPE_SCHEMA_V1,
    "$",
  );

  if (
    manifest !== null &&
    typeof manifest === "object" &&
    !Array.isArray(manifest)
  ) {
    const obj = manifest as Record<string, unknown>;
    if (
      typeof obj.id === "string" &&
      typeof obj.domain === "string" &&
      !obj.id.startsWith(`${obj.domain}/`)
    ) {
      errors.push(
        `$.id: must start with declared domain prefix "${obj.domain}/"`,
      );
    }

    const browserSurface = isRecord(obj.browserSurface)
      ? obj.browserSurface
      : undefined;
    const wiring = isRecord(obj.wiring) ? obj.wiring : undefined;
    if (
      browserSurface?.kind === "adapter-component" &&
      wiring !== undefined &&
      !wiring.browser
    ) {
      errors.push(
        '$.wiring.browser: required when browserSurface.kind is "adapter-component"',
      );
    }

    if (Array.isArray(obj.credentials)) {
      for (let i = 0; i < obj.credentials.length; i += 1) {
        const cred = isRecord(obj.credentials[i])
          ? obj.credentials[i]
          : undefined;
        if (cred?.target === "browser" && cred.secret === true) {
          errors.push(
            `$.credentials[${i}].secret: browser credentials must set secret: false`,
          );
        }
      }
    }

    const hasPathTraversal = (value: unknown): boolean =>
      typeof value === "string" &&
      (value.startsWith("/") ||
        value.includes("\\") ||
        value.split("/").some((seg) => seg === ".."));

    if (wiring && hasPathTraversal(wiring.starterSeam)) {
      errors.push(
        `$.wiring.starterSeam: path traversal is not allowed ("${String(wiring.starterSeam)}")`,
      );
    }

    const files = isRecord(obj.files) ? obj.files : undefined;
    if (files && Array.isArray(files.allFiles)) {
      const all = new Set(
        files.allFiles.filter((f): f is string => typeof f === "string"),
      );
      for (const f of all) {
        if (hasPathTraversal(f)) {
          errors.push(
            `$.files.allFiles: path traversal is not allowed ("${f}")`,
          );
        }
      }
      const mustInclude = [
        ["files.serverEntry", files.serverEntry],
        ["files.clientContract", files.clientContract],
        ["files.conformanceTest", files.conformanceTest],
        ["files.mountProofTest", files.mountProofTest],
        ["files.liveQualificationDoc", files.liveQualificationDoc],
        ["browserSurface.entry", browserSurface?.entry],
        ["browserSurface.cspManifest", browserSurface?.cspManifest],
      ] as const;
      for (const [label, filePath] of mustInclude) {
        if (typeof filePath === "string") {
          if (hasPathTraversal(filePath)) {
            errors.push(
              `$.${label}: path traversal is not allowed ("${filePath}")`,
            );
          }
          if (!all.has(filePath)) {
            errors.push(
              `$.files.allFiles: must include declared ${label} ("${filePath}")`,
            );
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function validateRecipeCspManifest(
  manifest: unknown,
): RecipeValidationResult {
  const errors = validateAgainstJsonSchema(
    manifest,
    CSP_SCHEMA_V1,
    CSP_SCHEMA_V1,
    "$",
  );
  return { ok: errors.length === 0, errors };
}

export function createRecipeEslintConfig(
  options: RecipeEslintConfigOptions = {},
): readonly RecipeEslintFlatConfigEntry[] {
  const prefix = options.rootPrefix ?? "recipes/";
  const normalizedPrefix =
    prefix.length > 0 && !prefix.endsWith("/") ? `${prefix}/` : prefix;

  const basePatterns = [
    {
      regex: "^(?:\\.\\./){2,}",
      message:
        "Provider recipe code must not escape its own recipe root (provider recipe contract).",
    },
    {
      regex: "^(?:@/|#|\\./.*\\.\\.)",
      message:
        "Provider recipes may only import public @openlup/* subpaths, Node built-ins (server only), and recipe-local relative modules.",
    },
  ];

  return [
    {
      files: [
        `${normalizedPrefix}*/*/server/**/*.{ts,tsx}`,
        `${normalizedPrefix}*/*/core/**/*.{ts,tsx}`,
        `${normalizedPrefix}*/*/browser/**/*.{ts,tsx}`,
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [...basePatterns],
          },
        ],
      },
    },
    {
      files: [`${normalizedPrefix}*/*/browser/**/*.{ts,tsx}`],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              ...basePatterns,
              {
                regex: "^node:",
                message:
                  "Provider recipe browser modules must not import Node built-ins (provider recipe contract).",
              },
              {
                regex: "^\\.\\./server(?:/|$)",
                message:
                  "Provider recipe browser modules must not import ../server (provider recipe contract).",
              },
            ],
          },
        ],
      },
    },
  ];
}
