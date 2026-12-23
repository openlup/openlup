---
kind: fix
audience: npm
---
If a payment adapter proves that the provider received nothing, the starter now
expires the order and frees its stock, so the same buyer can order again at once.
Before, the order stayed open and kept its stock. Another host asks for this with
`expireUnsentOrder` when it calls `execute` on the PostgreSQL payment rail;
without it nothing changes.

The starter refuses a purchase that the mounted payment adapter cannot complete
before an order exists, with `purchase_mode_unavailable`, and prints the reason
when it starts. It needs a card form (`client-confirmed` with `card`), and for a
subscription also `unattended: "supported"`. Before, such an order was taken and
could not be paid, or its subscription could not renew.

A signed payment event with a saved method but without the store's `intentRef`
failed on a table that does not exist. It now fails with
`starter_payment_intent_missing`, and the provider repeats it.

Migration: No database step is required. `./lifecycle upgrade` delivers the
changed files.
