---
kind: feature
audience: npm
---
A starter operator can now prepare the first parcel of a paid order, also of a
renewal, and record its delivery without a carrier integration. When a subscription renewal waits
for an order that will never be sent, the operator can release it with a
recorded reason. A repeated request returns its first answer and does not
release a renewal that is held later. Before, a starter store with delivery alignment could not
clear either wait. A prepared parcel of a subscription order cannot be
cancelled, because the starter cannot replace it.

Migration: The local installer registers the fulfillment port
`starter-manual` on the next `./lifecycle up`. A store that sets
`purchase.deliveryAlignment` to `auto_align` now sells new subscriptions only
while `public.fulfillment_ports` has a routable port. In a database that the
local installer does not manage, register the port of your own fulfillment
before the upgrade.
