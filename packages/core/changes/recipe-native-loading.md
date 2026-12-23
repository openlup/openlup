---
kind: fix
audience: npm
---
Provider recipes can now use `.ts` relative imports, which the starter host
needs to load them. `openlup recipe verify` accepts these imports and
`openlup recipe scaffold` writes them. Verification also warns when plain Node
cannot load a recipe. The starter leaves recipe suites out of
its own type-check and test run. `openlup recipe add --verify` refuses before
it writes files when Vitest is missing and names the install command.

Migration: A recipe installed or scaffolded with an earlier version may use
relative imports that end in `.js`. The starter host then stops with
`ERR_MODULE_NOT_FOUND`. Change those endings to `.ts`, then run
`npx --no -- openlup recipe verify owned/adapters/<domain>/<provider>`.
The managed upgrade updates `tsconfig.json` and `client-unit.mjs`.
