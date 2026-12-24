---
kind: feature
audience: npm
---

`createPostgresLifecycleMessages` accepts an optional `reportDeclinedRenewals`, together with `reconcileChanges`. The customer then gets one `subscription.renewal_declined` notice about a declined renewal with tax added on top, which is never tried again and had no notice before. The payload names the renewal, its total and whether the refusal is `temporary`. A decline that is older than 72 hours, or that no longer stands, sends nothing. Enable the option only when your `bind` renders this kind. Without it nothing changes.
