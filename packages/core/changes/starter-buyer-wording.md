---
kind: fix
audience: npm
---
Subscription terms and renewal estimates in a tax-inclusive store say
"including any tax", so the text is also true in a store that adds none.
Checkout says that the order is saved instead of "Done." while it still waits
for payment, and the order summary has no discount line without a discount. In a
store from a brief, the settings search names the brief for delivery prices and
the subscription discount.

Migration: No change is required. A buyer who has the checkout open during the
upgrade reviews the subscription terms again. The store-owned
`owned/fragments.ts`, `owned/copy.ts` and `owned/settings-host.ts` are not
replaced; copy the changes to adopt the summary, the texts and the search.
