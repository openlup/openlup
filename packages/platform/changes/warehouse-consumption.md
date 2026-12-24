---
kind: fix
audience: npm
---
Native checkout, replacements and renewals now withhold consumed units until
the stock owner confirms a count that covers them. The reported warehouse
quantity stays visible. After the first consumption for a source and SKU,
ordinary syncs can reduce availability, but an increase above the safe limit
requires explicit confirmation. This includes restocking after a zero count.

Migration: Apply `20261219231832_inventory_consumption_coverage.sql` before
using the updated inventory reader. Drain writers and reconcile existing
discrepancies before resuming sales. Follow **Confirm a warehouse count**
in the checkout guide to update the stock adapter. No managed SQL change.
