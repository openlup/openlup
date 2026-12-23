---
kind: fix
audience: npm
---
`openlup verify` reports incomplete package inventory as
`OPENLUP_E_APP_UNKNOWN` (exit 2) alongside any observed conflicts.
Pass a read-only host module with `--app` to verify the complete loader
inventory and resolve any remaining conflicts.
