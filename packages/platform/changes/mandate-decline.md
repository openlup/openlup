- Add opt-in `reconcileTpayMandateDecline` with durable cancellation receipts and a single deadline. A confirmed terminal zero capture carries no automatic retry advice.

  Migration: The HTTP factory adds optional `cancelTransaction(transactionId, signal?)`. Existing clients and readbacks keep their behavior. A client without cancellation support leaves the attempt open.

  Before:
  ```ts
  await client.getTransaction(id);
  ```

  After:
  ```ts
  await client.getTransaction(id, signal);
  ```
