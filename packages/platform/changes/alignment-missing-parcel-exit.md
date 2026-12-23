---
kind: fix
audience: npm
---
A subscription renewal that waits because its last paid order has no parcel now
has an exit. When the last outstanding parcel of that order reaches the customer, the hold
ends and the next cycle moves to the arrival plus the cadence, never earlier.
Before, the hold stayed after the delivery. When an order can never be sent, an
operator's release of the case now admits the renewal. Before, the next pass
held it again. An unsent order still holds its renewal until one of these
happens.

Migration: Apply `20261219231824_alignment_missing_parcel_exit.sql`. It replaces
two functions, lets the service role call
`subscription_delivery_alignment_resolve_case` and changes no stored row. The
modes `off` and `shadow` open no new hold. An open hold keeps the mode it was
opened in. A release counts for the unsent order
until a later order is paid, so it also admits a renewal whose date moved. A hold
whose parcel was delivered before this migration needs an operator's release.
