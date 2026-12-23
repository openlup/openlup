---
kind: fix
audience: npm
---
A paid starter subscription that starts after its first renewal date is no
longer charged again at once. This could happen after a very late payment event
or a late `repair-activation`. The first renewal now counts from the day the
subscription starts, also when its date is less than an hour ahead. The starter
checks this just before it saves the start. If the save does not follow within a
minute, the database cancels that start and it can be tried again. A later date
does not move, and a repeated payment event does not move the date of a running
subscription. In an order with several delivery intervals, only the
subscriptions with such a date move.

Known limit: if the database itself hangs for about an hour while it commits the
start, the renewal date can pass in that time. The next renewal run can then
charge the buyer at once. A check of the date just before the charge will close
this in a following change.

The 1.17.0 upgrade guide says not to deliver a payment event again after the
first renewal date. With this version you can, while the payment method is valid.

The `subscription.activated` event keeps the original date in its payload. Read
the date from the subscription.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed `host/` files. If your application calls `activateNativePurchaseWithRenewal`
or `activateNativePurchaseGroups` itself, it is not changed: check the first
renewal date in your own host.
