---
kind: fix
audience: npm
---
A buyer now starts with empty contact fields. The starter's checkout, sign-in,
partner and acquisition forms no longer arrive filled in with a demo name, a
Polish phone number, an example address and, in the United States, the state of
New York. The preview without a database still fills in those fictional values.

Migration: Existing stores need no change to `owned/` files. A browser test that
submits one of these pages on a database host must now type the buyer's details,
as a buyer does.
