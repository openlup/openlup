### Provider recipe guardrails subpath and forward-tolerant manifest v1.1

`@openlup/platform/recipe-guardrails` (`experimental`) now exports the
single-source `RECIPE_SCHEMA_V1` (forward-tolerant `x-*` extensions, slug
`domain`, optional `wiring`, `credentials`, `capabilityTags`, and
`providerApiVersion`), hardened `CSP_SCHEMA_V1`, `validateRecipeManifest()`,
`validateRecipeCspManifest()`, `RECIPE_AST_GREP_RULES`,
`createRecipeEslintConfig()`, and `discoverTier2PlatformProviders()`.

Migration: Existing v1 recipe manifests remain valid with `"schemaVersion": 1`.
Recipe tests can import `validateRecipeManifest` and `validateRecipeCspManifest`
directly from `@openlup/platform/recipe-guardrails` instead of reading
`../../schema/*.json` from disk.
