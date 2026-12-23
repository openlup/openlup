---
kind: fix
audience: npm
---
The managed starter keeps a consent tick given right after editing checkout
details when the new quote returns the terms on screen, and shows a next renewal
date and price only for an active subscription.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, `shared/checkout-review.ts`,
`client/quote-acceptance.ts` or the managed checkout page, reconcile them
together: `createCheckoutReview` now requires `onWithdraw`, which clears the
consent control and keeps the disclosure. No database, policy or installation
step is required.
