---
kind: fix
audience: npm
---
Native checkout now refuses a quote when its promotion no longer matches what
was approved. Request a fresh quote and ask the buyer to review it again.

- `acquisition_terms_changed`: the promotion schedule changed after the quote,
  or the promotion behind a one-time discount is missing or inactive. This also
  covers inactive promotions that were never scheduled. A scheduled code is
  refused when the buyer did not enter it, when the order uses tax-exclusive
  prices, or when its definition was edited outside the scheduler. The starter
  shows `starter_quote_refresh_required`.
- `acquisition_terms_not_effective`: a scheduled first-subscription offer was
  edited outside the scheduler, or its discount was used outside the approved
  dates. This affects new subscribers. A fresh quote cannot fix an edited
  definition.

Before or after the approved dates, or after a withdrawal, a fresh quote uses
the ordinary price. Active codes that were never scheduled keep working, and
completed checkouts still return their original result.

Migration: Once a promotion is scheduled, change it only through the promotion
schedule API or the starter's **Promotions** panel. Do not edit its database row.
If you did, ask the promotion owner to review the definition and reschedule or
withdraw it. Custom checkouts should handle both codes by requesting a new quote.
