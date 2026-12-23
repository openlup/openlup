---
kind: fix
audience: npm
---
The starter's managed tests use a fixed demo store instead of the first
configuration in `owned/`; only its languages follow `owned/market.config.ts`.
A store can change its brand, market, prices and
products, including to United States prices without tax, and keep a green test
suite. Tests about the store itself still follow `owned/`. When you rename a
configuration, replace a product in the selection links or raise the minimum
order, update `owned/storefront-proof.json`. An upgrade does not replace owned files, so a store
that mounts its own tax adapter should copy the first case of
`owned/tax-adapter.test.ts`. A store that adds sales tax at checkout
needs a mounted tax adapter; without one it cannot quote, and the PostgreSQL
proof test reports that.
The default links of the storefront proof kit now open a product, mode and
quantity that checkout accepts.
