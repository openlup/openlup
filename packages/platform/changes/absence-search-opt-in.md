---
kind: fix
audience: npm
---

Require explicit `allowEventuallyConsistentAbsenceSearch: true` opt-in on `@openlup/platform/payments/stripe` reconciliation provider construction before exposing `findPaymentByLocalIntent`, keeping stranded prepared attempts in operator review by default instead of relying on eventually consistent PaymentIntent search results.

Migration: Calls passing `searchPaymentIntentsByMetadata` to `@openlup/platform/payments/stripe` previously exposed `findPaymentByLocalIntent` automatically. Keep the omitted default unless you explicitly want search-based absence reopening by passing `{ allowEventuallyConsistentAbsenceSearch: true }` as the second argument.
