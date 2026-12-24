---
kind: fix
audience: npm
---

The confirmation of a new subscription now names the charge that the store will make: the next amount with its delivery cost and planned date, and for a starter pack the amount from the third delivery. Before, it could name a regular amount that no longer applied, and "0" when the start of the subscription was not complete. The confirmation now waits for the renewal terms, and `./lifecycle care` counts the waiting ones in `messages.waitingForTerms`. When there is no certain amount, for example while the subscription is paused, the mail points to the account instead.

A confirmation that was refused before the provider got it, for example because the test recipient was not approved, is now corrected and sent when its facts change. Confirmations that were already sent are not corrected. If you had test buyers, tell them the right amount yourself.
