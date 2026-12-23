---
kind: fix
audience: npm
---
A guest whose payment settles while the starter's payment page is checking its
status now sees the paid order. The page used to say that the recovery link was
unavailable until the buyer reloaded it. While a captured payment waits for its
order, the page says that the payment is being confirmed and that the order
confirmation follows by e-mail.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, `shared/checkout-browser.ts`, `shared/limits.ts` or
`client/pages/checkout-completion-page.ts`, reconcile them. An owned client
created earlier keeps working. To show the new text there, render the
`confirming` attempt view as the `payment-status.tsx` template now does.
No database, policy or installation step is required.
