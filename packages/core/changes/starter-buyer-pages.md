---
kind: fix
audience: npm
---
The starter's buyer pages no longer show developer output. After an action, a
buyer sees a short localized message instead of "Observed response" and raw
fields. Orders, the buyer of an invoice, saved addresses, billing profiles and
preferences show labels, formatted money, localized dates and statuses in the
buyer's language. A database with a nondefault `DateStyle` keeps its own date text. A subscription
shows its charge date apart from its next cycle or pause. The named limit panels
and their inert buttons stay on the limits page. An order's invoice history now
offers the download, so a buyer no longer types a document reference. Refusal
messages, their codes and the sandbox payment notice are unchanged, except that a
failed account read after a saved subscription change no longer says that nothing
was recorded.

Amounts follow the decimals of their currency on the buyer pages and in the
operator's price, box and discount previews. Before, every amount was divided by
100, which was wrong for currencies such as JPY and KWD.

Migration: Existing stores need no change to `owned/` files. A store that relied
on the raw output, for example in a demo or a browser test, can set
`demoDiagnostics: true` in `owned/store.config.ts` and restart the host. Remove
it before real customers use the store. Browser tests that keep the default must
read the buyer text or the `data-*` attributes instead of field names. A pending
payment carries its attempt in `data-payment-attempt`, and a saved subscription
address carries its identifier in `data-saved-address-pointer`.
