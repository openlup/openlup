- Let an operator refund a paid test order in full or by item. Add
  `previewOrderRefund` and `refundSimulatedOrder`, and `settle`, `recheck` and
  the `confirmed` amount to `createPostgresOrderRefunds`. The reference
  card adapter creates refunds when its client has `createRefund` and
  `listRefunds`. A payment adapter can add `findRefund` to resolve a lost reply. Recent orders
  with a refund that the store made itself no longer block price changes.

Migration: Apply `20261219231826_operator_order_refunds.sql` before the host
uses the new calls. Existing adapters and refund commands keep working. A
refund request for a gross order without a purchase selection is now accepted
instead of refused with `payment_refund_unsupported_order`.
