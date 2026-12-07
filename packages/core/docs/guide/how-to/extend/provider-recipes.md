# Install or scaffold a provider recipe

Install a code-owned, zero-SDK provider adapter into your application's `owned/adapters/<domain>/<provider>` tree, plan multi-provider wiring, audit installed adapters, or scaffold a new provider recipe from scratch and verify it offline before wiring credentials.

## 3-tier provider model

OpenLup organizes provider integrations into three tiers:

1. **Tier 1 (Platform enablers in `@openlup/platform`):** Vendor-neutral domain ports, `@openlup/platform/adapter-kit`, `@openlup/platform/recipe-guardrails` (`RECIPE_SCHEMA_V1` and `CSP_SCHEMA_V1`), `@openlup/platform/*/testing` conformance runners, and the `openlup recipe` CLI and MCP server.
2. **Tier 2 (Built-in opt-in platform adapters):** Opt-in reference adapters shipped inside `@openlup/platform` as contract witnesses. Include them in discovery and planning with `--include-platform`.
3. **Tier 3 (Public zero-SDK catalog):** Code-owned provider recipes published in `openlup/recipes` on GitHub (see [recipes/README.md](https://github.com/openlup/openlup/blob/openlup-core-v1.8.0/recipes/README.md)) across 13 active domains: `payments`, `fulfillment`, `shipping`, `tracking`, `address`, `tax`, `communications`, `analytics`, `accounting`, `invoicing`, `company-identity`, `observability`, and `channels`.

Use a provider recipe when you need to integrate an external service without adding third-party vendor SDKs or modifying platform internals:

- **Code-owned:** `openlup recipe add` copies plain TypeScript source files into `owned/adapters/<domain>/<provider>`. You own, audit, and customize the code directly.
- **Isolated by the provider recipe contract:** Recipe runtime files import only declared public exports of `@openlup/core`, `@openlup/platform`, and `@openlup/outbox`, Node built-ins (in server modules only), and local relative files. Credentials and `fetchImpl` are injected explicitly at composition time.
- **Offline-verified first:** Every recipe ships with manifest parity, static isolation, isolated TypeScript typecheck, and offline Vitest conformance and mount-proof suites (Stages 1–3).

## Discover and inspect recipes

List recipes from the official public catalog (`--registry official`) or a local checkout (`--catalog <dir>`), filter by domain, maturity status, region, or capability tag, and optionally include Tier 2 built-in platform adapters (`--include-platform`):

```bash
npx --no -- openlup recipe list --registry official --include-platform
npx --no -- openlup recipe list --registry official --domain payments --capability refunds --json
npx --no -- openlup recipe show payments/<provider> --registry official --ref <sha|tag>
```

Browse the live provider list in `openlup/recipes` on GitHub (linked from [recipes/README.md](https://github.com/openlup/openlup/blob/openlup-core-v1.8.0/recipes/README.md)). Remote `--registry` access is explicit opt-in over HTTPS with redirect refusal; pass `--ref <sha|tag>` to pin an immutable commit SHA or tag. Add `--json` for single-object machine-readable output (`formatVersion: 1`).

## Plan multi-provider wiring

Before installing a set of providers, generate a merged Store Wiring Plan and check for domain, environment, or capability conflicts:

```bash
npx --no -- openlup recipe plan payments/<provider> shipping/<provider> --registry official --include-platform --env test
```

`openlup recipe plan` merges required host seams, egress origins, webhook routes, and CSP directives for the selected Tier 2 and Tier 3 providers (`--env test|live`) and exits `1` when a single-provider domain conflict or incompatible combination is detected.

## Install and verify a catalog recipe

Install a recipe into `owned/adapters/<domain>/<provider>` and run offline verification in one step:

```bash
npx --no -- openlup recipe add payments/<provider> --registry official --ref <sha|tag> --verify
```

Before writing any byte to disk, remote installs check `compatibility-matrix.json` against your installed `@openlup/platform` version (refusing incompatible or unverified entries unless `--allow-unverified` is passed) and verify the SHA-256 `fileDigests` of `recipe.json` and every declared file. `openlup recipe add` also refuses non-empty destinations unless `--force` is passed, refuses symlinked paths, and writes provenance metadata to `owned/adapters/.openlup-provenance.json` so the recipe's `files.allFiles` inventory stays exact.

Use a `<container>/<domain>/<provider>` layout (the default) when setting `--dest` so companion `schema/` files and `index.json` resolve from the parent adapter container.

## Scaffold a new provider recipe

When no catalog recipe exists for your provider, generate a starter tree that follows the provider recipe contract and verify the skeleton offline:

```bash
npx --no -- openlup recipe scaffold --domain payments --provider acme-pay --verify
```

`openlup recipe scaffold` ships starter templates for `payments`, `fulfillment`, `shipping`, `tax`, `communications`, `accounting`, `observability`, and `channels` (other catalog domains can be copied from an existing recipe in `openlup/recipes` on GitHub). Replace the starter transport and adapter methods with the neutral port contract listed in the generated `README.md`, wire the domain conformance runner, replace the scaffold status marker, and rerun verification.

## Re-verify after local customization

Run offline verification at any time after editing your owned adapter files:

```bash
npx --no -- openlup recipe verify owned/adapters/payments/<provider> --json
```

Verification runs five offline checks:

1. **Manifest & disk parity:** `recipe.json` satisfies `RECIPE_SCHEMA_V1` and `files.allFiles` matches every file on disk.
2. **Provider recipe contract static isolation:** Runtime files contain no ambient runtime environment reads, no ambient global `fetch()` calls, no disallowed external SDK imports, and no browser-to-server imports.
3. **Isolated TypeScript typecheck:** Runs isolated `tsc --noEmit` on the recipe files (Vitest strips types and cannot substitute for strict typechecking; pass `--skip-typecheck` only as a temporary escape hatch).
4. **Platform range & scaffold-only check:** Your installed `@openlup/platform` version satisfies `openlupPlatformRange`, and standalone `openlup recipe verify` refuses unimplemented `scaffold-only` skeletons at exit `1` unless `--allow-scaffold` is passed (`openlup recipe scaffold --verify` reports state `scaffold-only`).
5. **Offline Stages 1–3 suites:** Both declared Vitest suites (`files.conformanceTest` and `files.mountProofTest` in `recipe.json`) pass with zero skipped assertions (skip with `--skip-tests` only when diagnosing static/type errors).

Provenance reports `pristine` when files match the installed hash and `locally-modified` after intentional local edits (local edits do not fail verification).

## Audit installed adapters with `doctor`

Audit all installed adapters in your application after wiring them into host seams:

```bash
npx --no -- openlup recipe doctor --json
npx --no -- openlup recipe doctor --strict-stage4
```

`openlup recipe doctor` reads provenance records (`owned/adapters/.openlup-provenance.json` and adjacent `*.provenance.json` files), verifies application seam wiring, checks `adapter-component` CSP coverage (`browser/csp.json`), classifies tree integrity (`pristine` vs `locally-modified`), and reports Stage 4 live qualification status (warning at exit `0` by default, or refusing at exit `1` with `--strict-stage4`).

## Agent discovery with `openlup recipe mcp`

Run the read-only stdio JSON-RPC 2.0 MCP server so coding agents can inspect and plan provider integrations without shell scraping:

```bash
npx --no -- openlup recipe mcp --registry official --ref <sha|tag>
```

`openlup recipe mcp` exposes three read-only tools — `list_openlup_providers`, `inspect_openlup_recipe`, and `plan_openlup_recipes` — and stays strictly offline by default unless `--registry` is explicitly passed.

## Complete live qualification before enabling live traffic

Passing offline Stages 1–3 never certifies live account credentials, webhook secrets, or remote API configuration. Complete the recipe's `LIVE_QUALIFICATION.md` checklist in your own sandbox environment before routing live traffic.

## Related pages

- [Compose a provider adapter](provider-adapters.md)
- [Run an adapter conformance check](adapter-conformance.md)
- [Command line](../../reference/cli.md)
