---
kind: feature
audience: npm
---
Administrators of a tax-inclusive starter can now take a product from draft to
sale without writing JSON:

- create, find and reopen product drafts
- publish a draft, set its first price and activate the sale
- add a second size, correct its warehouse reference, and withdraw or restore
  a size
- allow or stop new subscriptions for a size
- preview and confirm a price change for new sales

When recent orders block a price, the panel explains what to check. A new
subscription to a size that you allowed here can block price changes for up to
24 hours. Existing
orders and subscriptions keep their terms. The storefront reads current prices
again when a buyer returns to the product list.

Migration: The product form needs the size choices in `owned/catalogue.ts`. If
your copy has none, the form refuses with
`starter_catalogue_declaration_required`. Merge the sizes from the new starter
copy, or keep using the full JSON editor. The upgrade also preserves
`owned/client/`. To refresh prices in the owned React storefront, replace
pristine copies of `main.tsx` and `storefront-views.tsx` under
`owned/client/src/` from the updated template, or merge the catalogue refresh.
