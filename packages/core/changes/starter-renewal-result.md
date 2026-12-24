---
kind: feature
audience: npm
---

A renewal payment in the starter now ends by itself, without a second charge. When no event comes, when the run stops, or when the store lost the payment's reference, the renewal job asks the payment provider. It asks after one minute at first and at most six hours apart, and it records the answer.

- Paid: the renewal is paid, also when the store had recorded a refusal. The waiting retry and the open payment links end.
- Refused: the same case, message and retry rule as after the provider's event, also when the provider names no cause. Only a temporary refusal gets a retry date. A refusal code that the starter does not know is no answer: the renewal waits for the signed event or a person.
- Never received: the provider's complete list of the customer's payments does not have it. Only then the next retry charges.
- Collected twice: one payment is booked, and the other goes back to the customer once. The operator panel shows it until the money is back. A refund or dispute of that payment changes nothing about the paid order.
- Not known: the store cannot prove that a collected payment is a second one, for example because the payment adapter cannot list payments. The store then returns nothing, and the panel asks an operator to check whether the customer paid twice.

A renewal with sales tax on top keeps its rule: after a refusal it is never tried again, and the customer gets the one message about it. That now also happens when the store learns the refusal from the provider later.

After a restore, the store asks the provider about its open payments also while the recurring jobs are held. `./lifecycle jobs` lists them as `paymentsWithoutResult`, and the release waits for their results with `starter_jobs_release_payments_open`. A payment that was declined after the backup gets no automatic retry after the release. The guide needs no step at the provider for it any more. A held or switched-off store also answers that it is held or off when its payment connection cannot start.

The bank adapter cannot list or return payments. When the store lost the reference and no event came for 72 hours, the customer gets a message with a payment link. It says not to pay again if the bank shows the earlier payment. If both arrive, the operator panel shows the second one, and a person returns it at the bank. A renewal with sales tax on top gets no such message. It stays open in the panel until its event comes or the provider gives an answer.

`./lifecycle renewal-result` stays for a person who does not want to wait. It reads one payment at the provider, requires the store's payment ID, the amount, the currency and the account, and never charges.

A refund, a cancellation or a tax call that failed once can now be sent again by the same worker. Before, its connection refused every repeat until a restart. A charge is still never sent again.

If your store has its own copy of `host/provider-transport.ts`, add `listCustomerPaymentIntents` to its client. Without it, a payment whose reference was lost waits for its event or for the 72 hours. Take over the new rule for repeated calls too. Without it, a refund that failed once waits for a restart of the worker.
