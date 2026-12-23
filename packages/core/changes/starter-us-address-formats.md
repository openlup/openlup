---
kind: fix
audience: npm
---
The managed starter takes United States formats for saved addresses (ZIP code
and ten-digit phone) and its account page states them. A renewal's regular
price in a tax-inclusive store reads as including tax. A first-order discount
says that it applies to the first subscription order only.

Migration: Upgrading replaces the managed starter files; reconcile customized
`client/pages/account-views.ts`, `client/pages/storefront.ts`,
`client/pages/checkout-form-page.ts`, `client/quote-acceptance.ts`,
`client/live-quote.ts` and `shared/account-client.ts`. The store-owned
`owned/acquisition-policy.ts` is not replaced: an existing store keeps its own
formats and changes them there if it wants these. No database step is required.
