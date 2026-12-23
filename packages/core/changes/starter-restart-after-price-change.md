---
kind: fix
audience: npm
---
A starter store starts again after its operator changed the price of a product
that the store was installed with. Before, the next `./lifecycle up` refused
with `starter_price_seed_conflict` and the store stayed down. The installer now
follows the price-change receipts from the installed price to the current one.
It never restores an earlier price, and it still refuses a price row that was
closed or altered without a receipt.

**Prices** on the operator page lists the products in the storefront for a price
change, including the installed products that have no product draft.

Migration: none. A store that already refuses to start needs only the managed
files of this release and another `./lifecycle up`.
