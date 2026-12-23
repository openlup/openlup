---
kind: fix
audience: npm
---
The managed starter empties the cart once the order placed from it reads as
paid in the same tab.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, `shared/storefront-bindings.ts`,
`shared/cart-draft.ts`, `shared/checkout-browser.ts` or the managed checkout
pages, reconcile them together.
An owned client that keeps a cart can pass the new optional `onPaid` port to the
checkout flow. No database, policy or installation step is required.
