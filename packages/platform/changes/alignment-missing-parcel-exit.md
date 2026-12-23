---
kind: fix
audience: npm
---
A subscription renewal that waits because its last paid order has no parcel now
has an exit. The hold ends when the last outstanding parcel of that order
reaches the customer. In `auto_align` the next cycle then moves to the arrival
plus the cadence, never earlier. In `protect` the date stays. Before, the hold
stayed after the delivery. When an order can never be sent, an operator's
release of the case now admits the renewal. Before, the next pass held it again.
An unsent order still holds its renewal until one of these happens. Open
dunning, an existing later cycle or unknown paid history still needs an operator.

Migration: Apply `20261219231824_alignment_missing_parcel_exit.sql`. It replaces
two functions, lets the service role call
`subscription_delivery_alignment_resolve_case` and changes no stored row. The
modes `off` and `shadow` are not affected. A release does not move the date. It
admits renewals until a later order is paid or a new parcel is created for the
released order. The renewal then waits for that parcel. A release is refused
while an active subscription has an undelivered parcel. A hold whose parcel was
delivered before this migration needs an operator's release.
