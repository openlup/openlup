---
kind: fix
audience: npm
---
A paid starter subscription that starts after its first renewal date is no
longer charged again at once. This could happen after a very late payment event
or a late `repair-activation`. The first renewal now counts from the day the
subscription starts. A date that is still ahead does not move, and a repeated
payment event does not move the date of a running subscription. In an order with
several delivery intervals, only the subscriptions whose own date has passed
move.

The `subscription.activated` event keeps the original date in its payload. Read
the date from the subscription.

Migration: No database step is required. `./lifecycle upgrade` delivers the
changed `host/` files. If your application calls `activateNativePurchaseWithRenewal`
or `activateNativePurchaseGroups` itself, it is not changed: check the first
renewal date in your own host.
