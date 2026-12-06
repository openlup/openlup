### Provider recipe CLI remote registry, Store Wiring Plan, and isolated verification

`openlup recipe` now validates manifests through the single-source
`@openlup/platform/recipe-guardrails` validator, supports explicit opt-in
remote HTTPS registries (`--registry official|<https-url>`, `--ref <sha|tag>`,
`--allow-unverified`) with redirect refusal, SHA-256 `fileDigests` verification
before disk writes, and `compatibility-matrix.json` version gating, merges
built-in Tier 2 platform providers with Tier 3 recipes via
`--include-platform` and `--capability <tag>`, adds `openlup recipe plan` to
produce merged Store Wiring Plans with conflict detection, upgrades `scaffold`
to `@openlup/platform/adapter-kit` with dynamic platform versioning and
`scaffold-only` verification semantics (`--allow-scaffold`), and runs an
isolated TypeScript typecheck (`--skip-typecheck`) plus bounded Vitest stderr
capture during `openlup recipe verify`.

Migration: No action required for existing `openlup recipe` invocations.
Standalone `openlup recipe verify` now exits `1`
(`OPENLUP_E_RECIPE_SCAFFOLD_UNIMPLEMENTED`) on unimplemented scaffold skeletons
unless `--allow-scaffold` is passed; `openlup recipe scaffold --verify` exits
`0` with `state: "scaffold-only"`.
