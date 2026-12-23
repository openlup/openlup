---
kind: fix
audience: npm
---
A buyer now starts with empty contact fields. The starter's checkout, sign-in,
partner and acquisition forms no longer arrive filled in with a demo name, a
Polish phone number, an example address and, in the United States, the state of
New York. The fixture preview still fills in those fictional values.

On a database host, a store with separate sales tax now calculates tax only for
the buyer's own address. Until street, city, state and postal code are all
given, `offer.validate` returns the same estimate as without a state: no tax
amount, a `quoteAcceptance` of `null`, and `tax_calculated_at_address` in `quoteView`.
The checkout page then says that tax follows the address. Before, a state alone
was enough, and the host filled the missing parts with an example address in
New York. The buyer gets no new field or step.

Migration: Existing stores need no change to `owned/` files. A browser test that
submits one of these pages on a database host must now type the buyer's details,
as a buyer does. A client that asked `offer.validate` for tax with a state only
must now send the whole address.
