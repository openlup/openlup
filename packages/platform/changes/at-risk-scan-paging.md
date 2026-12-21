---
kind: fix
audience: npm
---
The lifecycle runner's renewal-at-risk warnings no longer stop at the first
page of candidates. Before, the scan applied its limit before it removed
subscriptions with an open dunning case, and rows the runner skipped, such as
a subscription already warned for its renewal day or one without a recipient,
also used up the page. With more at-risk subscriptions than the run limit,
later ones never got a warning. The runner now reads
`public.dunning_lifecycle_scan_at_risk_page_service(integer,integer,integer,timestamptz,uuid)`,
which removes open cases first and pages by `(next_cycle_at, id)`, and it
continues past skipped rows until the run made `limit` attempts. Only
`service_role` may execute the new function. The existing
`dunning_lifecycle_scan_at_risk_service(integer,integer,integer)` is unchanged.

Migration: Apply `20261219231808_at_risk_scan_page.sql` before deploying the
updated package; the updated lifecycle runner calls the new function. The
forward only adds the function.
