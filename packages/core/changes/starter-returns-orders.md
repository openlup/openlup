---
kind: feature
audience: npm
---
The starter's operator panel guides staff through more order and return work:

- **Returns** shows the paid items, receipt, refund state and finance case.
- **Orders** explains whether a shipment was requested before staff try again.
- **Diagnostics** shows which actions the signed-in administrator can use.
- The stock view shows protected stock and waiting renewals for each SKU.

Three optional host connections add actions. All are off by default:

- `decideReturnStock` in `composeNativeBindings` records a stock decision for
  each received item. Your warehouse system must apply a repeated command once.
- `returnRefunds: { pool, scope }` in `composeNativeBindings` lets staff request
  the remaining refund for an approved and received return of the whole order.
  It does not cover partial returns or renewals. The payment adapter must
  support creating and observing refunds.
- `extensions.retrieveLabel` in `mountAdminWorkspace` retrieves existing
  shipping labels. It must not create labels or dispatch parcels.

Migration: No change is required to keep these actions off. If you already
supply your own `issueReturnRefund`, the starter now calls it only for a full
return of the whole order that was approved and received, and not for a renewal.
Other requests, including any with an explicit amount, are refused with
`return_refund_review_required`. Handle those refunds through your payment
provider and finance process.
