---
kind: fix
audience: npm
---
A starter store now keeps the stock count that an operator records before a
product's first order. Before, the first checkout of a product that the installer
had not recorded wrote the quantity of `owned/store.config.ts` over that count. The
store then refused goods that were on the shelf, or sold goods that were gone.

- `purchase.stock.quantities` is only a first value. Checkout and
  `./lifecycle up` record it for a product that has no stock row yet, and never
  write over a row.
- `./lifecycle up` now records every product in `purchase.stock.quantities`,
  also one that is not in `subscriptionEditing.catalogue`.
- A changed `purchase.stock` no longer stops checkout with
  `starter_command_conflict` after a product's first order. The store sells what the
  stock row says, and **Record stock** changes that.
- `./lifecycle up` still refuses the change for a product that it installed, if the
  first stock record came from this setting: keep the old values there. It ignores
  the change for every other product with a stock row.

Migration: run `./lifecycle upgrade --to <version>`, then `./lifecycle up`, which
records the configured quantity of each product without a stock row. No database step
is required. If an operator counted a product before its first order, record its stock
again once after that, because the old count may be lost.

A stock count can still be lost in one case: a product was activated with
`./lifecycle catalogue apply` or as an advanced draft, nobody counted it, no
`./lifecycle up` has run since it was added to `purchase.stock.quantities`, and the
count is saved at the very moment of its first order.
