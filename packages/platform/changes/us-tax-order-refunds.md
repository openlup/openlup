- Let the operator panel refund an initial U.S. order with sales tax through a
  card adapter in test mode. A mixed subscription order can be refunded in full
  or by item, an ordinary one-time order only as a whole. The store reverses the
  tax after the signed refund event. A reversal that fails stays visible and is
  repeated without a second refund. A new request for a received return no longer
  repeats an earlier refusal.
- Add `taxFollows` to `createPostgresOrderRefunds().request`. Set it only in a
  host that reverses separately added sales tax after the refund settles.
  Without it, a refund of such an order is refused before the provider is called.

Migration: Apply `20261219231828_us_tax_order_refunds.sql` before updating the
host. Without a tax adapter that supports the reversal, these orders keep the
reviewed procedure.
