---
kind: fix
audience: npm
---

`createCheckoutRecoveryInspection` presents `terminalStatus: 'paid'` and
`paidOrder` only after a fresh token inspection, read after the order and
payment reads, confirms a current link (`active` or `order_not_recoverable`)
for the same order and client. This applies to every paid answer: the
validated order, the latest descendant, the token status fallback and the
payment resolver. An expired, revoked, used or mismatched link receives the
existing nonrecoverable fallback without paid fields. Eligible expired-order
recreation and every unpaid answer are unchanged.

Migration: No schema or configuration change. A caller that showed paid
status to holders of expired links should send those buyers to sign in. The
token port's `inspect` is now called once more when an inspection reaches a
paid answer.
