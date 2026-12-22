---
kind: feature
audience: npm
---
The native starter can hide unavailable recurring purchases on product and
bundle listings, in both carts and in the configurator. Buyers retain their
saved selection until they remove or explicitly change it. An empty sale
catalogue still permits account access and payment continuation.

Migration: Omit `purchase.deliveryAlignment` to keep current behavior. The
managed upgrade updates the shared cart editor and clean client template.
It preserves `owned/client/`. Before opting in, replace pristine copies of
`main.tsx`, `storefront-views.tsx`, `cart.tsx` and `configurator.tsx` under
`owned/client/src/` from the updated template, or merge the catalogue loading,
bundle and mode controls into customized copies. Rebuild and test a saved
cart after switching modes. Only `auto_align` is accepted when configured.
Other values fail startup with `starter_purchase_configuration_invalid`.
Verify the database mode separately. This change never sets policy.
