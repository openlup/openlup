---
kind: action_required
audience: npm
---
### Stop delivery contact changes on cancelled orders

- Native OMS refuses a new delivery contact correction after order cancellation. Refresh the order when a correction reports `order_cancelled`. Authorized exact replay still returns an earlier accepted receipt.

Migration: Apply the updated platform migration catalogue before using the updated order and fulfillment readers. Existing contacts and receipts remain in place.
