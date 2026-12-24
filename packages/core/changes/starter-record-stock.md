---
kind: fix
audience: npm
---
**Record stock** in the starter makes the new count valid for sales. Units that
leave the stock now stay out of the sale budget until a count that covers them is
confirmed. The form did not confirm it, so a product stayed sold out after its last
unit left, whatever the operator entered.

- The count is recorded and confirmed in one transaction.
- The form shows the last count, what may still be sold of it, and when units last
  left. If units leave or another operator records a count before the save,
  `operator_stock_count_outdated` asks for a new count and changes nothing.
- A repeat of the same request confirms nothing that left later.
- `operator.catalogStockList` returns `basis`, `movedAt` and `allocation.sellable`
  for each SKU. `operator.stockCount` accepts that `basis`. A caller without it can
  record a count only while no unit of the SKU has left the stock.

Migration: run `./lifecycle upgrade --to <version>`, then `./lifecycle up`. Code of
your own that calls `operator.stockCount` must send the `basis` it read.
