---
kind: fix
audience: npm
---
The starter's built-in cart withdraws its quote as soon as a buyer edits a
quantity, the purchase mode or the delivery interval, also from the keyboard.
Checkout opens again when the quote for the new selection arrives, and a late
answer for an earlier selection is ignored. Before, a cart from an earlier
starter version could show the old total and still continue to checkout with the
new quantity.

Accept the managed `client/pages/storefront.ts`. An owned client is not affected.
