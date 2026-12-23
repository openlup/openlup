---
kind: fix
audience: npm
---
In new starters, a refused tax posting no longer stops a paid first
subscription from starting. The webhook starts or renews the subscription and
then posts the sale. A tax refusal answers 200, because the renewal worker
posts every paid sale that is still pending. Schedule `lifecycle renewal` in
every store with a tax adapter, also when renewals are off.

Releases 1.5.0 to 1.16.0 could leave a paid purchase without its subscription.
`lifecycle repair-activation` and the renewal worker now finish such a
purchase. They need the stored signed success event, read the saved card from
the original payment and never charge again. If less than the change window
remains before the first renewal, that renewal moves to one full cadence after
the repair. If the window is as long as the cadence, only a start within an hour
of the payment keeps the date. A card that already serves another subscription
stays there, and the purchase is listed for an operator. If an earlier release
lost the reply to a sale, and the repeated request differs from it, the tax
provider refuses the repeat. The sale then stays listed until you check it at the
provider. A sale now keeps its posted lines, so another process can reverse it after a full refund. A payment readback
accepts the optional `includeReusableMethod`. The supplied card adapter
supports it.

An existing store owns its host files. Port the changes in
`host/paid-activation-recovery.ts`, `host/acquisition-predecessors.ts`,
`host/tax-transactions.ts`, `host/native-composition.ts`,
`host/purchase-composition.ts`, `host/scheduled-renewal.ts` and `lifecycle.mjs`
together. If the store uses the card client in `host/provider-transport.ts`, port
its `retrievePaymentIntent` too. A custom payment adapter must also return
`reusableMethod` when asked.
