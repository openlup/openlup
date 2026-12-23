---
kind: fix
audience: npm
---
A new starter store now gives the operator and the customer a working panel
right after `./lifecycle up`. `./lifecycle operator <e-mail>` creates the first
administrator together with the roster entries for order notes, holds and support
reads. `./lifecycle sign-in-code <e-mail>` shows the newest valid sign-in code or
token from the private demonstration mailbox. The operator page shows one
sign-in form, and its tools appear only after sign-in.

The operator can record a stock count in **Settings** and while putting a new
product on sale; the new `operator.stockCount` operation writes it. Before, a new
product could not go on sale without a warehouse sync. The package editor can
raise a quantity when the current package is below the minimum. The reschedule
dialog names the dates the store accepts. A signed-out account page explains
how to sign in instead of showing failed reads. Orders come before the
subscription, and each order links to its details and delivery. The first order
mail names the account page. Guests still buy without signing in.

When a request fails unexpectedly, the host now writes the operation, the kind
of error and its code to its log, beside the 503 `starter_dependency_unavailable`
answer. The line leaves out free text, which can quote customer data.

Migration: none for a new store. An existing extraction receives the changes
with the managed files. Its owned `owned/copy.ts` keeps its own sign-in text;
replace the mailbox command there with `./lifecycle sign-in-code <e-mail>`.
