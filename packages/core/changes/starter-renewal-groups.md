---
kind: feature
audience: starter
---
The native sandbox starter can collect one payment for products with
different renewal intervals. Each interval has its own subscription after
the first shared delivery.

Migration: Follow “Offer separate renewal intervals” in the starter
customization guide. Apply the three purchase group migrations before
upgrading hosts and workers. Copy the new setting descriptor into the
owned settings host and update any owned cart and review components
before enabling `offer.independentRenewals`. The default remains one plan.
