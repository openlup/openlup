---
kind: feature
audience: npm
---

- Add opt-in `reconcileTpayMandateDecline` with durable cancellation receipts and a single deadline. A confirmed terminal zero capture carries no automatic retry advice.

  Migration: The HTTP factory adds optional `cancelTransaction(transactionId, signal?)`. Existing clients and readbacks keep their behavior. A client without cancellation support leaves the attempt open.

  Use `reconcileTpayMandateDecline` with a durable receipt store for unattended renewals.
  Existing `getTransaction` calls keep their single argument. A read may outlast the
  decision budget but a late result cannot start cancellation.
