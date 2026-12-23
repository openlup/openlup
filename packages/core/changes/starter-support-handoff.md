---
kind: feature
audience: npm
---
The starter's **Exceptions** list can show who owns a case and when it is due.
With native assignment enabled, staff can claim, transfer and accept cases.
Without it, keep using your external ticket system.

Buyers can request help with one upcoming shipment from their account. Staff see
the request on the customer record and can suggest a date, which the buyer must
confirm. Staff can also open the payment case for an overdue renewal.

Increasing a product's quantity in the package editor now requires fresh
available stock. Otherwise the edit is refused with
`subscription_edit_inventory_unavailable`. Keeping or reducing a quantity does
not need a stock check.

Migration: Apply the platform migrations before the updated host and care
worker. Native assignment stays off until the database owner adds a roster row.
