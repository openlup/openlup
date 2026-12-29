---
name: openlup-configure-store
description: Orient in an OpenLup application, configure brand, catalogue, market, policies, and providers via brief.json and openlup settings before editing UI code, then start and verify the store.
---

# OpenLup Store Configuration Protocol

Configure an OpenLup store through its structured inputs before editing storefront UI code. Every step below works with the CLI alone; MCP servers in `.mcp.json` are optional read-only conveniences.

## 1. Orient with installed guidance

1. Read `AGENTS.md` at the application root and `node_modules/@openlup/core/docs/guide/start/goal-to-command-map.md`.
2. When a seam, export, or refusal code is unclear, search installed docs and declarations instead of guessing:
   ```sh
   ./node_modules/.bin/openlup-context search "<English task or symbol>"
   ```
   (Or use the `openlup-context` MCP server.)
3. Read `mode` in `owned/store.config.ts` (or `store.mode` in `owned/brief.ts` for brief-driven stores) to confirm what environment actions are permitted.

## 2. Configure before editing UI code

1. **Store brief first:** For brand, copy, colors, hero, products, prices, market, delivery rates, and provider choices, inspect the schema, validate `brief.json`, and apply it with:
   ```sh
   npx --no -- openlup brief schema
   npx --no -- openlup brief check brief.json --json
   ./lifecycle up --brief brief.json --operator <email>
   ```
   (Omit `--operator <email>` if the operator is already created.) Read `node_modules/@openlup/core/docs/guide/start/store-from-a-brief.md` when composing or repairing a brief. Ask the owner for missing commercial facts; do not edit generated `owned/brief.ts` directly.
2. **Settings discovery for policy gaps:** For any business policy not covered by `brief.json`, query settings by goal via `./lifecycle settings` (or `npm --silent run settings --`) before changing code:
   ```sh
   ./lifecycle settings list --goal "<goal>"
   ./lifecycle settings show <key> --json
   ./lifecycle settings check --configuration <id>
   ```
   (Equivalent `npm --silent run settings -- list|show|explain|check|diff|preview` and the `openlup-settings` MCP server remain available.)
3. **Provider recipes:** Before implementing a provider integration by hand, inspect available recipes:
   ```sh
   npx --no -- openlup recipe list --include-platform --json
   ```
   Add `--registry official` to query the official catalog index. (Or use the `openlup-recipe` MCP server.)
4. **Edit UI last:** Only after configuration checks pass, customize storefront presentation in `owned/fragments.ts` (or scaffold `owned/client/` with `./lifecycle scaffold client` for whole-page changes). Thin skeletons pre-scaffold `owned/client/` and do not have `owned/fragments.ts`. Keep managed files untouched.

## 3. Start and verify the store

Run checks from the application root:

```sh
npm run typecheck
./lifecycle up
./lifecycle readiness --json
./lifecycle proof --json
./lifecycle verify --json
npx --no -- openlup doctor --json
```

For one-time first-administrator setup after starting the store, run `./lifecycle operator <email>`, then retrieve the login code with `./lifecycle sign-in-code <email>`.

When background jobs are mounted in `owned/host-mount.ts`, also run:

```sh
npx --no -- openlup jobs doctor --app ./host/store-jobs.ts --json
```

(In the thin skeleton layout, pass `--app ./_managed/host/store-jobs.ts`.)

Run `npm run proof:fixture` (or the relevant browser proof) after UI changes. Treat any refusal output (`Observed / Cause / Fix / Recheck`) as an actionable defect — never fabricate a success or bypass a check.
