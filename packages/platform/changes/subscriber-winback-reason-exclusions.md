---
kind: feature
audience: npm
---

The native winback policy accepts `excludedCancelReasonCodes`, a list of
unique, non-empty strings from your store's cancellation reasons. Exact matches
are excluded at planning and again before sending an existing intent. A missing
cancellation reason passes the reason check.

Migration: Apply `20261202180003_subscriber_winback_exclusions.sql` before
setting `excludedCancelReasonCodes` in `subscriber_winback_policy`. Omit the
field or use an empty list to preserve current eligibility.
