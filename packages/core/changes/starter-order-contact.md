---
kind: fix
audience: npm
---
An open order in the starter now keeps its original contact in the database. The
language, the shop address and the address of the buyer's checkout were known only
to a private file in the container, so every new container, for example after a
changed setting and `./lifecycle up`, lost them. Reminders in `test` mode then
failed again and again, reminders in `capture` mode could name the default local
address instead of the shop's own, and a buyer with an expired order got no new
price. The order now stores the language, the shop address and a digest of the
buyer's address, never the address itself.

A mail with a payment link goes only to the address of the original checkout. If
that address is unknown or has changed, the mail is not sent, and the message
history shows `starter_checkout_mail_contact_missing` or
`starter_checkout_mail_contact_changed`. The same rule holds in `test` and in
`capture` mode. A mailed link that a buyer or an operator requests is refused with
the same code before it ends the earlier links. An operator can still copy a link
while the order is unpaid and not expired. For an expired order that can get no new
price, a copied link is refused too.
Order mail without a link, renewal receipts and subscription notices are sent as
before, with one exception. For an erased customer all order mail is now held, also
when the address did not change.

A signed-in customer whose account address contains capital letters now also gets
reminders and a new price. Both were always refused.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed files. The upgrade replaces the container, so an unpaid order
from before the upgrade loses its private file one last time, unless the store keeps
that folder on a volume. Such an order gets no reminder afterwards. An operator can
copy a link for it until it expires. After that the buyer places a new order. A store with its own personal
data registry adds `createOrderContactPrivacyContributor()` from
`host/order-mail.ts`, so that an erasure also removes the digest.
