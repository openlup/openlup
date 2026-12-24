- Let the operator panel refund an initial U.S. order with sales tax through a
  card adapter in test mode. A mixed subscription order can be refunded in full
  or by item, an ordinary one-time order only as a whole. The store reverses the
  tax after the signed refund event. A reversal that fails stays visible and is
  repeated without a second refund. A new request for a received return no longer
  repeats an earlier refusal.
- Add `taxFollows` to `createPostgresOrderRefunds().request`. Set it only in a
  host that reverses separately added sales tax after the refund settles.
  Without it, a refund of such an order is refused before the provider is called.

- Record which refund paid a received return. The operator panel and
  `returnRequestId` in `createPostgresOrderRefunds().request` and
  `refundSimulatedOrder` pay a return once, for its received units and up to the
  approved amount. Another refund of the same amount no longer closes a return,
  and a combined refund no longer leaves one open for a second payment. When an
  order refund already covers such units, the operator decides in the return
  whether it paid for it. The buyer's notice about a partial refund follows the
  recorded refund once the goods have arrived, and the earlier exact match before.
- Release the balance of an accepted refund after the provider reports that it
  failed. **Check the outcome** does this for exactly that refund.
- Leave sales that are not reported to a tax authority out of the list of
  missing tax records. A sale that carries tax but cannot be posted is listed as
  `tax_sale_not_postable`, without a call to the tax provider.

- Send an unconfirmed tax reversal again under the same `reversalRef`. A custom
  tax adapter must accept each reference only once, also when an operator
  repeats the reviewed procedure.

Migration: Apply `20261219231828_us_tax_order_refunds.sql` before updating the
host. Without a tax adapter that supports the reversal, these orders keep the
reviewed procedure. Refunds that an earlier version made for a return need the
operator's confirmation once, except partial returns that it already showed as
settled and whole orders that it refunded under the key of the return.
