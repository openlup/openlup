---
kind: fix
audience: npm
---
In a starter store that sells only subscriptions, the cart now starts as a
subscription. Product cards showed "This product is unavailable for the selected
purchase mode", and a product could not be bought from its page. A subscription-only product in a store
that sells both modes now shows its price and can start the cart too.

Migration: The managed upgrade preserves `owned/client/`. If you own a client,
replace an unchanged `owned/client/src/storefront-views.tsx` from the updated
template, or merge the `UnitPrice` purchase mode into your copy, and rebuild.
Otherwise its cards can show no price for a subscription-only product. A store without an owned client needs no action.
