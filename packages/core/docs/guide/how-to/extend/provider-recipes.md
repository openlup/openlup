# Install or scaffold a provider recipe

Install a code-owned, zero-SDK provider adapter into `owned/adapters/<domain>/<provider>`, plan multi-provider wiring, audit installed adapters, or scaffold and verify a new recipe offline before wiring credentials.

## 3-tier provider model

1. **Tier 1 (`@openlup/platform`):** Neutral domain ports, `@openlup/platform/adapter-kit`, `@openlup/platform/recipe-guardrails` (`RECIPE_SCHEMA_V1`, `CSP_SCHEMA_V1`), `@openlup/platform/*/testing` conformance runners, and `openlup recipe` CLI + MCP server.
2. **Tier 2 (Built-in platform adapters):** Opt-in reference adapters shipped inside `@openlup/platform`. Include them in discovery and planning with `--include-platform`.
3. **Tier 3 (Public zero-SDK catalog):** Code-owned recipes in `openlup/recipes` on GitHub (see [recipes/README.md](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/recipes/README.md)). The catalog's `index.json` lists every recipe with its domain, status and supported platform range; `openlup recipe list --registry official` reads the same index. Every recipe is verified offline only, and no provider is qualified live by a recipe.

Recipes copy plain TypeScript into `owned/adapters/<domain>/<provider>`, import only declared `@openlup/*` exports, Node built-ins (server only), and relative files, inject credentials and `fetchImpl` explicitly, and verify Stages 1–3 offline. Relative imports name the file on disk, including its `.ts` extension, so the starter host can load a recipe without a build. If your own TypeScript configuration includes recipes, set `allowImportingTsExtensions` when it only checks types (`noEmit`), or `rewriteRelativeImportExtensions` when it writes JavaScript. The starter already does, and it leaves recipe suites to `openlup recipe verify`.

## Discover, inspect, and plan

```bash
npx --no -- openlup recipe list --registry official --include-platform
npx --no -- openlup recipe list --registry official --domain payments --capability refunds --json
npx --no -- openlup recipe show payments/<provider> --registry official --ref <sha|tag>
npx --no -- openlup recipe plan payments/<provider> shipping/<provider> --registry official --include-platform --env test
```

Remote `--registry` access is explicit opt-in over HTTPS with redirect refusal (or use `--catalog <dir>` for a local checkout); pass `--ref <sha|tag>` to pin an immutable ref and `--json` for `formatVersion: 1` output. `openlup recipe plan` merges host seams, egress origins, webhook routes, and CSP directives (`--env test|live`) and exits `1` on conflicts.

For built-in entries with test instructions, read `testSetup` on the provider in
`recipe show --json` or on its `starterSeams` entry in a test plan. An empty
`envVars` list does not supply a client, a policy or credentials. Check the
reported configuration type and the starter's seam warning before wiring an
adapter. Test mail can reach a real mailbox. Keep capture enabled until you
intend to send to the approved recipient.

`plan`, `add` and `doctor` also say whether this store calls the seam that a recipe names. A starter store records its seams under `providerSeams` in `ownership.json`. Read the result before you spend time on a provider:

| Code | Meaning | What to do |
| --- | --- | --- |
| `OPENLUP_W_RECIPE_SEAM_NOT_CALLED` (`plan`, `add`), `OPENLUP_E_RECIPE_SEAM_NOT_CALLED` (`doctor`, exit `1`) | The store refuses or lacks this seam | Use the working seam if the message names one. Otherwise call the recipe from your own `storeOperations` or `storeJobs`, or from a host that you compose from the packages |
| `OPENLUP_W_RECIPE_SEAM_RENAMED` | The recipe names the seam wrongly | Use the file and symbol in the message |
| `OPENLUP_W_RECIPE_SEAM_LIMITED` | The seam works only within the stated limit | Check that the limit fits your use |
| `OPENLUP_W_RECIPE_SEAM_UNVERIFIED` (`doctor`) | The host does not call the seam, but your own code imports the recipe | Test that code in your store |
| `OPENLUP_W_RECIPE_SEAM_UNKNOWN` | The store has no record, or its host was changed | Check that your host calls the seam. This result never fails a command |

`plan` and `add` keep exit code `0` for these results.

## Install, verify, and scaffold

Verification runs each recipe's Vitest suites. If your application does not have Vitest, install it first:

```bash
npm install --save-dev vitest
```

```bash
npx --no -- openlup recipe add payments/<provider> --registry official --ref <sha|tag> --verify
npx --no -- openlup recipe verify owned/adapters/payments/<provider> --json
npx --no -- openlup recipe scaffold --domain payments --provider acme-pay --verify
```

Before writing to disk, remote `add` checks `compatibility-matrix.json` against your installed `@openlup/platform` version (refusing unverified entries unless `--allow-unverified` is set) and verifies SHA-256 `fileDigests` for `recipe.json` and every declared file. It refuses non-empty targets without `--force`, refuses symlinks, and records provenance in `owned/adapters/.openlup-provenance.json` (use `<container>/<domain>/<provider>` with `--dest`).

`openlup recipe verify` checks five offline stages. It also loads the server entry in plain Node and warns when Node cannot load it. The warning shows what Node printed and does not fail verification:
1. **Manifest & disk parity:** `recipe.json` matches `RECIPE_SCHEMA_V1` and `files.allFiles`.
2. **Static isolation:** No ambient env reads, global `fetch()`, disallowed SDKs, or browser-to-server imports.
3. **Isolated typecheck:** Isolated `tsc --noEmit` on recipe files (`--skip-typecheck` escape hatch only).
4. **Platform range & scaffold-only:** Installed `@openlup/platform` satisfies `openlupPlatformRange`; standalone `verify` refuses `scaffold-only` skeletons at exit `1` without `--allow-scaffold` (`scaffold --verify` reports `scaffold-only`).
5. **Stages 1–3 Vitest suites:** Declared `conformanceTest` and `mountProofTest` pass with zero skips (`--skip-tests` for diagnostics only).

`scaffold` ships templates for `payments`, `fulfillment`, `shipping`, `tax`, `communications`, `accounting`, `observability`, and `channels`; other domains can be copied from `openlup/recipes` on GitHub.

## Audit with `doctor` and expose via `mcp`

```bash
npx --no -- openlup recipe doctor --json
npx --no -- openlup recipe doctor --strict-stage4
npx --no -- openlup recipe mcp --registry official --ref <sha|tag>
```

`doctor` reads `.openlup-provenance.json` (and adjacent `*.provenance.json`), verifies that the store calls the recipe's seam, checks host seam wiring and `adapter-component` CSP (`browser/csp.json`), reports `pristine` vs `locally-modified`, and checks Stage 4 status (warning at exit `0`; exit `1` with `--strict-stage4`). `mcp` serves read-only stdio JSON-RPC 2.0 tools (`list_openlup_providers`, `inspect_openlup_recipe`, `plan_openlup_recipes`) offline by default unless `--registry` is passed.

Passing offline Stages 1–3 never certifies live credentials or webhook secrets. Complete each recipe's `LIVE_QUALIFICATION.md` checklist in your sandbox before enabling live traffic.

## Related pages

- [Compose a provider adapter](provider-adapters.md)
- [Run an adapter conformance check](adapter-conformance.md)
- [Command line](../../reference/cli.md)
