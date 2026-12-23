---
kind: fix
audience: npm
---
A buyer now starts with empty contact fields. The starter's checkout, sign-in,
partner and acquisition forms no longer arrive filled in with a demo name, a
Polish phone number, an example address and, in the United States, the state of
New York. The fixture preview still fills in those fictional values. Until a
buyer enters an address, the checkout of a store with separate sales tax says
that tax is calculated later. Before, it showed a tax of zero or no price.

Migration: Existing stores need no change to `owned/` files. A browser test that
submits one of these pages on a database host must now type the buyer's details,
as a buyer does. If you own `owned/client/src/checkout.tsx`, its `estimate` view
now also shows a total whose tax waits for the address. Copy the condition from
the template, so that this view does not ask for the installed store host.
