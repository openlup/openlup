---
kind: fix
audience: npm
---
The managed starter takes United States formats for saved addresses (ZIP code
and ten-digit phone) and its account page states them. A renewal's regular
price in a tax-inclusive store reads as including tax. A first-order discount
says that it applies to a first subscription only.

Migration: Upgrading replaces the managed starter files; reconcile customized
`client/pages/storefront.ts`, `client/pages/checkout-form-page.ts`,
`client/quote-acceptance.ts`, `client/live-quote.ts` and
`shared/account-client.ts`. The store-owned `owned/acquisition-policy.ts` and
`owned/copy.ts` are not replaced, so an existing store keeps its own formats and
text, and its unit tests keep passing. The managed browser journeys expect the
new formats: copy both changes to adopt them. After adopting them, a stored
phone or address in the former format must be replaced when the buyer next saves
it. No database step is required.
