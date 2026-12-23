---
kind: fix
audience: npm
---
The starter's invoice page shows the type of a correction or a replacement, a
separate document number, the date and the total of each invoice document. A
date in the ISO form, which PostgreSQL writes by default, appears in the language of
the page. Any other date text is shown as received, and so is every date in a store
with `demoDiagnostics: true`. Existing stores need no change to `owned/` files.
