---
kind: action_required
audience: npm
---
### Process verified reversals after a reconciled initial card payment

- Scoped test checkouts can apply signed cumulative refunds and full disputes when reconciliation settled the initial payment before the signed capture arrived. A read alone cannot establish the charge. Direct retries of partial disputes on these initial payments now stay in review in either arrival order.

Migration: Apply the updated platform migration catalogue. Review previously refused events against the original payment before redelivery. The migration does not replay events or issue refunds.
