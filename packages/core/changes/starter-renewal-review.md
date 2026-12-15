---
kind: action_required
audience: starter
---
### Review renewal terms before placing a subscription

Fresh subscription orders require the reviewed notice even without a promotion.
The database host refuses missing or changed disclosures before creating the order.
Keep the original submission and key when recovering an existing order.
A v1 cart still has a single purchase mode. Remove per-line plan, mode, cadence
or bundle fields before asking for a new quote.

Upgrade the managed host, shared client and clean templates together. A managed
store picks up the new review automatically. For a copied client, generate a
clean client in a separate candidate installation with `./lifecycle scaffold client`.
Compare its `owned/client/src` with your own. Replace unchanged copies and merge
local changes to `main`, `entry-server`, `storefront-views`, `cart`, `configurator`,
`checkout` and `payment-status` manually. Keep your brand, cart storage and
purchase keys. The upgrade preserves existing owned files. An old view can
still start but fail when it tries to place a new subscription.

Follow [Present a subscription](../docs/guide/how-to/build/own-the-client.md#present-a-subscription-before-placing-the-order).
Run the starter’s `typecheck` and `test` scripts and both storefront proofs. Check the first,
second and regular payments in your own locale. If the order is paid and
activation is pending, continue reading that order. After an interruption
the operator can [repair a paid sandbox subscription](../docs/guide/concepts/checkout.md#repair-a-paid-sandbox-subscription).
Never resubmit the payment. Expired v2 orders require a new checkout review
after confirming that payment did not settle.
No new installation policy is required.

### Test a mixed purchase locally

The opt-in starter offer setting `purchaseSelectionVersion: 2` accepts
keyed lines with independent purchase modes and one plan for the recurring
items. Apply the purchase selection migration before opting in. Use a fresh
tax-inclusive sandbox without an introductory campaign for the mixed demo.
Removing the setting closes new v2 purchases while preserving accepted
orders and recurring terms. See [Try two purchase modes](../docs/guide/concepts/checkout.md#try-two-purchase-modes-in-one-sandbox-order).
