---
kind: fix
audience: starter
---

The managed starter shows the frozen order total and currency at embedded card confirmation. Checkout keeps unresolved purchases recoverable when a lookup finds no order or tab storage refuses writes. A fresh purchase submits its own reviewed price.

Migration: Run the packaged starter upgrade plan and apply steps. Pristine managed checkout, quote, and host files are replaced automatically. For customized checkout files, reconcile the amount display, continuation safety and reviewed-total behavior with the target files, preserve local changes separately, then rerun plan and apply. Recheck create, resume and terminal start-over in the browser. The installed policy requires no changes.
