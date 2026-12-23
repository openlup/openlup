---
kind: fix
audience: npm
---
If a payment adapter proves that the provider received nothing, the starter now
asks OpenLup's PostgreSQL payment rail to expire the order and free its stock.
When the rail confirms it with `orderExpired`, the same buyer can order again at
once. Otherwise the order stays open, as before: when the database
refuses the change, or when your own rail does not pass the request on.
Another host asks for this with `expireUnsentOrder` when it calls `execute`;
without it nothing changes.

The starter now checks what the mounted payment adapter declares before a quote
and before an order. It refuses with `purchase_mode_unavailable`, and prints the
reason when it starts, if the adapter declares no card form (`client-confirmed`
with `card`), if it lists currencies without the store's own, or for a
subscription without `unattended: "supported"`. Before, an order without a card form or in another currency was made
and could not be paid; a subscription without `unattended` was already refused,
but only after its quote.

A signed money event with a saved method but without the store's `intentRef`
failed on a table that does not exist. It now fails with
`starter_payment_intent_missing`, and the provider repeats it.

Migration: No database step is required. `./lifecycle upgrade` delivers the
changed files.
