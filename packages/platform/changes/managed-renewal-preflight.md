---
kind: fix
audience: npm
---

- Apply managed migration `20261227140012_managed_renewal_predecessor.sql`
  to keep a competing preflight refusal from closing an automatic renewal
  charge. Diagnostics recognize `payment_control_preflight_attempt_changed`
  when the failure belongs to a different attempt. Reconcile the active
  attempt before retrying.
