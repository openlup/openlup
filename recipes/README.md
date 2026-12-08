# OpenLup Provider Recipes

Status: current guidance for OpenLup 1.x.

The OpenLup provider recipe catalog lives in its dedicated public repository:

- **Public catalog:** https://github.com/openlup/recipes

## 3-tier provider architecture

OpenLup separates platform contracts, built-in reference adapters, and the public provider catalog into three tiers:

| Tier | Where it lives | What it provides |
| --- | --- | --- |
| **Tier 1 — Platform enablers** | `@openlup/platform` | Vendor-neutral domain ports, `@openlup/platform/adapter-kit`, `@openlup/platform/recipe-guardrails` (`RECIPE_SCHEMA_V1`, `CSP_SCHEMA_V1`), `@openlup/platform/*/testing` conformance runners, and the `openlup recipe` CLI + MCP server. |
| **Tier 2 — Built-in platform adapters** | `@openlup/platform` (opt-in subpaths) | Built-in opt-in reference adapters shipped inside `@openlup/platform` as contract witnesses. Surface them alongside catalog recipes with `--include-platform`. |
| **Tier 3 — Public zero-SDK recipe catalog** | https://github.com/openlup/recipes | Source-owned, zero-SDK provider adapters that adopters copy into `owned/adapters/<domain>/<provider>` and verify offline against their installed `@openlup/platform`. |

## Live catalog coverage

The public `openlup/recipes` catalog lists every recipe with its domain, status and
platform range in its [`index.json`](https://github.com/openlup/recipes/blob/main/index.json),
and its [`compatibility-matrix.json`](https://github.com/openlup/recipes/blob/main/compatibility-matrix.json)
records the `@openlup/platform` versions each recipe was verified against. Read the
counts there rather than from this page. Every recipe is verified offline only; no
provider is qualified live by a recipe.

Recipes include a channel connector (`channels/shopify`), a Polish company identity
lookup (`company-identity/ceidg`) and a Polish invoicing provider
in the `invoicing` domain, alongside the post-purchase domains (`returns`, `risk`,
`support`) that build on the `ExternalFraudPort`, `DisputeAutomationPort`,
`ReturnsPort` and `HelpdeskPort` contracts shipped in 1.9.0.

## CLI and MCP workflow

Use `@openlup/platform`'s `openlup recipe` CLI to discover, inspect, plan, install, verify, and audit provider recipes. Pass `--ref <sha|tag>` with `--registry official` to pin an exact commit SHA or release tag from `openlup/recipes`:

```bash
# 1. Discover Tier 3 catalog recipes together with Tier 2 built-in platform adapters
npx --no -- openlup recipe list --registry official --include-platform
npx --no -- openlup recipe list --registry official --domain payments --capability refunds --json

# 2. Inspect a recipe manifest, capabilities, egress origins, and compatibility before installing
npx --no -- openlup recipe show payments/<provider> --registry official --ref <sha|tag>

# 3. Generate a merged Store Wiring Plan and check domain/environment conflicts
npx --no -- openlup recipe plan payments/<provider> shipping/<provider> --registry official --include-platform --env test

# 4. Copy into owned/adapters/<domain>/<provider> (SHA-256 fileDigests verified) and run offline verification
npx --no -- openlup recipe add payments/<provider> --registry official --ref <sha|tag> --verify

# 5. Audit installed adapters for seam wiring, CSP coverage, provenance integrity, and Stage 4 status
npx --no -- openlup recipe doctor --json

# 6. Run the read-only stdio JSON-RPC 2.0 MCP server for coding agents
npx --no -- openlup recipe mcp --registry official --ref <sha|tag>
```

Remote `--registry` access is explicit opt-in over HTTPS with redirect refusal, `compatibility-matrix.json` checks, and SHA-256 `fileDigests` verification before any byte is written to disk. `openlup recipe mcp` runs strictly offline by default unless `--registry` is explicitly passed.

## Documentation and contributing

- Adopter workflow: [Install or scaffold a provider recipe](../packages/core/docs/guide/how-to/extend/provider-recipes.md)
- Provider recipe contract: [Architecture and extensions](../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#provider-recipe-contract)
- Contributing new recipes or updating existing ones: open issues and pull requests in https://github.com/openlup/recipes.
