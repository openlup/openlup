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
"$CONFIGURATION"`. An affected order has the operation `activation`. Its first
renewal date is the payment date plus the delivery interval. If that date has
passed or the payment method has expired or was removed, do not repair the order and do not
deliver its event again, because the first renewal would be due at once or could
not be charged. Contact the buyer instead. Otherwise:

- If the row has `groups`, open the order in `/admin` and use **Retry pending
  groups** when it is offered.
- If `nextAction` is `repair-activation`, run `./lifecycle repair-activation
  "$ORDER_REF" --configuration "$CONFIGURATION"`. After a tax refusal it usually
  ends with `starter_activation_repair_refused`, because the earlier release
  stopped before it saved the card. Then deliver the event again.
- If `nextAction` is `escalate` and the row has no `groups`, or the repair was
  refused, deliver the original successful payment event again from your payment
  provider. It saves the card and starts the subscription without a new charge.

Run `activation-gaps` again. Only an order that has left the list is finished.
An event without a reusable payment method answers 200 and starts nothing.
Contact the buyer if the order stays listed or the provider can no longer
deliver the event.

The next `./lifecycle renewal` run posts the missing sale while its tax
calculation is valid, also when the subscription has not started. An expired
calculation cannot be posted. Reconcile that sale at the tax provider. It stays
under `taxPosting.unposted`, because OpenLup cannot see that work.
