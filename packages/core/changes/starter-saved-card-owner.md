---
kind: fix
audience: npm
---
A signed money event with a saved method but without the store's `intentRef`
failed on a table that does not exist. It now fails with
`starter_payment_intent_missing`, and the provider repeats it. An event with
the `intentRef` works as before.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed files.
