---
kind: fix
audience: npm
---
Starter order messages without a private link now go to the buyer's current
address after an email correction. Messages with a private link stay held with
`starter_checkout_mail_identity_changed`, and nothing is sent after the
customer's data was erased. Recording a received return queues a confirmation
for the buyer. An interrupted payment reminder is dropped once an operator has
sent a newer recovery link for the same payment.

Payment problem, recovery and recovered-payment messages were only captured
locally in 1.16.0. With `OPENLUP_EMAIL_MODE=test` the care pass now sends them
if the buyer's address is the approved test mailbox. Messages to other addresses
are refused, not redirected. In that mode, a recovery link without its original
captured message is not sent, and the care pass counts it under
`messages.failed` in its output. The default `capture` mode still sends nothing.

Migration: No database step is required. Before you use test mode, review the
open payment cases, because the care pass now tries to send their messages. If
you customized `host/order-mail.ts`, `host/paid-mail.ts`,
`host/post-purchase-mail.ts` or `host/lifecycle-notices.ts`, reconcile them with
the updated starter.
