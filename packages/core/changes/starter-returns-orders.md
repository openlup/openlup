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
  the refund for an approved full return. The return must be received, cover
  every item of the order, and the order must have no earlier refund. It does
  not cover renewals. The order must use purchase selection version 2 and have a
  verified provider payment without a dispute. The payment adapter must support
  creating and observing refunds. `scope` must match its provider, account and
  mode, otherwise the action stays off.
- `extensions.retrieveLabel` in `mountAdminWorkspace` retrieves existing
  shipping labels. It must not create labels or dispatch parcels.

Migration: No change is required to keep these actions off. If you already
supply your own `issueReturnRefund`, the starter now calls it only for an
approved, received full return of the whole order, with no earlier refund,
recorded dispute or renewal. It does not check the purchase selection version or
verify the provider payment for you. Other requests for an approved return,
including any with an explicit amount, are refused with
`return_refund_review_required`. Handle those refunds through your payment
provider and finance process.

Your binding must never pay twice for the same return. If a reply is lost before
OpenLup has recorded the refund, the starter can call it again. After that, a
repeated request is refused with the same code, unless your binding also sets
`supportsReturnRefundReplay: true`. Set it only if your `issueReturnRefund`
recognises the original return and answers a repeat with `replayed: true`.
