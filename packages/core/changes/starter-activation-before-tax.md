---
kind: fix
audience: npm
---
In starters with a tax adapter, a refused tax posting no longer stops a paid
first subscription from starting. The payment webhook starts or renews the
subscription and then posts the sale. A definite tax refusal answers 200. Each
`./lifecycle renewal` run posts every paid, reportable sale that is still pending, and lists
the others under `taxPosting.unposted`. If the tax provider is unavailable or its
reply is lost, the webhook still answers 503, so the payment provider delivers
the event again. One tax call may take 30 seconds. Fully refunded ordinary
orders without a tax reversal are listed under `taxPosting.unreversed`.

Migration: No database step is required. Schedule
`./lifecycle renewal --configuration "$CONFIGURATION"` for the configuration that
charges tax, also when renewals are off. `./lifecycle upgrade`
delivers the changed `host/` files. If you edited one of them, the upgrade plan
stops and names it. Reconcile that file before you apply.

Starters from 1.5.0 to 1.16.0 could leave a paid order without its subscription.
After the upgrade, run `./lifecycle activation-gaps --configuration
"$CONFIGURATION"`. An affected order has the operation `activation`. While its
first renewal date, the payment date plus the delivery interval, is still ahead
and its payment method has not expired,
deliver the original successful payment event again from your payment provider.
The subscription then starts without a new charge, and the order leaves the
list. If either date has passed, do not deliver the event again, because the first
renewal would be due at once. Contact the buyer instead. In both cases the next
`./lifecycle renewal` run posts the missing sale while its tax calculation is
valid. An expired calculation cannot be posted. Reconcile that sale
at the tax provider. It stays under `taxPosting.unposted`, because OpenLup cannot
see that work.
