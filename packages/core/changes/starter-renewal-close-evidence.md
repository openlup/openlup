---
kind: fix
audience: starter
---

Before retrying a renewal, the starter now waits if a payment adapter reports that an earlier payment can still succeed, even when the attempt failed. It also waits if the adapter returns conflicting payment, order intent, account or amount details. The same checks apply to payments discovered just before the new charge.
