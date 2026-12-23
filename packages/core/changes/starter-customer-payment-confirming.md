---
kind: fix
audience: npm
---
A signed-in customer who opens the starter's payment page without the payment
link while the payment settles no longer sees the payment form again. The page
says that the payment is being confirmed and then shows the paid order.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, reconcile it. No database, policy or installation
step is required.
