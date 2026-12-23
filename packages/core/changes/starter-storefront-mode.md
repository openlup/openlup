---
kind: fix
audience: npm
---
In a starter store that sells only subscriptions, the cart now starts as a
subscription. Product cards showed "This product is unavailable for the selected
purchase mode", and a product could not be bought from its page, unless
`purchase.deliveryAlignment` was set. A subscription-only product in a store
that sells both modes now shows its price and can start the cart too.

Migration: No action is required. If you set `purchase.deliveryAlignment` only
to make the storefront work, you can remove it. Removing it leaves the mode in
an existing database unchanged.
