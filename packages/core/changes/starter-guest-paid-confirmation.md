---
kind: fix
audience: npm
---
A guest whose payment settles while the starter's payment page is checking its
status now sees the paid order. The page used to say that the recovery link was
unavailable until the buyer reloaded it.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, reconcile it. No database, policy or installation
step is required.
