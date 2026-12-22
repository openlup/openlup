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

Migration: No database step is required. If you customized `host/order-mail.ts`,
`host/paid-mail.ts`, `host/post-purchase-mail.ts` or `host/lifecycle-notices.ts`,
reconcile them with the updated starter.
