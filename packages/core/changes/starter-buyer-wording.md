---
kind: fix
audience: npm
---
Subscription terms, renewal estimates, subscription changes and the confirmation
email in a tax-inclusive store say "including any tax", so the text is also true
in a store that adds none.
Checkout says that the order is saved instead of "Done." while it still waits
for payment, and the order summary has no discount line without a discount. In a
store from a brief, the settings commands name the brief for delivery prices, the
subscription discount and intervals, and the market. They show the text that the
brief takes ("5.00" is stored as 500) and say which values the first start fixes.
In a new thin skeleton, they name the merged file and its section.
The capability report names the brief for the support contact, and the preview of
a shipping threshold refuses such a store and names the field in the brief.

Migration: No change is required. A buyer who has a subscription checkout open
during the upgrade must reload the page before ordering. Until then the page says
that no current price is available and sends no order. The store-owned
`owned/fragments.ts`, `owned/copy.ts` and `owned/settings-host.ts` are not
replaced; copy the changes to adopt the summary, the texts and the search. An
existing thin skeleton keeps the earlier file names in its settings commands.
