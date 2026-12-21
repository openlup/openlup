# Review support exceptions

Sign in as an operator and open **Exceptions**. Choose **Review exceptions**
on an order, customer or subscription to narrow the list. Use **All exceptions**
to clear that filter. A failed read means availability is unknown. Refresh from
the start after restoring access or resolving a case.

Use the displayed reference as the external support ticket key. Check that
ticket for an assignee before acting. Two operators see the same case and
neither claims it by reading. Inspect the linked order or customer and use the
source workflow with its own permission checks. Refresh after resolution.
Stock waits and manual net renewal reviews can precede an order. Use the
subscription ID on the customer record for these. Review tax and payment
manually for net renewals. The queue never retries or moves money.

## Starter policy

The PostgreSQL binding for `operator.exceptionsList` requires a current
operator on every page. Send an optional `scope` with `kind` (order, customer
or subscription) and UUID `id`. Pass the returned `next` as `after` with the
same scope. The default limit is 25 and the maximum is 50. Pages are live,
ordered by earliest due time and then reference. Restart after source changes.
The fixture host has no financial case history.

The starter assigns a one-hour P1 target to open indeterminate payments,
manual net renewal reviews, paid activation gaps and refund balances marked
for payment review. Shipment exceptions without a successor, active holds,
waiting stock cases and failed document issuance, submission or delivery
have a four-hour P2 target. These are illustrative elapsed-time targets in
`host/support-exceptions.ts`. They use the source timestamp, including the
latest record update when no failure timestamp exists. Updates can move a
deadline. The queue groups activation gaps per order and failures per document.
Each document deadline runs from the earliest current failure. The queue
uses the submission timestamp for a rejection (falling back to the document
update), and the request or delivery row's update for a failed request or
a failed or abandoned delivery. It stores no ticket history. Refund review
reads `payment_order_refund_review_orders()`, which computes a refund balance
only for orders with refund, dispute or held-group evidence. Activation gaps
still check purchase-group links for each paid order, so measure read time on
the store's volume before adopting the query.
