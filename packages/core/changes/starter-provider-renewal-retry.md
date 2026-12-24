---
kind: fix
audience: npm
---

A declined subscription renewal is now tried again when the starter uses a real payment provider. Before, the renewal job sent no second payment, and the payment link in the customer's message refused every customer.

Before each retry the job cancels every earlier payment of that renewal at the provider and reads it back. It sends a new payment only if each earlier one is cancelled with nothing collected, in the same account and mode, for the same amount. If not, the renewal waits, and `renewal --diagnostics` shows the reason and the next step. The customer can also confirm the mailed link, and the next run then charges the saved card. The link now lives as long as the retry that it can start, and an older page says that a newer link was sent.

New optional setting: `renewal.retryMaxAgeHours` (72 when it is absent). A payment provider charges no retry that is later than this.

To cancel a payment that the card issuer declined in the direct reply, the starter now keeps the ID of that payment from the provider's error. For this reason two tests of the provider connection expect one more field. The ID must have the form of a payment ID, it is stored only with the payment attempt, and nothing else of the error is kept.

If a reply is lost after a retry was sent, the provider's signed event or the store's own question to the provider ends the renewal once. Until then the operator panel shows the renewal under Exceptions, and the background worker counts it. For a retry that is too late, or whose confirmation ended, an operator can send a new payment link.

If the renewal job stops right after it recorded a decline, the next run now opens the missing recovery case, and the customer gets the one message. If the job starts again only after the payment link of that message would have ended, no message goes out, and an operator sends a new link.

A renewal with an expired card now counts as declined, so the customer gets the message. Before, the starter knew only two codes of the provider and kept every other refusal as an unknown result. It now accepts each code that its own list of issuer declines names. After a code outside that list the customer gets the message with the payment link, and no automatic retry follows.

The starter still supplies no card replacement. If your store connected its own (`ownedCardSetup`), the customer can now also replace the card while a declined renewal waits for its next payment. That payment and all later renewals then use the new card. The payment link says when the saved card was refused for good, instead of offering to confirm it again.

A customer whose card was refused for good now reads in the messages, on the payment page and in the account what works in every store: cancel the subscription and place a new order with another card.

An operator can now send another payment link after the customer confirmed the first one and the payment was declined again. While a confirmation waits for the next run, the panel says so and offers no new link. An operator can now also send a new payment link to a buyer who never signed in. This needs the new migration of `@openlup/platform`.

Not covered yet: paying the open renewal with another card in a store without card replacement, renewals that were declined before this upgrade, and payment adapters that cannot cancel a payment. See the limits page of the guide. If you changed `runScheduledRenewal` or the recovery handler in your store, compare your copy with the new files.
