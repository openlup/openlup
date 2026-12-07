---
kind: feature
audience: npm
---

### `openlup recipe doctor` and read-only `openlup recipe mcp`

`@openlup/platform` adds two composition commands to the `openlup recipe` CLI:

- `openlup recipe doctor [--adapters-dir <dir>] [--seam-root <dir>] [--strict-stage4] [--json]` discovers installed recipes from both canonical `<adapters-dir>/.openlup-provenance.json` and adjacent `*.provenance.json` files, verifies application seam wiring via `sourceLexer`, checks `adapter-component` CSP coverage (`recipeCspToPaymentElementCsp` or `browser/csp.json`), classifies tree integrity (`pristine` vs `locally-modified`), and reports Stage 4 live qualification status (warning at exit `0` by default, or refusing at exit `1` when `--strict-stage4` is passed).
- `openlup recipe mcp [--catalog <dir> | --registry official|<url> [--ref <sha|tag>]] [--adapters-dir <dir>] [--seam-root <dir>]` runs a read-only stdio JSON-RPC 2.0 MCP server (strictly offline by default unless `--registry` is explicitly passed) exposing `list_openlup_providers`, `inspect_openlup_recipe`, and `plan_openlup_recipes`, while leaving `@openlup/core` `openlup-context mcp` completely offline and untouched.
