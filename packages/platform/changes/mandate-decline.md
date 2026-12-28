- Add opt-in `reconcileTpayMandateDecline` with durable cancellation receipts and a single deadline. A confirmed terminal zero capture carries no automatic retry advice.

  Migration: The HTTP factory adds `cancelTransaction(transactionId, signal?)`. Existing readbacks keep their behavior. If a double implements the entire factory return type, narrow it to the operations used.

  Before:
  ```ts
  type Client = ReturnType<typeof createTpayHttpClient>;
  ```

  After:
  ```ts
  type Client = Pick<ReturnType<typeof createTpayHttpClient>, "getTransaction">;
  ```
